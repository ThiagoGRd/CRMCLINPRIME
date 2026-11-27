"use client";

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { formatCurrency } from "@/lib/format";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Row = {
  source: string;
  leads: number;
  ctwa_leads: number;
  agendados: number;
  compareceram: number;
  orcamentos: number;
  aprovados: number;
  receita: number;
};

type CapiRow = {
  event_name: string;
  value: number | null;
  status: string;
  created_at: string;
};

const iso = (d: Date) => d.toISOString().slice(0, 10);
const NOW = new Date();
// Padrão: últimos 3 meses fechados + o atual.
const DEFAULT_FROM = iso(new Date(NOW.getFullYear(), NOW.getMonth() - 3, 1));
const DEFAULT_TO = iso(new Date(NOW.getFullYear(), NOW.getMonth() + 1, 1));

const STAGES: { key: keyof Row; label: string }[] = [
  { key: "leads", label: "Leads" },
  { key: "agendados", label: "Agendados" },
  { key: "compareceram", label: "Compareceram" },
  { key: "orcamentos", label: "Orçamento" },
  { key: "aprovados", label: "Aprovados" },
];

const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");

export function ResultadosClient() {
  const org = useOrg();
  const supabase = useMemo(() => createClient(), []);
  const [from, setFrom] = useState(DEFAULT_FROM);
  const [to, setTo] = useState(DEFAULT_TO);

  const { data: rows = [], isLoading, error } = useQuery({
    queryKey: ["source-funnel", org.id, from, to],
    enabled: !!from && !!to,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_source_funnel", {
        p_org: org.id,
        p_from: from,
        p_to: to,
      });
      if (error) throw error;
      return ((data ?? []) as Partial<Row>[]).map((r) => ({
        source: String(r.source ?? "Sem origem"),
        leads: Number(r.leads) || 0,
        ctwa_leads: Number(r.ctwa_leads) || 0,
        agendados: Number(r.agendados) || 0,
        compareceram: Number(r.compareceram) || 0,
        orcamentos: Number(r.orcamentos) || 0,
        aprovados: Number(r.aprovados) || 0,
        receita: Number(r.receita) || 0,
      }));
    },
  });

  const { data: capi } = useQuery({
    queryKey: ["capi-events-summary", org.id, from, to],
    enabled: !!from && !!to,
    queryFn: async () => {
      try {
        const { data, error } = await supabase
          .from("crm_capi_events")
          .select("event_name, value, status, created_at")
          .eq("org_id", org.id)
          .gte("created_at", from)
          .lt("created_at", to)
          .limit(5000);
        if (error) return { unavailable: true, rows: [] as CapiRow[] };
        return { unavailable: false, rows: (data ?? []) as CapiRow[] };
      } catch {
        return { unavailable: true, rows: [] as CapiRow[] };
      }
    },
  });

  const total = rows.reduce<Row>(
    (t, r) => ({
      source: "Total",
      leads: t.leads + r.leads,
      ctwa_leads: t.ctwa_leads + r.ctwa_leads,
      agendados: t.agendados + r.agendados,
      compareceram: t.compareceram + r.compareceram,
      orcamentos: t.orcamentos + r.orcamentos,
      aprovados: t.aprovados + r.aprovados,
      receita: t.receita + r.receita,
    }),
    {
      source: "Total",
      leads: 0,
      ctwa_leads: 0,
      agendados: 0,
      compareceram: 0,
      orcamentos: 0,
      aprovados: 0,
      receita: 0,
    }
  );

  const capiRows = capi?.rows ?? [];
  const capiSent = capiRows.filter((e) => e.status === "sent" || e.status === "ok");
  const capiSourceRows = capiSent.length > 0 ? capiSent : capiRows;
  const qualifiedCount = capiSourceRows.filter((e) => e.event_name === "QualifiedLead").length;
  const checkoutCount = capiSourceRows.filter((e) => e.event_name === "InitiateCheckout").length;
  const purchaseRows = capiSourceRows.filter((e) => e.event_name === "Purchase");
  const purchaseCount = purchaseRows.length;
  const reportedRevenue = purchaseRows.reduce((sum, e) => sum + (Number(e.value) || 0), 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="res-from">Leads criados de</Label>
          <Input
            id="res-from"
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="w-[160px]"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="res-to">até (exclusive)</Label>
          <Input
            id="res-to"
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="w-[160px]"
          />
        </div>
        <p className="max-w-md text-xs text-muted-foreground">
          Acompanha os leads criados no período até o resultado final: agenda e orçamentos do Clinicorp,
          cruzados pelo telefone.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-6">
        {STAGES.map((s, i) => (
          <Card key={s.key} className="gap-0 p-5">
            <div className="text-sm text-muted-foreground">{s.label}</div>
            <div className="mt-2 font-heading text-3xl font-extrabold">{total[s.key] as number}</div>
            {i === 0 && total.ctwa_leads > 0 && (
              <div className="mt-1 text-xs text-sky-400">
                {total.ctwa_leads} via Click-to-WhatsApp
              </div>
            )}
            {i > 0 && (
              <div className="mt-1 text-xs text-emerald-400">
                {pct(total[s.key] as number, total[STAGES[i - 1].key] as number)} do anterior
              </div>
            )}
          </Card>
        ))}
        <Card className="gap-0 p-5">
          <div className="text-sm text-muted-foreground">Receita aprovada</div>
          <div className="mt-2 font-heading text-xl font-extrabold">{formatCurrency(total.receita)}</div>
        </Card>
      </div>

      {/* Painel Meta CAPI */}
      <div>
        <div className="mb-3 flex items-center justify-between">
          <div className="font-heading text-[15px] font-bold">Conversões Offline Meta CAPI</div>
          <span className="text-xs text-muted-foreground">
            Eventos registrados em crm_capi_events no período
          </span>
        </div>
        {capi?.unavailable ? (
          <Card className="p-4 text-sm text-amber-300/90">
            Painel Meta CAPI aguardando criação da tabela <code className="rounded bg-black/30 px-1 text-xs">crm_capi_events</code> no banco remoto.
          </Card>
        ) : (
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            <Card className="gap-0 p-5">
              <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">QualifiedLead</div>
              <div className="mt-2 font-heading text-2xl font-extrabold tabular-nums text-sky-400">
                {qualifiedCount}
              </div>
              <div className="mt-1 text-xs text-muted-foreground">agendamentos qualificados</div>
            </Card>
            <Card className="gap-0 p-5">
              <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">InitiateCheckout</div>
              <div className="mt-2 font-heading text-2xl font-extrabold tabular-nums text-amber-400">
                {checkoutCount}
              </div>
              <div className="mt-1 text-xs text-muted-foreground">comparecimentos / orçamentos</div>
            </Card>
            <Card className="gap-0 p-5">
              <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Purchase</div>
              <div className="mt-2 font-heading text-2xl font-extrabold tabular-nums text-emerald-400">
                {purchaseCount}
              </div>
              <div className="mt-1 text-xs text-muted-foreground">vendas reportadas à Meta</div>
            </Card>
            <Card className="gap-0 p-5">
              <div className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Receita reportada (CAPI)</div>
              <div className="mt-2 font-heading text-2xl font-extrabold tabular-nums text-emerald-400">
                {formatCurrency(reportedRevenue)}
              </div>
              <div className="mt-1 text-xs text-muted-foreground">soma dos eventos Purchase</div>
            </Card>
          </div>
        )}
      </div>

      <div>
        <div className="mb-3 font-heading text-[15px] font-bold">Por origem</div>
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th className="px-4 py-3 font-semibold">Origem</th>
                <th className="px-4 py-3 font-semibold">Leads</th>
                <th className="px-4 py-3 font-semibold">CTWA</th>
                <th className="px-4 py-3 font-semibold">Agendados</th>
                <th className="px-4 py-3 font-semibold">Compareceram</th>
                <th className="px-4 py-3 font-semibold">Orçamento</th>
                <th className="px-4 py-3 font-semibold">Aprovados</th>
                <th className="px-4 py-3 font-semibold">Lead → Aprovado</th>
                <th className="px-4 py-3 font-semibold">Receita</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-muted-foreground">
                    Carregando...
                  </td>
                </tr>
              )}
              {error && (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-red-400">
                    Erro ao carregar o relatório.
                  </td>
                </tr>
              )}
              {!isLoading && !error && rows.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-6 text-center text-muted-foreground">
                    Nenhum lead no período.
                  </td>
                </tr>
              )}
              {[...rows, ...(rows.length > 1 ? [total] : [])].map((r) => (
                <tr
                  key={r.source}
                  className={`border-b border-white/[.04] last:border-0 ${r === total ? "font-semibold" : ""}`}
                >
                  <td className="px-4 py-3">{r.source}</td>
                  <td className="px-4 py-3">{r.leads}</td>
                  <td className="px-4 py-3">
                    {r.ctwa_leads}
                    {r.leads > 0 && r.ctwa_leads > 0 && (
                      <span className="ml-1.5 text-[11px] text-sky-400">
                        {pct(r.ctwa_leads, r.leads)}
                      </span>
                    )}
                  </td>
                  {STAGES.slice(1).map((s, idx) => {
                    const prevKey = STAGES[idx].key;
                    return (
                      <td key={s.key} className="px-4 py-3">
                        {r[s.key] as number}
                        <span className="ml-1.5 text-[11px] text-muted-foreground">
                          {pct(r[s.key] as number, r[prevKey] as number)}
                        </span>
                      </td>
                    );
                  })}
                  <td className="px-4 py-3">{pct(r.aprovados, r.leads)}</td>
                  <td className="px-4 py-3">{formatCurrency(r.receita)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
