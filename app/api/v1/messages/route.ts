import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
  parsePagination,
} from "@/lib/server/api-auth";
import { getSupabaseUrl } from "@/lib/server/supabase-admin";
import { dispatchOrgWebhook } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "messages:read");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const sp = req.nextUrl.searchParams;
  const patientId = sp.get("patient_id")?.trim() ?? "";
  if (!patientId) {
    return apiError("validation_error", "Parâmetro 'patient_id' é obrigatório.", 400);
  }
  const { limit, offset } = parsePagination(sp, 50, 200);

  const { data, error, count } = await ctx.admin
    .from("crm_messages")
    .select("id, patient_id, channel_id, direction, content, message_type, status, whatsapp_message_id, created_at", {
      count: "exact",
    })
    .eq("org_id", ctx.orgId)
    .eq("patient_id", patientId)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) return apiError("query_failed", error.message, 500);

  return apiOk(data ?? [], {
    limit,
    offset,
    total: count ?? (data?.length ?? 0),
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "messages:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const patientId = typeof body.patient_id === "string" ? body.patient_id.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : typeof body.content === "string" ? body.content.trim() : "";
  const templateName = typeof body.template_name === "string" ? body.template_name.trim() : "";
  const channelId = typeof body.channel_id === "string" ? body.channel_id.trim() : undefined;

  if (!patientId || (!text && !templateName)) {
    return apiError(
      "validation_error",
      "Informe 'patient_id' e 'text' (ou 'template_name').",
      400
    );
  }

  const { data: patient } = await ctx.admin
    .from("crm_patients")
    .select("id, org_id, phone")
    .eq("id", patientId)
    .eq("org_id", ctx.orgId)
    .maybeSingle();

  if (!patient) {
    return apiError("not_found", "Paciente não encontrado nesta organização.", 404);
  }
  if (!patient.phone) {
    return apiError("validation_error", "Paciente não possui telefone cadastrado.", 400);
  }

  const messageContent = text || `[template:${templateName}]`;

  // Try sending via whatsapp-send edge function when sending plain text and x-system-key is configured.
  const supabaseUrl = getSupabaseUrl();
  if (supabaseUrl && text && !templateName) {
    const { data: setting } = await ctx.admin
      .from("platform_settings")
      .select("value")
      .eq("key", "cadence_secret")
      .maybeSingle();

    const sysKey = setting?.value as string | undefined;
    if (sysKey) {
      try {
        const res = await fetch(`${supabaseUrl}/functions/v1/whatsapp-send`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-system-key": sysKey,
          },
          body: JSON.stringify({
            patient_id: patientId,
            text,
            ...(channelId ? { channel_id: channelId } : {}),
          }),
          signal: AbortSignal.timeout(8000),
        });
        const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (res.ok && payload?.message) {
          await dispatchOrgWebhook(
            ctx.orgId,
            "message.sent",
            {
              patient_id: patientId,
              message: payload.message,
              via: "whatsapp-send",
            },
            ctx.admin
          );
          return apiOk({ message: payload.message, via: "whatsapp-send" }, undefined, 201);
        }
      } catch {
        // Fallback to queued insert below when edge function times out or is unavailable.
      }
    }
  }

  // Fallback: resolve channel and queue in crm_messages.
  let resolvedChannelId: string | null = channelId ?? null;
  if (!resolvedChannelId) {
    const { data: channels } = await ctx.admin
      .from("channels")
      .select("id, status")
      .eq("org_id", ctx.orgId)
      .order("created_at", { ascending: true });
    const preferred =
      (channels ?? []).find((c) => c.status === "connected") ?? (channels ?? [])[0];
    resolvedChannelId = (preferred?.id as string | undefined) ?? null;
  }

  const now = new Date().toISOString();
  const { data: inserted, error: insErr } = await ctx.admin
    .from("crm_messages")
    .insert({
      org_id: ctx.orgId,
      patient_id: patientId,
      channel_id: resolvedChannelId,
      direction: "outbound",
      content: messageContent,
      message_type: templateName ? "template" : "text",
      status: "queued",
      whatsapp_message_id: `api:queued-${randomUUID()}`,
      created_at: now,
    })
    .select("id, patient_id, channel_id, direction, content, message_type, status, created_at")
    .single();

  if (insErr || !inserted) {
    return apiError("send_failed", insErr?.message ?? "Erro ao enfileirar mensagem.", 500);
  }

  await ctx.admin
    .from("crm_patients")
    .update({ last_message_at: now })
    .eq("id", patientId)
    .eq("org_id", ctx.orgId);

  await dispatchOrgWebhook(
    ctx.orgId,
    "message.sent",
    {
      patient_id: patientId,
      message: inserted,
      via: "queued",
    },
    ctx.admin
  );

  return apiOk({ message: inserted, via: "queued" }, undefined, 201);
}
