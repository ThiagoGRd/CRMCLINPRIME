import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient, isMissingRelationError } from "./supabase-admin";

export const WEBHOOK_EVENTS = [
  "patient.created",
  "deal.stage_changed",
  "message.sent",
  "message.received",
  "appointment.status_changed",
  "payment.confirmed",
] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENTS)[number];

export type WebhookTarget = {
  id: string;
  org_id: string;
  target_url: string;
  secret: string;
  events?: string[];
};

export type WebhookDeliveryResult = {
  webhook_id: string;
  ok: boolean;
  status: number;
};

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString("hex")}`;
}

export function signWebhookPayload(secret: string, bodyString: string): string {
  const hex = createHmac("sha256", secret).update(bodyString).digest("hex");
  return `sha256=${hex}`;
}

export function verifyWebhookSignature(
  secret: string,
  bodyString: string,
  signatureHeader: string | null
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expected = signWebhookPayload(secret, bodyString);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signatureHeader, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function deliverWebhookTarget(
  target: WebhookTarget,
  eventType: string,
  payload: unknown,
  adminClient?: SupabaseClient
): Promise<WebhookDeliveryResult> {
  const envelope = {
    id: randomUUID(),
    event: eventType,
    org_id: target.org_id,
    created_at: new Date().toISOString(),
    data: payload,
  };
  const body = JSON.stringify(envelope);
  const signature = signWebhookPayload(target.secret, body);

  let status = 0;
  let ok = false;
  try {
    const res = await fetch(target.target_url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-ClinPrime-Signature": signature,
        "X-ClinPrime-Event": eventType,
        "User-Agent": "ClinPrime-Webhooks/1.0",
      },
      body,
      signal: AbortSignal.timeout(6000),
    });
    status = res.status;
    ok = res.ok;
  } catch {
    status = 0;
    ok = false;
  }

  try {
    const admin = adminClient ?? createAdminClient();
    const now = new Date().toISOString();
    await Promise.all([
      admin.from("crm_webhook_deliveries").insert({
        webhook_id: target.id,
        org_id: target.org_id,
        event_type: eventType,
        payload: envelope,
        response_status: status || null,
        ok,
      }),
      admin
        .from("crm_webhooks")
        .update({
          last_triggered_at: now,
          last_status: status || null,
        })
        .eq("id", target.id)
        .eq("org_id", target.org_id),
    ]);
  } catch {
    // Degradação graciosa caso as tabelas ainda não existam ou falhem em log.
  }

  return { webhook_id: target.id, ok, status };
}

export async function dispatchOrgWebhook(
  orgId: string,
  eventType: string,
  payload: unknown,
  adminClient?: SupabaseClient
): Promise<{ dispatched: number; results: WebhookDeliveryResult[] }> {
  let admin: SupabaseClient;
  try {
    admin = adminClient ?? createAdminClient();
  } catch {
    return { dispatched: 0, results: [] };
  }

  const { data: hooks, error } = await admin
    .from("crm_webhooks")
    .select("id, org_id, target_url, secret, events, is_active")
    .eq("org_id", orgId)
    .eq("is_active", true);

  if (error) {
    if (isMissingRelationError(error)) {
      return { dispatched: 0, results: [] };
    }
    return { dispatched: 0, results: [] };
  }

  const matching = ((hooks ?? []) as (WebhookTarget & { events?: string[] })[]).filter((h) => {
    const ev = Array.isArray(h.events) ? h.events : [];
    return ev.includes("*") || ev.includes(eventType);
  });

  if (matching.length === 0) {
    return { dispatched: 0, results: [] };
  }

  const settled = await Promise.allSettled(
    matching.map((target) => deliverWebhookTarget(target, eventType, payload, admin))
  );

  const results = settled
    .filter((r): r is PromiseFulfilledResult<WebhookDeliveryResult> => r.status === "fulfilled")
    .map((r) => r.value);

  return { dispatched: matching.length, results };
}
