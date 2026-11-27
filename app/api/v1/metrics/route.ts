import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
  phoneCanon,
} from "@/lib/server/api-auth";
import { isMissingColumnError } from "@/lib/server/supabase-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function pad2(n: number) {
  return String(n).padStart(2, "0");
}

function getMonthBounds(year: number, month: number) {
  const from = `${year}-${pad2(month)}-01`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const to = `${nextYear}-${pad2(nextMonth)}-01`;
  return { from, to };
}

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "metrics:read");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const sp = req.nextUrl.searchParams;
  const now = new Date();
  const yearParam = Number(sp.get("year") ?? now.getUTCFullYear());
  const monthParam = Number(sp.get("month") ?? now.getUTCMonth() + 1);
  const year = Number.isFinite(yearParam) && yearParam >= 2000 ? Math.floor(yearParam) : now.getUTCFullYear();
  const month = Number.isFinite(monthParam) && monthParam >= 1 && monthParam <= 12 ? Math.floor(monthParam) : now.getUTCMonth() + 1;

  const bounds = getMonthBounds(year, month);
  const from = sp.get("from")?.trim() || bounds.from;
  const to = sp.get("to")?.trim() || bounds.to;

  const [monthRpc, funnelRpc, slaRes] = await Promise.all([
    ctx.admin.rpc("get_month_metrics", { p_org: ctx.orgId, p_year: year, p_month: month }),
    ctx.admin.rpc("get_source_funnel", { p_org: ctx.orgId, p_from: from, p_to: to }),
    ctx.admin
      .from("crm_patients")
      .select("first_inbound_at, first_response_at")
      .eq("org_id", ctx.orgId)
      .gte("created_at", from)
      .lt("created_at", to)
      .not("first_inbound_at", "is", null)
      .not("first_response_at", "is", null)
      .limit(2000),
  ]);

  // RPCs guarded by is_org_member(p_org) raise 'sem acesso' under service_role (auth.uid() IS NULL);
  // compute org-scoped fallbacks directly when that happens.
  let monthMetrics: Record<string, unknown> | null =
    !monthRpc.error && monthRpc.data ? (monthRpc.data as Record<string, unknown>) : null;

  if (!monthMetrics) {
    const [salesRes, attRes] = await Promise.all([
      ctx.admin
        .from("crm_sales")
        .select("amount")
        .eq("org_id", ctx.orgId)
        .gte("sale_date", bounds.from)
        .lt("sale_date", bounds.to),
      ctx.admin
        .from("crm_attendances")
        .select("status")
        .eq("org_id", ctx.orgId)
        .eq("in_funnel", true)
        .gte("appt_date", bounds.from)
        .lt("appt_date", bounds.to),
    ]);
    if (salesRes.error && attRes.error) {
      return apiError("metrics_failed", salesRes.error.message, 500);
    }
    const sales = (salesRes.data ?? []) as { amount: number | string | null }[];
    const faturamento = sales.reduce((acc, s) => acc + (Number(s.amount) || 0), 0);
    const vendas = sales.length;
    const attendances = (attRes.data ?? []) as { status: string | null }[];
    const comparecimentos = attendances.filter((a) => a.status === "compareceu").length;
    const agendamentos = attendances.length;
    monthMetrics = {
      faturamento: Math.round(faturamento * 100) / 100,
      vendas,
      comparecimentos,
      agendamentos,
      ticket_medio: vendas > 0 ? Math.round((faturamento / vendas) * 100) / 100 : 0,
    };
  }

  let sourceFunnel: unknown[] | null =
    !funnelRpc.error && Array.isArray(funnelRpc.data) ? (funnelRpc.data as unknown[]) : null;

  if (!sourceFunnel) {
    const [patRes, attRes, estRes] = await Promise.all([
      ctx.admin
        .from("crm_patients")
        .select("id, phone, source, utm_campaign, ctwa_clid, created_at")
        .eq("org_id", ctx.orgId)
        .gte("created_at", from)
        .lt("created_at", to)
        .limit(5000),
      ctx.admin
        .from("crm_attendances")
        .select("phone, appt_date, status")
        .eq("org_id", ctx.orgId)
        .eq("in_funnel", true)
        .limit(5000),
      ctx.admin
        .from("crm_estimates")
        .select("phone_canon, est_date, status, amount")
        .eq("org_id", ctx.orgId)
        .limit(5000),
    ]);

    let patients = (patRes.data ?? []) as {
      id: string;
      phone: string | null;
      source: string | null;
      utm_campaign?: string | null;
      ctwa_clid?: string | null;
      created_at: string;
    }[];

    if (patRes.error && isMissingColumnError(patRes.error)) {
      const legacyPat = await ctx.admin
        .from("crm_patients")
        .select("id, phone, source, created_at")
        .eq("org_id", ctx.orgId)
        .gte("created_at", from)
        .lt("created_at", to)
        .limit(5000);
      patients = (legacyPat.data ?? []) as typeof patients;
    }

    const attByPhone = new Map<string, { maxAppt: string; maxComp: string | null }>();
    for (const a of (attRes.data ?? []) as { phone: string | null; appt_date: string; status: string }[]) {
      const pc = phoneCanon(a.phone);
      if (!pc) continue;
      const cur = attByPhone.get(pc) ?? { maxAppt: "", maxComp: null };
      if (a.appt_date > cur.maxAppt) cur.maxAppt = a.appt_date;
      if (a.status === "compareceu" && (!cur.maxComp || a.appt_date > cur.maxComp)) {
        cur.maxComp = a.appt_date;
      }
      attByPhone.set(pc, cur);
    }

    const estByPhone = new Map<string, { maxEst: string; approved: { est_date: string; amount: number }[] }>();
    for (const e of (estRes.data ?? []) as {
      phone_canon: string | null;
      est_date: string | null;
      status: string;
      amount: number;
    }[]) {
      if (!e.phone_canon || !e.est_date) continue;
      const cur = estByPhone.get(e.phone_canon) ?? { maxEst: "", approved: [] };
      if (e.est_date > cur.maxEst) cur.maxEst = e.est_date;
      if (e.status === "APPROVED") cur.approved.push({ est_date: e.est_date, amount: Number(e.amount) || 0 });
      estByPhone.set(e.phone_canon, cur);
    }

    const seen = new Set<string>();
    const agg = new Map<
      string,
      {
        source: string;
        leads: number;
        agendados: number;
        compareceram: number;
        orcamentos: number;
        aprovados: number;
        receita: number;
        ctwa_leads: number;
      }
    >();

    for (const p of patients) {
      const pc = phoneCanon(p.phone);
      const dedupeKey = pc ?? p.id;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      const src =
        p.utm_campaign?.trim() ||
        (p.source?.trim() ? p.source.trim().replace(/^./, (c) => c.toUpperCase()) : "") ||
        "Sem origem";
      const bucket = agg.get(src) ?? {
        source: src,
        leads: 0,
        agendados: 0,
        compareceram: 0,
        orcamentos: 0,
        aprovados: 0,
        receita: 0,
        ctwa_leads: 0,
      };
      const d0 = p.created_at.slice(0, 10);
      bucket.leads += 1;
      if (p.ctwa_clid?.trim()) bucket.ctwa_leads += 1;

      const att = pc ? attByPhone.get(pc) : undefined;
      if (att && att.maxAppt >= d0) bucket.agendados += 1;
      if (att?.maxComp && att.maxComp >= d0) bucket.compareceram += 1;

      const est = pc ? estByPhone.get(pc) : undefined;
      if (est && est.maxEst >= d0) bucket.orcamentos += 1;
      const rec = (est?.approved ?? [])
        .filter((x) => x.est_date >= d0)
        .reduce((sum, x) => sum + x.amount, 0);
      if (rec > 0) {
        bucket.aprovados += 1;
        bucket.receita += rec;
      }
      agg.set(src, bucket);
    }

    sourceFunnel = Array.from(agg.values()).sort((a, b) => b.leads - a.leads);
  }

  let sla: {
    avg_first_response_seconds: number | null;
    avg_first_response_minutes: number | null;
    sample_size: number;
  } = {
    avg_first_response_seconds: null,
    avg_first_response_minutes: null,
    sample_size: 0,
  };

  if (!slaRes.error && slaRes.data) {
    const diffs: number[] = [];
    for (const row of slaRes.data as { first_inbound_at: string; first_response_at: string }[]) {
      const t1 = Date.parse(row.first_inbound_at);
      const t2 = Date.parse(row.first_response_at);
      if (Number.isFinite(t1) && Number.isFinite(t2) && t2 >= t1) {
        diffs.push((t2 - t1) / 1000);
      }
    }
    if (diffs.length > 0) {
      const avgSec = diffs.reduce((a, b) => a + b, 0) / diffs.length;
      sla = {
        avg_first_response_seconds: Math.round(avgSec),
        avg_first_response_minutes: Math.round((avgSec / 60) * 10) / 10,
        sample_size: diffs.length,
      };
    }
  } else if (slaRes.error && !isMissingColumnError(slaRes.error)) {
    return apiError("sla_query_failed", slaRes.error.message, 500);
  }

  return apiOk({
    period: { year, month, from, to },
    month_metrics: monthMetrics,
    source_funnel: sourceFunnel,
    sla,
  });
}
