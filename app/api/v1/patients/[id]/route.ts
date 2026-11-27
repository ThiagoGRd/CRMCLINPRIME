import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
  normalizeLocalPhone,
  phoneCanon,
} from "@/lib/server/api-auth";
import { isMissingColumnError, isMissingRelationError } from "@/lib/server/supabase-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_CONSENT = new Set(["pending", "granted", "revoked"]);
const VALID_CARE_STATUS = new Set(["ativo", "encerrado"]);
const VALID_FRONTS = new Set(["recepcao", "crc_leads", "comercial", "pos_venda"]);

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateApiRequest(req, "patients:read");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return apiError("invalid_id", "ID de paciente inválido.", 400);
  }

  const { data: patient, error } = await ctx.admin
    .from("crm_patients")
    .select("*")
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .maybeSingle();

  if (error) return apiError("query_failed", error.message, 500);
  if (!patient) return apiError("not_found", "Paciente não encontrado.", 404);

  const canon = phoneCanon(patient.phone as string | null);
  const last8 = canon ? canon.slice(-8) : "";

  const [dealsRes, msgsRes, attRes, apptRes] = await Promise.all([
    ctx.admin
      .from("crm_deals")
      .select("*")
      .eq("org_id", ctx.orgId)
      .eq("patient_id", id),
    ctx.admin
      .from("crm_messages")
      .select("id, patient_id, channel_id, direction, content, message_type, status, created_at")
      .eq("org_id", ctx.orgId)
      .eq("patient_id", id)
      .order("created_at", { ascending: false })
      .limit(50),
    last8
      ? ctx.admin
          .from("crm_attendances")
          .select("id, clinicorp_id, appt_date, from_time, status, category, patient_name, phone")
          .eq("org_id", ctx.orgId)
          .ilike("phone", `%${last8}`)
          .order("appt_date", { ascending: false })
          .limit(30)
      : Promise.resolve({ data: [], error: null }),
    ctx.admin
      .from("crm_appointments")
      .select("*")
      .eq("org_id", ctx.orgId)
      .eq("patient_id", id)
      .order("appt_date", { ascending: false })
      .limit(30),
  ]);

  const attendances = ((attRes.data ?? []) as { phone?: string | null }[]).filter(
    (a) => !canon || phoneCanon(a.phone) === canon
  );
  const standaloneAppointments =
    apptRes.error && isMissingRelationError(apptRes.error) ? [] : apptRes.data ?? [];

  return apiOk({
    patient,
    deals: dealsRes.data ?? [],
    messages: msgsRes.data ?? [],
    appointments: [...attendances, ...standaloneAppointments],
  });
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateApiRequest(req, "patients:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return apiError("invalid_id", "ID de paciente inválido.", 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const basePatch: Record<string, unknown> = {};
  if (typeof body.name === "string" && body.name.trim()) basePatch.name = body.name.trim();
  if (typeof body.phone === "string" && body.phone.trim()) {
    basePatch.phone = normalizeLocalPhone(body.phone) || body.phone.trim();
  }
  for (const field of ["email", "cpf", "treatment_interest", "source", "notes", "channel", "care_closed_reason"] as const) {
    if (body[field] === null) basePatch[field] = null;
    else if (typeof body[field] === "string") basePatch[field] = (body[field] as string).trim() || null;
  }
  if (body.treatment_value !== undefined) {
    basePatch.treatment_value = body.treatment_value === null ? null : Number(body.treatment_value);
  }
  if (Array.isArray(body.tags)) {
    basePatch.tags = body.tags.filter((t): t is string => typeof t === "string");
  }
  if (typeof body.front === "string" && VALID_FRONTS.has(body.front)) {
    basePatch.front = body.front;
  }
  if (typeof body.care_status === "string" && VALID_CARE_STATUS.has(body.care_status)) {
    basePatch.care_status = body.care_status;
  }

  const extendedPatch: Record<string, unknown> = {};
  for (const field of [
    "ctwa_clid",
    "ad_id",
    "ad_headline",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "fbc",
    "fbp",
    "gclid",
  ] as const) {
    if (body[field] === null) extendedPatch[field] = null;
    else if (typeof body[field] === "string") extendedPatch[field] = (body[field] as string).trim() || null;
  }

  if (typeof body.consent_status === "string") {
    if (!VALID_CONSENT.has(body.consent_status)) {
      return apiError("validation_error", "consent_status deve ser pending, granted ou revoked.", 400);
    }
    extendedPatch.consent_status = body.consent_status;
    if (body.consent_status === "granted" || body.consent_status === "revoked") {
      extendedPatch.consent_at = new Date().toISOString();
    }
  }

  if (typeof body.marketing_opt_out === "boolean") {
    extendedPatch.marketing_opt_out = body.marketing_opt_out;
    extendedPatch.opt_out_at = body.marketing_opt_out ? new Date().toISOString() : null;
  }

  if (Object.keys(basePatch).length === 0 && Object.keys(extendedPatch).length === 0) {
    return apiError("validation_error", "Nenhum campo válido informado para atualização.", 400);
  }

  const fullPatch = { ...basePatch, ...extendedPatch, updated_at: new Date().toISOString() };
  let { data: updated, error } = await ctx.admin
    .from("crm_patients")
    .update(fullPatch)
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .select("*")
    .maybeSingle();

  if (error && isMissingColumnError(error)) {
    if (Object.keys(basePatch).length === 0) {
      return apiError(
        "migration_required",
        "Colunas de consentimento/atribuição ainda não foram migradas no banco.",
        503
      );
    }
    ({ data: updated, error } = await ctx.admin
      .from("crm_patients")
      .update({ ...basePatch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("org_id", ctx.orgId)
      .select("*")
      .maybeSingle());
  }

  if (error) return apiError("update_failed", error.message, 500);
  if (!updated) return apiError("not_found", "Paciente não encontrado.", 404);

  return apiOk({ patient: updated });
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateApiRequest(req, "patients:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return apiError("invalid_id", "ID de paciente inválido.", 400);
  }

  const mode = req.nextUrl.searchParams.get("mode");
  if (mode === "anonymize") {
    const { data, error } = await ctx.admin.rpc("anonymize_patient", {
      p_org: ctx.orgId,
      p_patient_id: id,
    });
    if (error) {
      if (error.message.includes("paciente_nao_encontrado")) {
        return apiError("not_found", "Paciente não encontrado.", 404);
      }
      if (isMissingRelationError(error)) {
        return apiError("migration_required", "RPC anonymize_patient ainda não aplicada no banco.", 503);
      }
      return apiError("anonymize_failed", error.message, 500);
    }
    return apiOk(data ?? { ok: true, patient_id: id, anonymized: true });
  }

  const { data: deleted, error } = await ctx.admin
    .from("crm_patients")
    .delete()
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .select("id")
    .maybeSingle();

  if (error) return apiError("delete_failed", error.message, 500);
  if (!deleted) return apiError("not_found", "Paciente não encontrado.", 404);

  return apiOk({ deleted: true, id: deleted.id });
}
