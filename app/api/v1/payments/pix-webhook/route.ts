import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
  extractApiKey,
} from "@/lib/server/api-auth";
import {
  createAdminClient,
  getSupabaseUrl,
  isMissingRelationError,
} from "@/lib/server/supabase-admin";
import { dispatchOrgWebhook } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CONFIRMED_EVENTS = new Set([
  "PAYMENT_CONFIRMED",
  "PAYMENT_RECEIVED",
  "PAYMENT_APPROVED",
  "paid",
  "confirmed",
]);

export async function OPTIONS() {
  return apiOptions();
}

export async function POST(req: NextRequest) {
  let orgScope: string | null = null;
  let admin;

  if (extractApiKey(req)) {
    const auth = await authenticateApiRequest(req, "appointments:write");
    if (!auth.ok) return auth.response;
    orgScope = auth.ctx.orgId;
    admin = auth.ctx.admin;
  } else {
    try {
      admin = createAdminClient();
    } catch (err) {
      return apiError(
        "service_unavailable",
        err instanceof Error ? err.message : "Servidor sem credencial admin configurada.",
        503
      );
    }

    const token =
      req.headers.get("asaas-access-token")?.trim() ||
      req.headers.get("x-webhook-token")?.trim() ||
      req.headers.get("x-system-key")?.trim() ||
      req.nextUrl.searchParams.get("token")?.trim() ||
      "";

    if (!token) {
      return apiError(
        "unauthorized",
        "Envie API Key ou token de webhook (asaas-access-token / x-webhook-token).",
        401
      );
    }

    const [{ data: sysSetting }, { data: orgSetting }] = await Promise.all([
      admin.from("platform_settings").select("value").eq("key", "cadence_secret").maybeSingle(),
      admin
        .from("org_settings")
        .select("org_id, value")
        .in("key", ["asaas_webhook_token", "pix_webhook_token"])
        .eq("value", token)
        .limit(1)
        .maybeSingle(),
    ]);

    const matchesSystem = Boolean(sysSetting?.value && token === sysSetting.value);
    const matchesOrg = Boolean(orgSetting?.org_id);
    if (!matchesSystem && !matchesOrg) {
      return apiError("unauthorized", "Token de webhook Pix inválido.", 401);
    }
    if (matchesOrg && orgSetting?.org_id) {
      orgScope = orgSetting.org_id as string;
    }
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const eventName = typeof body.event === "string" ? body.event.trim() : "";
  if (eventName && !CONFIRMED_EVENTS.has(eventName)) {
    return apiOk({ ignored: true, event: eventName });
  }

  const payment =
    body.payment && typeof body.payment === "object"
      ? (body.payment as Record<string, unknown>)
      : null;

  const txid =
    (typeof body.txid === "string" && body.txid.trim()) ||
    (typeof payment?.externalReference === "string" && payment.externalReference.trim()) ||
    "";
  const externalId =
    (typeof body.external_id === "string" && body.external_id.trim()) ||
    (typeof payment?.id === "string" && payment.id.trim()) ||
    "";

  if (!txid && !externalId) {
    return apiError("validation_error", "Informe 'txid' ou 'external_id'.", 400);
  }

  let lookup = admin.from("crm_pix_charges").select("*");
  if (orgScope) lookup = lookup.eq("org_id", orgScope);
  if (txid && externalId) {
    lookup = lookup.or(`txid.eq.${txid},external_id.eq.${externalId}`);
  } else if (txid) {
    lookup = lookup.eq("txid", txid);
  } else {
    lookup = lookup.eq("external_id", externalId);
  }

  const { data: charge, error: findErr } = await lookup.limit(1).maybeSingle();
  if (findErr) {
    if (isMissingRelationError(findErr)) {
      return apiError("migration_required", "Tabela crm_pix_charges ainda não aplicada.", 503);
    }
    return apiError("query_failed", findErr.message, 500);
  }
  if (!charge) {
    return apiError("not_found", "Cobrança Pix não encontrada.", 404);
  }

  const paidAt =
    typeof body.paid_at === "string" && body.paid_at.trim()
      ? body.paid_at.trim()
      : new Date().toISOString();

  const { data: updatedCharge, error: updErr } = await admin
    .from("crm_pix_charges")
    .update({
      status: "paid",
      paid_at: paidAt,
      ...(externalId && !charge.external_id ? { external_id: externalId } : {}),
    })
    .eq("id", charge.id)
    .eq("org_id", charge.org_id)
    .select("*")
    .single();

  if (updErr || !updatedCharge) {
    return apiError("update_failed", updErr?.message ?? "Erro ao confirmar cobrança Pix.", 500);
  }

  // Confirm linked appointment if appointment_ref is present.
  let confirmedAppointmentId: string | null = null;
  if (charge.appointment_ref) {
    const ref = String(charge.appointment_ref);
    const apptUpd = await admin
      .from("crm_appointments")
      .update({ status: "confirmado" })
      .eq("org_id", charge.org_id)
      .eq("id", ref)
      .select("id")
      .maybeSingle();

    if (!apptUpd.error && apptUpd.data?.id) {
      confirmedAppointmentId = apptUpd.data.id as string;
    } else {
      const attUpd = await admin
        .from("crm_attendances")
        .update({ status: "agendado", in_funnel: true })
        .eq("org_id", charge.org_id)
        .or(`id.eq.${ref},clinicorp_id.eq.${ref}`)
        .select("id")
        .maybeSingle();
      if (!attUpd.error && attUpd.data?.id) {
        confirmedAppointmentId = attUpd.data.id as string;
      }
    }
  }

  await dispatchOrgWebhook(
    charge.org_id as string,
    "payment.confirmed",
    {
      charge_id: updatedCharge.id,
      txid: updatedCharge.txid,
      external_id: updatedCharge.external_id,
      patient_id: updatedCharge.patient_id,
      amount: updatedCharge.amount,
      appointment_ref: updatedCharge.appointment_ref,
      confirmed_appointment_id: confirmedAppointmentId,
      paid_at: updatedCharge.paid_at,
    },
    admin
  );

  // Best-effort Meta CAPI Purchase event.
  const supabaseUrl = getSupabaseUrl();
  if (supabaseUrl) {
    try {
      const { data: sys } = await admin
        .from("platform_settings")
        .select("value")
        .eq("key", "cadence_secret")
        .maybeSingle();
      if (sys?.value) {
        await fetch(`${supabaseUrl}/functions/v1/meta-capi`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-system-key": sys.value as string,
          },
          body: JSON.stringify({
            org_id: charge.org_id,
            patient_id: charge.patient_id,
            event_name: "Purchase",
            event_id: `pix_${charge.id}`,
            value: Number(charge.amount) || 0,
            currency: "BRL",
            action_source: "system_generated",
          }),
          signal: AbortSignal.timeout(4000),
        }).catch(() => null);
      }
    } catch {
      // Meta CAPI é best-effort.
    }
  }

  return apiOk({
    confirmed: true,
    charge: updatedCharge,
    confirmed_appointment_id: confirmedAppointmentId,
  });
}
