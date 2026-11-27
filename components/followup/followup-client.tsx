"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { formatCurrency, formatPhoneDisplay, formatDateBR } from "@/lib/format";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { AlertTriangle, MessageSquare, Play, Star, RefreshCw, UserX } from "lucide-react";
import { toast } from "sonner";

const CC_SHORT: Record<string, { txt: string; color: string }> = {
  OPEN: { txt: "Em aberto", color: "#3b82f6" },
  FOLLOWUP: { txt: "Follow-up", color: "#f59e0b" },
};
const SIT: Record<string, { txt: string; color: string }> = {
  active: { txt: "Na cadência", color: "#3b82f6" },
  responded: { txt: "Respondeu", color: "#10b981" },
  rescheduled: { txt: "Reagendou", color: "#10b981" },
  completed: { txt: "Concluída", color: "#94a3b8" },
  paused_human: { txt: "Humano assumiu", color: "#94a3b8" },
  stopped: { txt: "Parada", color: "#94a3b8" },
};

type Budget = {
  id: string;
  name: string;
  phone: string | null;
  clinicorp_status: string | null;
  clinicorp_amount: number | null;
  clinicorp_date: string | null;
};
type NoShow = {
  patient_name: string | null;
  phone: string | null;
  appt_date: string | null;
  category: string | null;
};
type Enrollment = {
  id: string;
  cadence_key?: string;
  patient_name: string | null;
  phone: string;
  current_step: number;
  next_send_at: string | null;
  status: string;
  target_ref?: string | null;
};
type CadenceStep = { step: number; offset_hours?: number; message: string };
type Cadence = { id: string; key: string; name?: string | null; active: boolean; steps: CadenceStep[] };
type DryRunResult = {
  ok?: boolean;
  dry_run?: boolean;
  enabled?: boolean;
  enrolled?: number;
  due?: number;
  sent?: number;
  stopped?: number;
  note?: string;
  error?: string;
  plan?: { name?: string; phone?: string; step?: number; action?: string; reason?: string; message?: string }[];
};

const CADENCE_META: Record<
  "resgate_falta" | "review_gmn" | "recorrencia_clinica",
  {
    title: string;
    subtitle: string;
    stepLabels: string[];
    varsHint: string;
    icon: typeof UserX;
  }
> = {
  resgate_falta: {
    title: "Resgate de Falta (Layla)",
    subtitle:
      "Envia automaticamente uma sequência para quem faltou (funil), das 9h às 18h, seg–sáb. Para se responder ou reagendar.",
    stepLabels: ["1º toque (mesmo dia)", "2º toque (+2 dias)", "3º toque (+5 dias)", "4º toque (+10 dias)"],
    varsHint: "Variáveis: {nome}",
    icon: UserX,
  },
  review_gmn: {
    title: "Google Reviews & Pós-Consulta",
    subtitle:
      "Coleta nota 1 a 5 após comparecimento: notas 4–5 recebem link direto do Google Meu Negócio; 1–3 abrem tarefa de atenção.",
    stepLabels: ["1º toque (+2h pós-consulta)", "2º toque (+48h lembrete)"],
    varsHint: "Variáveis: {nome}",
    icon: Star,
  },
  recorrencia_clinica: {
    title: "Recorrência & Retorno Preventivo",
    subtitle:
      "Reativa pacientes no ciclo ideal do procedimento (Botox 105d, Profilaxia 165d, Bioestimulador 270d, Implante 350d).",
    stepLabels: ["1º toque (abertura do ciclo)", "2º toque (+7 dias)"],
    varsHint: "Variáveis: {nome}, {procedimento}",
    icon: RefreshCw,
  },
};

function formatStepOffset(offsetHours?: number, fallback?: string): string {
  if (typeof offsetHours !== "number" || !Number.isFinite(offsetHours)) return fallback ?? "Toque";
  if (offsetHours === 0) return "Imediato (0h)";
  if (offsetHours < 24) return `+${offsetHours}h`;
  const days = Math.round(offsetHours / 24);
  return `+${days} dia${days > 1 ? "s" : ""}`;
}

export function FollowupClient({ mode }: { mode?: "orcamentos" | "cadencias" } = {}) {
  const org = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const supabase = useMemo(() => createClient(), []);

  async function atenderByPhone(phone: string | null) {
    const d = String(phone ?? "").replace(/\D/g, "");
    if (!d) return;
    const { data } = await supabase
      .from("patients")
      .select("id")
      .eq("org_id", org.id)
      .ilike("phone", `%${d.slice(-8)}`)
      .limit(1)
      .maybeSingle();
    if (data?.id) router.push(`/inbox?p=${data.id}`);
    else toast.error("Paciente não encontrado no CRM");
  }

  if (mode === "orcamentos") {
    return (
      <OrcamentosPanel
        supabase={supabase}
        orgId={org.id}
        qc={qc}
        onAtender={(id) => router.push(`/inbox?p=${id}`)}
      />
    );
  }

  if (mode === "cadencias") {
    return (
      <CadenciasPanel
        supabase={supabase}
        orgId={org.id}
        qc={qc}
        atenderByPhone={atenderByPhone}
      />
    );
  }

  return (
    <Tabs defaultValue="orcamentos">
      <TabsList>
        <TabsTrigger value="orcamentos">Orçamentos em aberto</TabsTrigger>
        <TabsTrigger value="cadencias">Cadências</TabsTrigger>
      </TabsList>

      <TabsContent value="orcamentos" className="mt-5">
        <OrcamentosPanel
          supabase={supabase}
          orgId={org.id}
          qc={qc}
          onAtender={(id) => router.push(`/inbox?p=${id}`)}
        />
      </TabsContent>

      <TabsContent value="cadencias" className="mt-5">
        <CadenciasPanel
          supabase={supabase}
          orgId={org.id}
          qc={qc}
          atenderByPhone={atenderByPhone}
        />
      </TabsContent>
    </Tabs>
  );
}

function Stat({ label, value, color }: { label: string; value: React.ReactNode; color?: string }) {
  return (
    <Card className="min-w-[165px] gap-0 p-4 transition-all hover:border-white/15">
      <div className="text-xs font-medium text-muted-foreground">{label}</div>
      <div className="mt-1.5 font-heading text-2xl font-extrabold tabular-nums" style={{ color }}>
        {value}
      </div>
    </Card>
  );
}

export function OrcamentosPanel({
  supabase,
  orgId,
  qc,
  onAtender,
}: {
  supabase: ReturnType<typeof createClient>;
  orgId: string;
  qc: ReturnType<typeof useQueryClient>;
  onAtender: (id: string) => void;
}) {
  const [msgs, setMsgs] = useState<string[] | null>(null);
  const [runningDry, setRunningDry] = useState(false);
  const [dryResult, setDryResult] = useState<DryRunResult | null>(null);

  const { data: budgets } = useQuery({
    queryKey: ["open-budgets", orgId],
    queryFn: async () => {
      const { data } = await supabase
        .from("patients")
        .select("id,name,phone,clinicorp_status,clinicorp_amount,clinicorp_date")
        .eq("org_id", orgId)
        .in("clinicorp_status", ["OPEN", "FOLLOWUP"])
        .order("clinicorp_amount", { ascending: false, nullsFirst: false })
        .limit(1000);
      return (data ?? []) as Budget[];
    },
  });

  const { data: cad } = useQuery({
    queryKey: ["cadence", orgId, "resgate_orcamento"],
    queryFn: async () => {
      const { data } = await supabase
        .from("crm_cadences")
        .select("id,key,name,active,steps")
        .eq("org_id", orgId)
        .eq("key", "resgate_orcamento")
        .maybeSingle();
      return (data ?? null) as Cadence | null;
    },
  });

  const { data: enrollments } = useQuery({
    queryKey: ["cad-enrollments", orgId, "resgate_orcamento"],
    queryFn: async () => {
      const { data } = await supabase
        .from("crm_cadence_enrollments")
        .select("id,patient_name,phone,current_step,next_send_at,status,target_ref")
        .eq("org_id", orgId)
        .eq("cadence_key", "resgate_orcamento")
        .order("created_at", { ascending: false })
        .limit(500);
      return (data ?? []) as Enrollment[];
    },
  });

  const rows = budgets ?? [];
  const total = rows.reduce((a, r) => a + (r.clinicorp_amount ?? 0), 0);
  const nFup = rows.filter((r) => r.clinicorp_status === "FOLLOWUP").length;
  const enr = enrollments ?? [];
  const activeInCadence = enr.filter((e) => e.status === "active").length;
  const enrByPatientOrPhone = new Map<string, Enrollment>();
  for (const e of enr) {
    if (e.target_ref) enrByPatientOrPhone.set(e.target_ref, e);
    const k = String(e.phone ?? "").replace(/\D/g, "").slice(-8);
    if (k && !enrByPatientOrPhone.has(k)) enrByPatientOrPhone.set(k, e);
  }

  const steps = (cad?.steps ?? []).slice().sort((a, b) => a.step - b.step);
  const editMsgs = msgs ?? steps.map((s) => s.message);
  const rotulo = [
    "1º toque (+48h)",
    "2º toque (+7 dias)",
    "3º toque (+15 dias)",
    "4º toque (+30 dias)",
  ];

  async function toggle(next: boolean) {
    if (!cad) return;
    if (
      next &&
      !confirm(
        "Ligar a régua de resgate de orçamentos? Pacientes com orçamento em aberto receberão mensagens automáticas em horário comercial."
      )
    ) {
      return;
    }
    const { error } = await supabase
      .from("crm_cadences")
      .update({ active: next })
      .eq("id", cad.id)
      .eq("org_id", orgId);
    if (error) toast.error("Erro ao alterar status da régua");
    else {
      toast.success(next ? "Régua de orçamentos ligada ✅" : "Régua de orçamentos desligada");
      qc.invalidateQueries({ queryKey: ["cadence", orgId, "resgate_orcamento"] });
    }
  }

  async function saveMsgs() {
    if (!cad) return;
    const newSteps = steps.map((s, i) => ({ ...s, message: editMsgs[i] ?? s.message }));
    const { error } = await supabase
      .from("crm_cadences")
      .update({ steps: newSteps })
      .eq("id", cad.id)
      .eq("org_id", orgId);
    if (error) toast.error("Erro ao salvar mensagens");
    else {
      toast.success("Mensagens da régua salvas ✅");
      setMsgs(null);
      qc.invalidateQueries({ queryKey: ["cadence", orgId, "resgate_orcamento"] });
    }
  }

  async function runDryRun() {
    setRunningDry(true);
    setDryResult(null);
    try {
      const { data, error } = await supabase.functions.invoke("cadence-runner", {
        body: { dry_run: true, org_id: orgId, cadence_key: "resgate_orcamento" },
      });
      if (error) {
        setDryResult({
          error: error.message || "Não foi possível executar o dry-run no momento.",
        });
        toast.warning("Dry-run não pôde ser executado diretamente pelo navegador");
        return;
      }
      setDryResult((data ?? {}) as DryRunResult);
      toast.success("Dry-run concluído");
    } catch (e) {
      setDryResult({ error: e instanceof Error ? e.message : "Erro ao chamar cadence-runner" });
    } finally {
      setRunningDry(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* KPIs */}
      <div className="flex flex-wrap gap-4">
        <Stat label="Pacientes com orçamento aberto" value={rows.length} />
        <Stat label="Valor total em jogo" value={formatCurrency(total)} color="#10b981" />
        <Stat label="Em follow-up" value={nFup} color="#f59e0b" />
        <Stat label="Na régua automática" value={activeInCadence} color="#3b82f6" />
      </div>

      {/* Régua resgate_orcamento */}
      <Card className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-heading text-base font-bold">
              Régua Automática — Resgate de Orçamentos
            </div>
            <div className="mt-1 max-w-2xl text-sm text-muted-foreground">
              4 toques (48h, 7d, 15d e 30d) com valor do plano e parcela em 12x. Variáveis:{" "}
              <code className="rounded bg-white/[0.06] px-1 text-xs">{"{nome}"}</code>,{" "}
              <code className="rounded bg-white/[0.06] px-1 text-xs">{"{valor}"}</code>,{" "}
              <code className="rounded bg-white/[0.06] px-1 text-xs">{"{parcela_12x}"}</code>.
            </div>
          </div>

          <div className="flex items-center gap-3">
            <Button
              size="sm"
              variant="outline"
              onClick={runDryRun}
              disabled={runningDry || !cad}
            >
              <Play className="h-3.5 w-3.5" />
              {runningDry ? "Simulando..." : "Rodar Dry-Run"}
            </Button>
            {cad && (
              <label className="flex items-center gap-2">
                <span
                  className="text-sm font-semibold"
                  style={{ color: cad.active ? "#10b981" : undefined }}
                >
                  {cad.active ? "Ligada" : "Desligada"}
                </span>
                <Switch checked={cad.active} onCheckedChange={toggle} />
              </label>
            )}
          </div>
        </div>

        {!cad ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              A régua <code className="rounded bg-black/30 px-1 text-xs">resgate_orcamento</code> ainda não foi semeada neste banco. Aplique a migration{" "}
              <code className="rounded bg-black/30 px-1 text-xs">20261127000000_waves_1_2_3_and_api.sql</code> para editar os 4 passos automáticos.
            </div>
          </div>
        ) : (
          <>
            {dryResult && (
              <div className="rounded-lg border border-white/10 bg-white/[0.03] p-3.5 text-xs">
                {dryResult.error ? (
                  <div className="text-amber-300">
                    Aviso do Dry-Run: {dryResult.error}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-4 font-medium text-foreground">
                      <span>Elegíveis para inscrição: {dryResult.enrolled ?? 0}</span>
                      <span>Pendentes na fila: {dryResult.due ?? 0}</span>
                      <span>Interrompidos: {dryResult.stopped ?? 0}</span>
                    </div>
                    {(dryResult.plan ?? []).slice(0, 5).map((item, idx) => (
                      <div key={idx} className="truncate text-muted-foreground">
                        • {item.name || item.phone} — {item.action}
                        {item.reason ? ` (${item.reason})` : ""}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {steps.map((s, i) => (
                <div key={s.step} className="space-y-1.5 rounded-lg border border-white/[0.07] bg-white/[0.02] p-3">
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span>{rotulo[i] ?? `Toque ${s.step}`}</span>
                    <span>{formatStepOffset(s.offset_hours, "")}</span>
                  </div>
                  <Textarea
                    value={editMsgs[i] ?? ""}
                    onChange={(e) => {
                      const next = [...editMsgs];
                      next[i] = e.target.value;
                      setMsgs(next);
                    }}
                    rows={3}
                  />
                </div>
              ))}
            </div>
            <div className="flex justify-end">
              <Button onClick={saveMsgs} disabled={!msgs}>
                Salvar mensagens
              </Button>
            </div>
          </>
        )}
      </Card>

      {/* Tabela nominal */}
      <div className="overflow-x-auto rounded-xl border border-white/[0.08] bg-card/95 shadow-[0_10px_28px_-10px_rgba(0,0,0,0.5)]">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/[0.08] bg-white/[0.02] text-left text-xs tracking-wider text-muted-foreground uppercase">
              <th className="px-4 py-3.5 font-semibold">Paciente</th>
              <th className="px-4 py-3.5 font-semibold">Status</th>
              <th className="px-4 py-3.5 font-semibold">Valor</th>
              <th className="px-4 py-3.5 font-semibold">Data</th>
              <th className="px-4 py-3.5 font-semibold">Régua</th>
              <th className="px-4 py-3.5 font-semibold text-right">Ação</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                  Nenhum orçamento em aberto 🎉
                </td>
              </tr>
            )}
            {rows.map((r) => {
              const st = r.clinicorp_status ? CC_SHORT[r.clinicorp_status] : null;
              const phoneKey = String(r.phone ?? "").replace(/\D/g, "").slice(-8);
              const enrRow = enrByPatientOrPhone.get(r.id) ?? (phoneKey ? enrByPatientOrPhone.get(phoneKey) : undefined);
              const sit = enrRow ? SIT[enrRow.status] ?? { txt: enrRow.status, color: "#94a3b8" } : null;
              return (
                <tr key={r.id} className="border-b border-white/[0.05] transition-colors last:border-0 hover:bg-white/[0.03]">
                  <td className="px-4 py-3 font-medium text-foreground">{r.name}</td>
                  <td className="px-4 py-3">
                    {st ? (
                      <span
                        className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold"
                        style={{
                          color: st.color,
                          borderColor: `${st.color}40`,
                          backgroundColor: `${st.color}15`,
                        }}
                      >
                        {st.txt}
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="px-4 py-3 font-bold tabular-nums text-emerald-400">
                    {formatCurrency(r.clinicorp_amount ?? 0)}
                  </td>
                  <td className="px-4 py-3 tabular-nums text-muted-foreground">
                    {formatDateBR(r.clinicorp_date)}
                  </td>
                  <td className="px-4 py-3 text-xs">
                    {sit ? (
                      <span className="font-semibold" style={{ color: sit.color }}>
                        {sit.txt} ({enrRow!.current_step}/4)
                      </span>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Button variant="success" size="xs" onClick={() => onAtender(r.id)}>
                      <MessageSquare className="h-3.5 w-3.5" /> Atender
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function CadenciasPanel({
  supabase,
  orgId,
  qc,
  atenderByPhone,
}: {
  supabase: ReturnType<typeof createClient>;
  orgId: string;
  qc: ReturnType<typeof useQueryClient>;
  atenderByPhone: (p: string | null) => void;
}) {
  const [selectedKey, setSelectedKey] = useState<"resgate_falta" | "review_gmn" | "recorrencia_clinica">("resgate_falta");
  const [msgsByKey, setMsgsByKey] = useState<Record<string, string[] | null>>({});
  const [runningDry, setRunningDry] = useState(false);
  const [dryResult, setDryResult] = useState<DryRunResult | null>(null);

  const { data: cadences } = useQuery({
    queryKey: ["cadences-all", orgId],
    queryFn: async () => {
      const { data } = await supabase
        .from("crm_cadences")
        .select("id,key,name,active,steps")
        .eq("org_id", orgId)
        .in("key", ["resgate_falta", "review_gmn", "recorrencia_clinica"]);
      return (data ?? []) as Cadence[];
    },
  });

  const { data: enrollments } = useQuery({
    queryKey: ["cad-enrollments", orgId, selectedKey],
    queryFn: async () => {
      const { data } = await supabase
        .from("crm_cadence_enrollments")
        .select("id,cadence_key,patient_name,phone,current_step,next_send_at,status")
        .eq("org_id", orgId)
        .eq("cadence_key", selectedKey)
        .order("created_at", { ascending: false })
        .limit(500);
      return (data ?? []) as Enrollment[];
    },
  });

  const { data: noShows } = useQuery({
    queryKey: ["no-shows", orgId],
    enabled: selectedKey === "resgate_falta",
    queryFn: async () => {
      const { data } = await supabase
        .from("crm_attendances")
        .select("patient_name,phone,appt_date,category")
        .eq("org_id", orgId)
        .eq("status", "faltou")
        .eq("in_funnel", true)
        .order("appt_date", { ascending: false })
        .limit(1000);
      const seen = new Set<string>();
      const out: NoShow[] = [];
      for (const r of (data ?? []) as NoShow[]) {
        const k = String(r.phone ?? "").replace(/\D/g, "").slice(-8);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        out.push(r);
      }
      return out;
    },
  });

  const cadMap = new Map((cadences ?? []).map((c) => [c.key, c]));
  const cad = cadMap.get(selectedKey) ?? null;
  const meta = CADENCE_META[selectedKey];
  const steps = (cad?.steps ?? []).slice().sort((a, b) => a.step - b.step);
  const msgs = msgsByKey[selectedKey] ?? null;
  const editMsgs = msgs ?? steps.map((s) => s.message);
  const enr = enrollments ?? [];
  const byStatus = enr.reduce<Record<string, number>>((m, e) => {
    m[e.status] = (m[e.status] ?? 0) + 1;
    return m;
  }, {});
  const enrByPhone = new Map(
    enr.map((e) => [String(e.phone).replace(/\D/g, "").slice(-8), e.status])
  );

  async function toggle(next: boolean) {
    if (!cad) return;
    if (
      next &&
      !confirm(
        `Ligar a cadência "${meta.title}"? O envio automático ocorrerá em horário comercial (9h–18h, seg–sáb).`
      )
    ) {
      return;
    }
    const { error } = await supabase
      .from("crm_cadences")
      .update({ active: next })
      .eq("id", cad.id)
      .eq("org_id", orgId);
    if (error) toast.error("Erro ao alterar");
    else {
      toast.success(next ? "Cadência ligada ✅" : "Cadência desligada");
      qc.invalidateQueries({ queryKey: ["cadences-all", orgId] });
    }
  }

  async function saveMsgs() {
    if (!cad) return;
    const newSteps = steps.map((s, i) => ({ ...s, message: editMsgs[i] ?? s.message }));
    const { error } = await supabase
      .from("crm_cadences")
      .update({ steps: newSteps })
      .eq("id", cad.id)
      .eq("org_id", orgId);
    if (error) toast.error("Erro ao salvar mensagens");
    else {
      toast.success("Mensagens salvas ✅");
      setMsgsByKey((prev) => ({ ...prev, [selectedKey]: null }));
      qc.invalidateQueries({ queryKey: ["cadences-all", orgId] });
    }
  }

  async function runDryRun() {
    setRunningDry(true);
    setDryResult(null);
    try {
      const { data, error } = await supabase.functions.invoke("cadence-runner", {
        body: { dry_run: true, org_id: orgId, cadence_key: selectedKey },
      });
      if (error) {
        setDryResult({ error: error.message || "Falha ao executar dry-run." });
        toast.warning("Dry-run não pôde ser executado diretamente pelo navegador");
        return;
      }
      setDryResult((data ?? {}) as DryRunResult);
      toast.success("Dry-run concluído");
    } catch (e) {
      setDryResult({ error: e instanceof Error ? e.message : "Erro ao chamar cadence-runner" });
    } finally {
      setRunningDry(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Seletor das 3 cadências */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {(["resgate_falta", "review_gmn", "recorrencia_clinica"] as const).map((key) => {
          const item = CADENCE_META[key];
          const Icon = item.icon;
          const row = cadMap.get(key);
          const isSelected = selectedKey === key;
          return (
            <button
              key={key}
              type="button"
              onClick={() => {
                setSelectedKey(key);
                setDryResult(null);
              }}
              className={`flex flex-col gap-2 rounded-xl border p-4 text-left transition-all ${
                isSelected
                  ? "border-primary/60 bg-primary/10 shadow-xs"
                  : "border-white/[0.08] bg-card/80 hover:border-white/20"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-heading text-sm font-bold text-foreground">
                  <Icon className="h-4 w-4 text-primary" />
                  {item.title}
                </div>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                    !row
                      ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                      : row.active
                        ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-400"
                        : "border-white/10 bg-white/[0.04] text-muted-foreground"
                  }`}
                >
                  {!row ? "Pendente DB" : row.active ? "Ligada" : "Desligada"}
                </span>
              </div>
              <div className="line-clamp-2 text-xs text-muted-foreground">{item.subtitle}</div>
            </button>
          );
        })}
      </div>

      {/* Painel de estatísticas + toggle da cadência selecionada */}
      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-heading text-base font-bold">{meta.title}</div>
            <div className="mt-1 max-w-2xl text-sm text-muted-foreground">{meta.subtitle}</div>
            <div className="mt-1 text-xs text-muted-foreground">{meta.varsHint}</div>
          </div>
          <div className="flex items-center gap-3">
            <Button size="sm" variant="outline" onClick={runDryRun} disabled={runningDry || !cad}>
              <Play className="h-3.5 w-3.5" /> {runningDry ? "Simulando..." : "Rodar Dry-Run"}
            </Button>
            {cad && (
              <label className="flex items-center gap-2">
                <span
                  className="text-sm font-semibold"
                  style={{ color: cad.active ? "#10b981" : undefined }}
                >
                  {cad.active ? "Ligada" : "Desligada"}
                </span>
                <Switch checked={cad.active} onCheckedChange={toggle} />
              </label>
            )}
          </div>
        </div>

        {!cad && (
          <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 text-sm text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              A cadência <code className="rounded bg-black/30 px-1 text-xs">{selectedKey}</code> ainda não foi semeada neste banco. Aplique a migration{" "}
              <code className="rounded bg-black/30 px-1 text-xs">20261127000000_waves_1_2_3_and_api.sql</code> para ativá-la.
            </div>
          </div>
        )}

        {dryResult && (
          <div className="mt-4 rounded-lg border border-white/10 bg-white/[0.03] p-3.5 text-xs">
            {dryResult.error ? (
              <div className="text-amber-300">Aviso do Dry-Run: {dryResult.error}</div>
            ) : (
              <div className="space-y-1">
                <div className="flex flex-wrap gap-4 font-medium text-foreground">
                  <span>Elegíveis: {dryResult.enrolled ?? 0}</span>
                  <span>Pendentes: {dryResult.due ?? 0}</span>
                  <span>Interrompidos: {dryResult.stopped ?? 0}</span>
                </div>
                {(dryResult.plan ?? []).slice(0, 5).map((item, idx) => (
                  <div key={idx} className="truncate text-muted-foreground">
                    • {item.name || item.phone} — {item.action}
                    {item.reason ? ` (${item.reason})` : ""}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="mt-4 flex flex-wrap gap-3">
          <Stat label="Na cadência" value={byStatus.active ?? 0} color="#3b82f6" />
          <Stat label="Responderam" value={byStatus.responded ?? 0} color="#10b981" />
          <Stat label="Reagendaram" value={byStatus.rescheduled ?? 0} color="#10b981" />
          <Stat label="Concluídas" value={byStatus.completed ?? 0} />
          <Stat
            label="Paradas / Humano"
            value={(byStatus.paused_human ?? 0) + (byStatus.stopped ?? 0)}
            color="#94a3b8"
          />
        </div>
      </Card>

      {/* Faltantes do funil (apenas quando resgate_falta selecionada) */}
      {selectedKey === "resgate_falta" && (
        <div>
          <div className="mb-2 font-heading text-[15px] font-bold">
            Faltantes do funil (Layla) — para resgatar{" "}
            <span className="text-sm font-normal text-muted-foreground">
              ({(noShows ?? []).length} pacientes)
            </span>
          </div>
          <div className="overflow-x-auto rounded-xl border border-border bg-card">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="px-4 py-3 font-semibold">Paciente</th>
                  <th className="px-4 py-3 font-semibold">Faltou em</th>
                  <th className="px-4 py-3 font-semibold">Procedimento</th>
                  <th className="px-4 py-3 font-semibold">Situação</th>
                  <th className="px-4 py-3 font-semibold text-right">Ação</th>
                </tr>
              </thead>
              <tbody>
                {(noShows ?? []).length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                      Nenhum faltante do funil 🎉
                    </td>
                  </tr>
                )}
                {(noShows ?? []).map((r, i) => {
                  const k = String(r.phone ?? "").replace(/\D/g, "").slice(-8);
                  const st = enrByPhone.get(k);
                  const sit = st ? SIT[st] : { txt: "Não contatado", color: "#94a3b8" };
                  return (
                    <tr key={i} className="border-b border-white/[.04] last:border-0 hover:bg-white/[.02]">
                      <td className="px-4 py-3 font-medium">{r.patient_name}</td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDateBR(r.appt_date)}</td>
                      <td className="px-4 py-3 text-muted-foreground">{r.category || "—"}</td>
                      <td className="px-4 py-3">
                        <span style={{ color: sit.color }} className="font-semibold">
                          {sit.txt}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Button size="sm" onClick={() => atenderByPhone(r.phone)}>
                          <MessageSquare className="h-3.5 w-3.5" /> Atender
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Mensagens */}
      {cad && steps.length > 0 && (
        <div>
          <div className="mb-2 font-heading text-[15px] font-bold">
            Mensagens dos {steps.length} toques
          </div>
          <div className="space-y-3">
            {steps.map((s, i) => (
              <Card key={s.step} className="gap-2 p-4">
                <div className="text-xs text-muted-foreground">
                  {meta.stepLabels[i] ?? `Toque ${s.step} (${formatStepOffset(s.offset_hours)})`}
                </div>
                <Textarea
                  value={editMsgs[i] ?? ""}
                  onChange={(e) => {
                    const next = [...editMsgs];
                    next[i] = e.target.value;
                    setMsgsByKey((prev) => ({ ...prev, [selectedKey]: next }));
                  }}
                  rows={3}
                />
              </Card>
            ))}
          </div>
          <div className="mt-3 flex justify-end">
            <Button onClick={saveMsgs} disabled={!msgs}>
              Salvar mensagens
            </Button>
          </div>
        </div>
      )}

      {/* Inscritos */}
      <div>
        <div className="mb-2 font-heading text-[15px] font-bold">Pacientes na cadência</div>
        <div className="overflow-x-auto rounded-xl border border-border bg-card">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-left text-muted-foreground">
                <th className="px-4 py-3 font-semibold">Paciente</th>
                <th className="px-4 py-3 font-semibold">Toque</th>
                <th className="px-4 py-3 font-semibold">Próximo envio</th>
                <th className="px-4 py-3 font-semibold">Situação</th>
              </tr>
            </thead>
            <tbody>
              {enr.length === 0 && (
                <tr>
                  <td colSpan={4} className="px-4 py-6 text-center text-muted-foreground">
                    Ninguém inscrito nessa cadência ainda.
                  </td>
                </tr>
              )}
              {enr.map((e) => {
                const sit = SIT[e.status] ?? { txt: e.status, color: "#94a3b8" };
                const totalSteps = Math.max(steps.length, 1);
                return (
                  <tr key={e.id} className="border-b border-white/[.04] last:border-0">
                    <td className="px-4 py-3 font-medium">
                      {e.patient_name || formatPhoneDisplay(e.phone)}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {e.current_step}/{totalSteps}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
                      {e.status === "active" && e.next_send_at
                        ? new Date(e.next_send_at).toLocaleString("pt-BR", {
                            day: "2-digit",
                            month: "2-digit",
                            hour: "2-digit",
                            minute: "2-digit",
                          })
                        : "—"}
                    </td>
                    <td className="px-4 py-3">
                      <span style={{ color: sit.color }} className="font-semibold">
                        {sit.txt}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
