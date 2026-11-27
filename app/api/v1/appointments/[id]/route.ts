import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
} from "@/lib/server/api-auth";
import { isMissingRelationError } from "@/lib/server/supabase-admin";
import { dispatchOrgWebhook } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATUS = new Set(["agendado", "compareceu", "faltou", "cancelled"]);

export async function OPTIONS() {
  return apiOptions();
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateApiRequest(req, "appointments:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return apiError("invalid_id", "ID de agendamento inválido.", 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const rawStatus = typeof body.status === "string" ? body.status.trim().toLowerCase() : "";
  const status = rawStatus === "cancelado" ? "cancelled" : rawStatus;
  if (!VALID_STATUS.has(status)) {
    return apiError(
      "validation_error",
      "Status inválido. Use 'agendado', 'compareceu', 'faltou' ou 'cancelled'.",
      400
    );
  }

  // Try crm_attendances first; if status 'cancelled' hits a check constraint, try crm_appointments.
  const attRes = await ctx.admin
    .from("crm_attendances")
    .update({ status })
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .select("*")
    .maybeSingle();

  if (!attRes.error && attRes.data) {
    await dispatchOrgWebhook(
      ctx.orgId,
      "appointment.status_changed",
      {
        appointment_id: id,
        status,
        appointment: attRes.data,
      },
      ctx.admin
    );
    return apiOk({ appointment: attRes.data });
  }

  const apptRes = await ctx.admin
    .from("crm_appointments")
    .update({ status })
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .select("*")
    .maybeSingle();

  if (!apptRes.error && apptRes.data) {
    await dispatchOrgWebhook(
      ctx.orgId,
      "appointment.status_changed",
      {
        appointment_id: id,
        status,
        appointment: apptRes.data,
      },
      ctx.admin
    );
    return apiOk({ appointment: apptRes.data });
  }

  if (attRes.error && attRes.error.code === "23514" && status === "cancelled") {
    return apiError(
      "unsupported_status",
      "A tabela crm_attendances aceita apenas 'agendado', 'compareceu' ou 'faltou'.",
      400
    );
  }

  if (apptRes.error && !isMissingRelationError(apptRes.error)) {
    return apiError("update_failed", apptRes.error.message, 500);
  }
  if (attRes.error) {
    return apiError("update_failed", attRes.error.message, 500);
  }

  return apiError("not_found", "Agendamento não encontrado.", 404);
}
