import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
  parsePagination,
} from "@/lib/server/api-auth";
import { isMissingColumnError } from "@/lib/server/supabase-admin";
import { dispatchOrgWebhook } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "deals:read");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const sp = req.nextUrl.searchParams;
  const { limit, offset } = parsePagination(sp, 100, 500);
  const stageId = sp.get("stage_id")?.trim() ?? "";
  const patientId = sp.get("patient_id")?.trim() ?? "";

  let dealsQuery = ctx.admin
    .from("crm_deals")
    .select("*", { count: "exact" })
    .eq("org_id", ctx.orgId);

  if (stageId) dealsQuery = dealsQuery.eq("stage_id", stageId);
  if (patientId) dealsQuery = dealsQuery.eq("patient_id", patientId);

  const [stagesRes, dealsRes] = await Promise.all([
    ctx.admin
      .from("crm_pipeline_stages")
      .select("id, name, position, color, org_id")
      .eq("org_id", ctx.orgId)
      .order("position", { ascending: true }),
    dealsQuery
      .order("moved_at", { ascending: false })
      .range(offset, offset + limit - 1),
  ]);

  if (stagesRes.error) return apiError("query_failed", stagesRes.error.message, 500);
  if (dealsRes.error) return apiError("query_failed", dealsRes.error.message, 500);

  return apiOk(
    {
      stages: stagesRes.data ?? [],
      deals: dealsRes.data ?? [],
    },
    {
      limit,
      offset,
      total: dealsRes.count ?? (dealsRes.data?.length ?? 0),
    }
  );
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "deals:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const patientId = typeof body.patient_id === "string" ? body.patient_id.trim() : "";
  if (!patientId) {
    return apiError("validation_error", "Campo 'patient_id' é obrigatório.", 400);
  }

  const { data: patient } = await ctx.admin
    .from("crm_patients")
    .select("id")
    .eq("id", patientId)
    .eq("org_id", ctx.orgId)
    .maybeSingle();

  if (!patient) {
    return apiError("not_found", "Paciente não encontrado nesta organização.", 404);
  }

  let stageId = typeof body.stage_id === "string" ? body.stage_id.trim() : "";
  if (stageId) {
    const { data: stage } = await ctx.admin
      .from("crm_pipeline_stages")
      .select("id")
      .eq("id", stageId)
      .eq("org_id", ctx.orgId)
      .maybeSingle();
    if (!stage) {
      return apiError("validation_error", "stage_id não pertence à organização.", 400);
    }
  } else {
    const { data: firstStage } = await ctx.admin
      .from("crm_pipeline_stages")
      .select("id")
      .eq("org_id", ctx.orgId)
      .order("position", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (!firstStage) {
      return apiError("not_found", "Nenhuma etapa de funil configurada.", 404);
    }
    stageId = firstStage.id as string;
  }

  const position = typeof body.position === "number" && Number.isFinite(body.position) ? body.position : 0;
  const movedAt = new Date().toISOString();
  const extended: Record<string, unknown> = {};
  if (typeof body.lost_reason === "string") extended.lost_reason = body.lost_reason.trim() || null;
  if (typeof body.lost_at === "string") extended.lost_at = body.lost_at;

  const { data: existingDeal } = await ctx.admin
    .from("crm_deals")
    .select("id, stage_id")
    .eq("org_id", ctx.orgId)
    .eq("patient_id", patientId)
    .maybeSingle();

  if (existingDeal) {
    const baseUpdate = { stage_id: stageId, position, moved_at: movedAt };
    let { data: deal, error } = await ctx.admin
      .from("crm_deals")
      .update({ ...baseUpdate, ...extended })
      .eq("id", existingDeal.id)
      .eq("org_id", ctx.orgId)
      .select("*")
      .single();

    if (error && isMissingColumnError(error)) {
      ({ data: deal, error } = await ctx.admin
        .from("crm_deals")
        .update(baseUpdate)
        .eq("id", existingDeal.id)
        .eq("org_id", ctx.orgId)
        .select("*")
        .single());
    }

    if (error || !deal) {
      return apiError("update_failed", error?.message ?? "Erro ao mover deal.", 500);
    }

    if (existingDeal.stage_id !== stageId) {
      await dispatchOrgWebhook(
        ctx.orgId,
        "deal.stage_changed",
        {
          deal,
          from_stage_id: existingDeal.stage_id,
          to_stage_id: stageId,
          patient_id: patientId,
        },
        ctx.admin
      );
    }

    return apiOk({ deal, created: false }, undefined, 200);
  }

  const baseInsert = {
    org_id: ctx.orgId,
    patient_id: patientId,
    stage_id: stageId,
    position,
    moved_at: movedAt,
  };
  let { data: deal, error } = await ctx.admin
    .from("crm_deals")
    .insert({ ...baseInsert, ...extended })
    .select("*")
    .single();

  if (error && isMissingColumnError(error)) {
    ({ data: deal, error } = await ctx.admin
      .from("crm_deals")
      .insert(baseInsert)
      .select("*")
      .single());
  }

  if (error || !deal) {
    return apiError("insert_failed", error?.message ?? "Erro ao criar deal.", 500);
  }

  await dispatchOrgWebhook(
    ctx.orgId,
    "deal.stage_changed",
    {
      deal,
      from_stage_id: null,
      to_stage_id: stageId,
      patient_id: patientId,
    },
    ctx.admin
  );

  return apiOk({ deal, created: true }, undefined, 201);
}
