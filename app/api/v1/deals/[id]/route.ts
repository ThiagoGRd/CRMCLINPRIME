import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
} from "@/lib/server/api-auth";
import { isMissingColumnError } from "@/lib/server/supabase-admin";
import { dispatchOrgWebhook } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function OPTIONS() {
  return apiOptions();
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateApiRequest(req, "deals:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const { id } = await context.params;
  if (!UUID_RE.test(id)) {
    return apiError("invalid_id", "ID de deal inválido.", 400);
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const { data: existing, error: fetchErr } = await ctx.admin
    .from("crm_deals")
    .select("*")
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .maybeSingle();

  if (fetchErr) return apiError("query_failed", fetchErr.message, 500);
  if (!existing) return apiError("not_found", "Deal não encontrado.", 404);

  const basePatch: Record<string, unknown> = {};
  if (typeof body.stage_id === "string" && body.stage_id.trim()) {
    const stageId = body.stage_id.trim();
    const { data: stage } = await ctx.admin
      .from("crm_pipeline_stages")
      .select("id")
      .eq("id", stageId)
      .eq("org_id", ctx.orgId)
      .maybeSingle();
    if (!stage) {
      return apiError("validation_error", "stage_id não pertence à organização.", 400);
    }
    basePatch.stage_id = stageId;
    basePatch.moved_at = new Date().toISOString();
  }
  if (typeof body.position === "number" && Number.isFinite(body.position)) {
    basePatch.position = body.position;
  }

  const extendedPatch: Record<string, unknown> = {};
  if (body.lost_reason === null) {
    extendedPatch.lost_reason = null;
  } else if (typeof body.lost_reason === "string") {
    extendedPatch.lost_reason = body.lost_reason.trim() || null;
    if (body.lost_at === undefined) {
      extendedPatch.lost_at = extendedPatch.lost_reason ? new Date().toISOString() : null;
    }
  }
  if (body.lost_at === null) extendedPatch.lost_at = null;
  else if (typeof body.lost_at === "string") extendedPatch.lost_at = body.lost_at;

  if (Object.keys(basePatch).length === 0 && Object.keys(extendedPatch).length === 0) {
    return apiError("validation_error", "Informe ao menos stage_id, position ou lost_reason.", 400);
  }

  let { data: updated, error: updErr } = await ctx.admin
    .from("crm_deals")
    .update({ ...basePatch, ...extendedPatch })
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .select("*")
    .single();

  if (updErr && isMissingColumnError(updErr)) {
    if (Object.keys(basePatch).length === 0) {
      return apiError("migration_required", "Colunas lost_reason/lost_at ainda não foram migradas.", 503);
    }
    ({ data: updated, error: updErr } = await ctx.admin
      .from("crm_deals")
      .update(basePatch)
      .eq("id", id)
      .eq("org_id", ctx.orgId)
      .select("*")
      .single());
  }

  if (updErr || !updated) {
    return apiError("update_failed", updErr?.message ?? "Erro ao atualizar deal.", 500);
  }

  if (basePatch.stage_id && basePatch.stage_id !== existing.stage_id) {
    await dispatchOrgWebhook(
      ctx.orgId,
      "deal.stage_changed",
      {
        deal: updated,
        from_stage_id: existing.stage_id,
        to_stage_id: updated.stage_id,
        patient_id: updated.patient_id,
      },
      ctx.admin
    );
  }

  return apiOk({ deal: updated });
}
