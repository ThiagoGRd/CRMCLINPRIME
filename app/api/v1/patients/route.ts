import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
  normalizeLocalPhone,
  parsePagination,
  phoneCanon,
} from "@/lib/server/api-auth";
import { isMissingColumnError } from "@/lib/server/supabase-admin";
import { dispatchOrgWebhook } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VALID_FRONTS = new Set(["recepcao", "crc_leads", "comercial", "pos_venda"]);
const VALID_CONSENT = new Set(["pending", "granted", "revoked"]);

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "patients:read");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const sp = req.nextUrl.searchParams;
  const { limit, offset } = parsePagination(sp, 50, 200);
  const phone = sp.get("phone")?.trim() ?? "";
  const source = sp.get("source")?.trim() ?? "";
  const utmCampaign = sp.get("utm_campaign")?.trim() ?? "";
  const updatedSince = sp.get("updated_since")?.trim() ?? "";

  const runQuery = async (includeUtmFilter: boolean) => {
    let q = ctx.admin
      .from("crm_patients")
      .select("*", { count: "exact" })
      .eq("org_id", ctx.orgId);

    if (phone) {
      const canon = phoneCanon(phone);
      const digits = phone.replace(/\D/g, "");
      if (canon) {
        q = q.ilike("phone", `%${canon.slice(-8)}`);
      } else if (digits) {
        q = q.ilike("phone", `%${digits}%`);
      } else {
        q = q.eq("phone", phone);
      }
    }
    if (source) {
      q = q.ilike("source", source);
    }
    if (includeUtmFilter && utmCampaign) {
      q = q.eq("utm_campaign", utmCampaign);
    }
    if (updatedSince) {
      q = q.gte("updated_at", updatedSince);
    }

    return q
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);
  };

  let { data, error, count } = await runQuery(true);
  if (error && utmCampaign && isMissingColumnError(error)) {
    ({ data, error, count } = await runQuery(false));
  }

  if (error) {
    return apiError("query_failed", error.message, 500);
  }

  return apiOk(data ?? [], {
    limit,
    offset,
    total: count ?? (data?.length ?? 0),
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "patients:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const rawPhone = typeof body.phone === "string" ? body.phone.trim() : "";
  if (!rawPhone) {
    return apiError("validation_error", "Campo 'phone' é obrigatório.", 400);
  }

  const normalizedPhone = normalizeLocalPhone(rawPhone) || rawPhone;
  const canon = phoneCanon(normalizedPhone);
  const name =
    typeof body.name === "string" && body.name.trim()
      ? body.name.trim()
      : normalizedPhone;

  const basePayload: Record<string, unknown> = {
    name,
    phone: normalizedPhone,
  };
  if (typeof body.email === "string") basePayload.email = body.email.trim() || null;
  if (typeof body.cpf === "string") basePayload.cpf = body.cpf.trim() || null;
  if (typeof body.treatment_interest === "string") {
    basePayload.treatment_interest = body.treatment_interest.trim() || null;
  }
  if (body.treatment_value !== undefined) {
    const val = Number(body.treatment_value);
    if (Number.isFinite(val)) basePayload.treatment_value = val;
  }
  if (typeof body.source === "string") basePayload.source = body.source.trim() || null;
  if (typeof body.notes === "string") basePayload.notes = body.notes.trim() || null;
  if (Array.isArray(body.tags)) {
    basePayload.tags = body.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
  }
  if (typeof body.channel === "string") basePayload.channel = body.channel.trim() || null;
  if (typeof body.front === "string" && VALID_FRONTS.has(body.front)) {
    basePayload.front = body.front;
  }

  const extendedPayload: Record<string, unknown> = {};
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
    if (typeof body[field] === "string") {
      extendedPayload[field] = (body[field] as string).trim() || null;
    }
  }
  if (typeof body.consent_status === "string" && VALID_CONSENT.has(body.consent_status)) {
    extendedPayload.consent_status = body.consent_status;
    if (body.consent_status === "granted" || body.consent_status === "revoked") {
      extendedPayload.consent_at = new Date().toISOString();
    }
  }
  if (typeof body.marketing_opt_out === "boolean") {
    extendedPayload.marketing_opt_out = body.marketing_opt_out;
    extendedPayload.opt_out_at = body.marketing_opt_out ? new Date().toISOString() : null;
  }

  // Locate existing patient by canonical phone within the org.
  let existingId: string | null = null;
  if (canon) {
    const { data: rpcId, error: rpcErr } = await ctx.admin.rpc("find_patient_by_phone", {
      p_org: ctx.orgId,
      p_canon: canon,
    });
    if (!rpcErr && typeof rpcId === "string") {
      existingId = rpcId;
    } else {
      const { data: candidates } = await ctx.admin
        .from("crm_patients")
        .select("id, phone")
        .eq("org_id", ctx.orgId)
        .ilike("phone", `%${canon.slice(-8)}`)
        .limit(10);
      const match = (candidates ?? []).find(
        (c) => phoneCanon((c as { phone: string | null }).phone) === canon
      );
      if (match) existingId = (match as { id: string }).id;
    }
  }

  if (existingId) {
    const updatePatch: Record<string, unknown> = {
      ...basePayload,
      ...extendedPayload,
      updated_at: new Date().toISOString(),
    };
    delete updatePatch.phone; // keep original canonical phone unless explicitly empty
    let { data: updated, error: updErr } = await ctx.admin
      .from("crm_patients")
      .update(updatePatch)
      .eq("id", existingId)
      .eq("org_id", ctx.orgId)
      .select("*")
      .single();

    if (updErr && isMissingColumnError(updErr)) {
      const fallbackPatch: Record<string, unknown> = {
        ...basePayload,
        updated_at: new Date().toISOString(),
      };
      delete fallbackPatch.phone;
      ({ data: updated, error: updErr } = await ctx.admin
        .from("crm_patients")
        .update(fallbackPatch)
        .eq("id", existingId)
        .eq("org_id", ctx.orgId)
        .select("*")
        .single());
    }

    if (updErr || !updated) {
      return apiError("update_failed", updErr?.message ?? "Erro ao atualizar paciente.", 500);
    }

    return apiOk({ patient: updated, created: false }, undefined, 200);
  }

  const insertPayload = {
    org_id: ctx.orgId,
    source: (basePayload.source as string | undefined) ?? "API",
    ...basePayload,
    ...extendedPayload,
  };

  let { data: created, error: insErr } = await ctx.admin
    .from("crm_patients")
    .insert(insertPayload)
    .select("*")
    .single();

  if (insErr && isMissingColumnError(insErr)) {
    const fallbackInsert = {
      org_id: ctx.orgId,
      source: (basePayload.source as string | undefined) ?? "API",
      ...basePayload,
    };
    ({ data: created, error: insErr } = await ctx.admin
      .from("crm_patients")
      .insert(fallbackInsert)
      .select("*")
      .single());
  }

  if (insErr || !created) {
    return apiError("insert_failed", insErr?.message ?? "Erro ao criar paciente.", 500);
  }

  // Create initial deal in the first pipeline stage of the org.
  let dealId: string | null = null;
  const { data: firstStage } = await ctx.admin
    .from("crm_pipeline_stages")
    .select("id")
    .eq("org_id", ctx.orgId)
    .order("position", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (firstStage?.id) {
    const { data: deal } = await ctx.admin
      .from("crm_deals")
      .insert({
        org_id: ctx.orgId,
        patient_id: created.id,
        stage_id: firstStage.id,
        position: 0,
        moved_at: new Date().toISOString(),
      })
      .select("id")
      .maybeSingle();
    dealId = (deal?.id as string | undefined) ?? null;
  }

  await dispatchOrgWebhook(ctx.orgId, "patient.created", {
    patient: created,
    deal_id: dealId,
  }, ctx.admin);

  return apiOk({ patient: created, created: true, deal_id: dealId }, undefined, 201);
}
