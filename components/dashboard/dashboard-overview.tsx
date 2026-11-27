import { createClient } from "@/lib/supabase/server";
import { getMyOrg } from "@/lib/org";
import { formatCurrency, MES_FULL, formatDateBR } from "@/lib/format";
import { Card } from "@/components/ui/card";
import { LeadsChart } from "@/components/dashboard/leads-chart";
import { SyncClinicorpButton } from "@/components/sync-clinicorp-button";
import { DollarSign, ShoppingBag, UserCheck, Receipt, Clock } from "lucide-react";

type Metrics = {
  faturamento: number;
  vendas: number;
  comparecimentos: number;
  agendamentos: number;
  ticket_medio: number;
};

export type SlaRow = {
  first_inbound_at?: string | null;
  first_response_at?: string | null;
};

export function computeAverageSlaMinutes(rows: SlaRow[]): {
  avgMinutes: number | null;
  count: number;
} {
  let totalMinutes = 0;
  let count = 0;
  for (const row of rows) {
    if (!row.first_inbound_at || !row.first_response_at) continue;
    const inboundMs = Date.parse(row.first_inbound_at);
    const responseMs = Date.parse(row.first_response_at);
    if (!Number.isFinite(inboundMs) || !Number.isFinite(responseMs)) continue;
    if (responseMs < inboundMs) continue;
    totalMinutes += (responseMs - inboundMs) / 60000;
    count++;
  }
  if (count === 0) return { avgMinutes: null, count: 0 };
  return { avgMinutes: Math.round(totalMinutes / count), count };
}

export function formatSlaDuration(minutes: number | null): string {
  if (minutes === null || !Number.isFinite(minutes)) return "—";
  if (minutes < 1) return "< 1 min";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return m > 0 ? `${h}h ${m}min` : `${h}h`;
}

function computeWeekly(rows: { created_at: string }[], now: Date) {
  const weeks = 6;
  const out: { label: string; novos: number }[] = [];
  for (let i = weeks - 1; i >= 0; i--) {
    const end = new Date(now);
    end.setDate(now.getDate() - i * 7);
    const start = new Date(end);
    start.setDate(end.getDate() - 7);
    const novos = rows.filter((r) => {
      const d = new Date(r.created_at);
      return d > start && d <= end;
    }).length;
    out.push({ label: i === 0 ? "Esta sem." : `${weeks - i}ª sem`, novos });
  }
  return out;
}

export async function DashboardOverview() {
  const supabase = await createClient();
  const org = await getMyOrg(supabase);
  if (!org) {
    return (
      <div className="p-8 text-center text-muted-foreground">
        Sua conta ainda não está vinculada a uma organização.
      </div>
    );
  }
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const monthStartIso = new Date(year, month - 1, 1).toISOString();

  const [
    { data: mRaw },
    { data: weekRows },
    { data: events },
    { data: recent },
    slaRes,
  ] = await Promise.all([
    supabase.rpc("get_month_metrics", { p_org: org.id, p_year: year, p_month: month }),
    supabase
      .from("patients")
      .select("created_at")
      .eq("org_id", org.id)
      .gte("created_at", new Date(now.getTime() - 42 * 24 * 3600 * 1000).toISOString())
      .limit(5000),
    supabase
      .from("activity_logs")
      .select("action, details, created_at, patient:patients(name)")
      .eq("org_id", org.id)
      .order("created_at", { ascending: false })
      .limit(8),
    supabase
      .from("patients")
      .select("name, source, created_at")
      .eq("org_id", org.id)
      .order("created_at", { ascending: false })
      .limit(8),
    supabase
      .from("patients")
      .select("first_inbound_at, first_response_at")
      .eq("org_id", org.id)
      .not("first_inbound_at", "is", null)
      .not("first_response_at", "is", null)
      .gte("first_inbound_at", monthStartIso)
      .limit(1000)
      .then(
        (res) => res,
        () => ({ data: null, error: { message: "unavailable" } })
      ),
  ]);

  const m = (mRaw ?? {}) as Metrics;
  const series = computeWeekly((weekRows ?? []) as { created_at: string }[], now);
  const recentLeads = (recent ?? []) as { name: string; source: string; created_at: string }[];
  const sla = slaRes && !slaRes.error
    ? computeAverageSlaMinutes((slaRes.data ?? []) as SlaRow[])
    : { avgMinutes: null, count: 0 };

  type EventRow = {
    action: string;
    details: Record<string, unknown> | null;
    created_at: string;
    patient: { name: string } | { name: string }[] | null;
  };
  const recentEvents = ((events ?? []) as EventRow[]).map((e) => {
    const p = Array.isArray(e.patient) ? e.patient[0] : e.patient;
    const name = p?.name ?? "Paciente";
    let text = "";
    if (e.action === "message_sent") text = `Mensagem enviada para ${name}`;
    else if (e.action === "stage_moved")
      text = `${name}: ${e.details?.from_stage ?? "?"} → ${e.details?.to_stage ?? "?"}`;
    else text = `${e.action} — ${name}`;
    return { text, date: e.created_at };
  });

  const kpis = [
    {
      label: "Faturamento do mês",
      value: formatCurrency(m.faturamento ?? 0),
      hint: `em ${MES_FULL[month - 1]}`,
      icon: DollarSign,
      accent: "from-emerald-500/20 to-emerald-500/5 text-emerald-400 border-emerald-500/25",
      bar: "bg-emerald-500",
    },
    {
      label: "Vendas do mês",
      value: String(m.vendas ?? 0),
      hint: "orçamentos aprovados",
      icon: ShoppingBag,
      accent: "from-indigo-500/20 to-indigo-500/5 text-indigo-400 border-indigo-500/25",
      bar: "bg-indigo-500",
    },
    {
      label: "Comparecimentos",
      value: String(m.comparecimentos ?? 0),
      hint: `${m.agendamentos ?? 0} agendados no mês`,
      icon: UserCheck,
      accent: "from-sky-500/20 to-sky-500/5 text-sky-400 border-sky-500/25",
      bar: "bg-sky-500",
    },
    {
      label: "Ticket médio",
      value: formatCurrency(m.ticket_medio ?? 0),
      hint: "por venda aprovada",
      icon: Receipt,
      accent: "from-amber-500/20 to-amber-500/5 text-amber-400 border-amber-500/25",
      bar: "bg-amber-500",
    },
    {
      label: "SLA — 1ª Resposta",
      value: formatSlaDuration(sla.avgMinutes),
      hint: sla.count > 0 ? `${sla.count} atendimento(s) no mês` : "aguardando medições",
      icon: Clock,
      accent: "from-violet-500/20 to-violet-500/5 text-violet-400 border-violet-500/25",
      bar: "bg-violet-500",
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.07] bg-card/60 px-4 py-3">
        <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
          <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.8)]" />
          <span>
            Indicadores de <strong className="font-semibold text-foreground">{MES_FULL[month - 1]}</strong> — sincronizados com Clinicorp & WhatsApp
          </span>
        </div>
        <SyncClinicorpButton year={year} month={month} />
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {kpis.map((k) => {
          const Icon = k.icon;
          return (
            <Card
              key={k.label}
              className="relative gap-0 overflow-hidden p-5 transition-all duration-200 hover:-translate-y-0.5 hover:border-white/15"
            >
              <div className={`absolute inset-x-0 top-0 h-0.5 ${k.bar} opacity-75`} />
              <div className="flex items-start justify-between gap-3">
                <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
                  {k.label}
                </span>
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border bg-gradient-to-br ${k.accent}`}
                >
                  <Icon className="h-4 w-4" />
                </div>
              </div>
              <div className="mt-3 font-heading text-3xl font-extrabold tracking-tight tabular-nums">
                {k.value}
              </div>
              <div className="mt-2 flex items-center gap-1.5 text-xs font-medium text-emerald-400/90">
                <span>↗</span>
                <span>{k.hint}</span>
              </div>
            </Card>
          );
        })}
      </div>

      {/* Gráfico + atividade */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="p-6 lg:col-span-2">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <div className="font-heading text-base font-bold">Entrada de leads</div>
              <div className="text-xs text-muted-foreground">
                Novos leads captados por semana (últimas 6 semanas)
              </div>
            </div>
          </div>
          <LeadsChart data={series} />
        </Card>

        <Card className="p-6">
          <div className="mb-4 flex items-center justify-between">
            <div className="font-heading text-base font-bold">
              {recentEvents.length > 0 ? "Eventos recentes" : "Leads recentes"}
            </div>
            <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              Últimos {recentEvents.length > 0 ? recentEvents.length : recentLeads.length}
            </span>
          </div>
          <div className="divide-y divide-white/[0.06]">
            {recentEvents.length > 0
              ? recentEvents.map((e, i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 truncate text-sm text-foreground/90">{e.text}</div>
                    <div className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {formatDateBR(e.date)}
                    </div>
                  </div>
                ))
              : recentLeads.map((l, i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium text-foreground/95">{l.name}</div>
                      <div className="text-xs text-muted-foreground">{l.source || "Geral"}</div>
                    </div>
                    <div className="shrink-0 rounded-md bg-white/[0.04] px-2 py-0.5 text-xs tabular-nums text-muted-foreground">
                      {formatDateBR(l.created_at)}
                    </div>
                  </div>
                ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
