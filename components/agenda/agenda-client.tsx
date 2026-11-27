"use client";

import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { formatPhoneDisplay, MES_FULL } from "@/lib/format";
import { isMissingDbResourceError } from "@/lib/ui-helpers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { ChevronLeft, ChevronRight, Check, Clock, X, Trash2, Plus } from "lucide-react";
import { toast } from "sonner";

type Appt = {
  clinicorp_id: string; date: string; from: string; to: string;
  patient: string; phone: string; category: string; color: string;
  status: string; attendance_id: string | null; confirmed?: boolean;
};

type StatusFilter = "all" | "agendado" | "compareceu" | "faltou";

const ST: Record<string, { txt: string; color: string }> = {
  compareceu: { txt: "Compareceu", color: "#10b981" },
  faltou: { txt: "Faltou", color: "#ef4444" },
  agendado: { txt: "Agendado", color: "#9ca3af" },
};

const FILTER_OPTIONS: { key: StatusFilter; label: string }[] = [
  { key: "all", label: "Todos" },
  { key: "agendado", label: "Agendados" },
  { key: "compareceu", label: "Compareceram" },
  { key: "faltou", label: "Faltaram" },
];

export function AgendaClient() {
  const org = useOrg();
  const qc = useQueryClient();
  const supabase = useMemo(() => createClient(), []);
  const [ref, setRef] = useState(() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() + 1 }; });
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [waitlistOpen, setWaitlistOpen] = useState(false);

  const from = `${ref.y}-${String(ref.m).padStart(2, "0")}-01`;
  const to = `${ref.y}-${String(ref.m).padStart(2, "0")}-${new Date(ref.y, ref.m, 0).getDate()}`;

  const orgStandalone =
    org.settings?.standalone_agenda === true || org.settings?.agenda_mode === "standalone";

  const { data, isLoading } = useQuery({
    queryKey: ["agenda", org.id, from, to],
    queryFn: async () => {
      const { data, error } = await supabase.functions.invoke("clinicorp-agenda", { body: { from, to, org_id: org.id } });
      if (error) {
        return { appointments: [] as Appt[], standalone: orgStandalone };
      }
      return {
        appointments: (data?.appointments ?? []) as Appt[],
        standalone: Boolean(data?.standalone) || orgStandalone,
      };
    },
  });
  const appts = useMemo(() => data?.appointments ?? [], [data]);
  const isStandalone = Boolean(data?.standalone ?? orgStandalone);

  const filteredAppts = useMemo(
    () => (statusFilter === "all" ? appts : appts.filter((a) => a.status === statusFilter)),
    [appts, statusFilter],
  );

  const byDate = useMemo(() => {
    const map = new Map<string, Appt[]>();
    for (const a of filteredAppts) { if (!map.has(a.date)) map.set(a.date, []); map.get(a.date)!.push(a); }
    return Array.from(map.entries()).sort((x, y) => x[0].localeCompare(y[0]));
  }, [filteredAppts]);

  async function mark(a: Appt, status: string) {
    if (!a.attendance_id) return;
    const { error } = await supabase.functions.invoke("clinicorp-agenda", {
      body: { action: "mark", attendance_id: a.attendance_id, status, org_id: org.id },
    });
    if (error) toast.error("Erro ao marcar");
    else { toast.success(ST[status]?.txt ?? "Atualizado"); qc.invalidateQueries({ queryKey: ["agenda"] }); }
  }

  function move(delta: number) {
    setRef((r) => { let m = r.m + delta, y = r.y; if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; } return { y, m }; });
  }

  async function cancelAppt(a: Appt) {
    if (!confirm(`Cancelar a consulta de ${a.patient} (${a.date.split("-").reverse().join("/")} ${a.from})?`)) return;
    const { data, error } = await supabase.functions.invoke("clinicorp-agenda", {
      body: { action: "cancel", appointment_id: a.clinicorp_id, org_id: org.id },
    });
    if (error || data?.error) toast.error("Erro ao cancelar", { description: data?.error ?? error?.message });
    else { toast.success("Consulta cancelada"); qc.invalidateQueries({ queryKey: ["agenda"] }); }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-white/[0.08] bg-card/80 p-3.5">
        <div className="flex items-center gap-2">
          <Button variant="outline" size="icon-sm" onClick={() => move(-1)} title="Mês anterior">
            <ChevronLeft className="h-4 w-4" />
          </Button>
          <div className="min-w-[160px] text-center font-heading text-base font-bold">
            {MES_FULL[ref.m - 1]} / {ref.y}
          </div>
          <Button variant="outline" size="icon-sm" onClick={() => move(1)} title="Próximo mês">
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>

        <div role="group" aria-label="Filtrar por status" className="flex flex-wrap items-center gap-1.5">
          {FILTER_OPTIONS.map((opt) => {
            const count = opt.key === "all" ? appts.length : appts.filter((a) => a.status === opt.key).length;
            const active = statusFilter === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                aria-pressed={active}
                onClick={() => setStatusFilter(opt.key)}
                className={`rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  active
                    ? "border-primary/50 bg-primary/15 text-foreground"
                    : "border-white/10 bg-white/[0.03] text-muted-foreground hover:bg-white/[0.07] hover:text-foreground"
                }`}
              >
                {opt.label} ({count})
              </button>
            );
          })}
        </div>

        <div className="flex-1" />

        {isStandalone && (
          <Badge variant="secondary" className="border-amber-400/30 bg-amber-400/10 text-amber-300">
            Modo Standalone (Agenda própria)
          </Badge>
        )}

        <Button variant="outline" onClick={() => setWaitlistOpen(true)}>
          <Clock className="h-4 w-4 text-amber-400" /> + Lista de Espera (ASAP)
        </Button>

        <NewAppointmentDialog orgId={org.id} standalone={isStandalone} onCreated={() => qc.invalidateQueries({ queryKey: ["agenda"] })} />
      </div>

      {isLoading ? (
        <div className="py-10 text-center text-muted-foreground">
          {isStandalone ? "Carregando agenda..." : "Carregando agenda do Clinicorp..."}
        </div>
      ) : byDate.length === 0 ? (
        <div className="py-10 text-center text-muted-foreground">
          {appts.length === 0 ? "Nenhuma consulta nesse mês." : "Nenhuma consulta com o status selecionado."}
        </div>
      ) : (
        <div className="space-y-6">
          {byDate.map(([date, list]) => (
            <div key={date}>
              <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
                <span className="h-1.5 w-1.5 rounded-full bg-primary" />
                <span>{date.split("-").reverse().join("/")}</span>
                <span className="rounded bg-white/[0.05] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground/80">
                  {list.length} {list.length === 1 ? "horário" : "horários"}
                </span>
              </div>
              <div className="space-y-2.5">
                {list.sort((a, b) => a.from.localeCompare(b.from)).map((a) => {
                  const st = ST[a.status] ?? ST.agendado;
                  const isCompareceu = a.status === "compareceu";
                  const isFaltou = a.status === "faltou";
                  return (
                    <Card
                      key={a.clinicorp_id}
                      className="flex flex-wrap items-center gap-4 p-4 transition-all hover:border-white/15 sm:flex-nowrap"
                    >
                      <div className="flex w-16 shrink-0 flex-col items-center justify-center rounded-lg border border-white/[0.07] bg-white/[0.03] py-1.5 text-center">
                        <div className="font-heading text-sm font-bold tabular-nums text-foreground">{a.from}</div>
                        {a.to && <div className="text-[10px] tabular-nums text-muted-foreground">{a.to}</div>}
                      </div>
                      <div className="h-9 w-1 shrink-0 rounded-full" style={{ background: a.color || "#6366f1" }} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold text-foreground">{a.patient}</div>
                        <div className="mt-0.5 truncate text-xs text-muted-foreground">
                          {a.category || "Consulta"} · {formatPhoneDisplay(a.phone)}
                        </div>
                      </div>
                      <span
                        className="shrink-0 rounded-full border px-2.5 py-0.5 text-xs font-semibold"
                        style={{
                          color: st.color,
                          borderColor: `${st.color}40`,
                          backgroundColor: `${st.color}15`,
                        }}
                      >
                        {st.txt}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant={isCompareceu ? "success" : "outline"}
                          size="xs"
                          title="Marcar presença"
                          onClick={() => mark(a, "compareceu")}
                        >
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                          <span className="hidden md:inline">Compareceu</span>
                        </Button>
                        <Button
                          variant={isFaltou ? "destructive" : "outline"}
                          size="xs"
                          title="Marcar falta"
                          onClick={() => mark(a, "faltou")}
                        >
                          <X className="h-3.5 w-3.5 text-red-400" />
                          <span className="hidden md:inline">Faltou</span>
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          title="Cancelar consulta"
                          className="hover:border-red-500/30 hover:bg-red-500/15 hover:text-red-400"
                          onClick={() => cancelAppt(a)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </Card>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <WaitlistQuickDialog orgId={org.id} open={waitlistOpen} onOpenChange={setWaitlistOpen} />
    </div>
  );
}

function WaitlistQuickDialog({
  orgId,
  open,
  onOpenChange,
}: {
  orgId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    patient_name: "",
    phone: "",
    procedure_interest: "",
    preferred_shift: "any",
    priority: "2",
  });

  async function submit() {
    const cleanPhone = form.phone.replace(/\D/g, "");
    if (!form.patient_name.trim() || !cleanPhone) {
      toast.error("Informe nome e WhatsApp do paciente");
      return;
    }
    setBusy(true);
    try {
      const { error } = await supabase.from("crm_waitlist").insert({
        org_id: orgId,
        patient_name: form.patient_name.trim(),
        phone: cleanPhone,
        procedure_interest: form.procedure_interest.trim() || null,
        preferred_shift: form.preferred_shift,
        priority: Number(form.priority) || 1,
        status: "waiting",
      });
      if (error) {
        if (isMissingDbResourceError(error)) {
          toast.error("Tabela crm_waitlist ainda não aplicada no banco.");
          return;
        }
        throw error;
      }
      toast.success("Paciente adicionado à Lista de Espera (ASAP)!");
      qc.invalidateQueries({ queryKey: ["waitlist"] });
      setForm({ patient_name: "", phone: "", procedure_interest: "", preferred_shift: "any", priority: "2" });
      onOpenChange(false);
    } catch (e) {
      toast.error("Erro ao inscrever na lista de espera", { description: String((e as Error).message) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0">
        <DialogHeader className="border-b border-border px-6 py-4">
          <DialogTitle className="font-heading">Lista de Espera (ASAP)</DialogTitle>
          <DialogDescription>
            Inscreva o paciente para ser acionado em 1 toque quando abrir uma vaga.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6 py-5">
          <div className="space-y-1.5">
            <Label>Nome do paciente</Label>
            <Input
              value={form.patient_name}
              onChange={(e) => setForm((f) => ({ ...f, patient_name: e.target.value }))}
              placeholder="Ex: Ana Paula"
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>WhatsApp</Label>
              <Input
                value={form.phone}
                onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                placeholder="82999999999"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Procedimento</Label>
              <Input
                value={form.procedure_interest}
                onChange={(e) => setForm((f) => ({ ...f, procedure_interest: e.target.value }))}
                placeholder="Ex: Avaliação / Limpeza"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label>Turno preferido</Label>
              <Select value={form.preferred_shift} onValueChange={(v) => setForm((f) => ({ ...f, preferred_shift: v ?? "any" }))}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="any">Qualquer turno</SelectItem>
                  <SelectItem value="morning">Manhã</SelectItem>
                  <SelectItem value="afternoon">Tarde</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Prioridade</Label>
              <Select value={form.priority} onValueChange={(v) => setForm((f) => ({ ...f, priority: v ?? "1" }))}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">Normal</SelectItem>
                  <SelectItem value="2">Alta</SelectItem>
                  <SelectItem value="3">Urgente (ASAP)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <DialogFooter className="border-t border-border px-6 py-4">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="button" onClick={() => void submit()} disabled={busy}>
            {busy ? "Salvando..." : "Adicionar à fila"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function NewAppointmentDialog({
  orgId,
  standalone,
  onCreated,
}: {
  orgId: string;
  standalone: boolean;
  onCreated: () => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: "", phone: "", date: "", time: "", duration: "30" });
  const [times, setTimes] = useState<string[] | null>(null);

  async function loadTimes(date: string) {
    setForm((f) => ({ ...f, date }));
    setTimes(null);
    if (!date) return;
    const { data } = await supabase.functions.invoke("clinicorp-agenda", {
      body: { action: "available_times", date, org_id: orgId },
    });
    setTimes((data?.times ?? []) as string[]);
  }

  async function create() {
    if (!form.name.trim() || !form.date || !form.time) {
      toast.error("Preencha nome, data e horário");
      return;
    }
    setBusy(true);
    const { data, error } = await supabase.functions.invoke("clinicorp-agenda", {
      body: {
        action: "create",
        name: form.name.trim(),
        phone: form.phone,
        date: form.date,
        time: form.time,
        duration: Number(form.duration) || 30,
        org_id: orgId,
      },
    });
    setBusy(false);
    if (error || data?.error) {
      toast.error("Não foi possível agendar", { description: data?.detail ?? data?.error ?? error?.message });
      return;
    }
    toast.success(standalone ? "Consulta criada na agenda!" : "Consulta criada no Clinicorp 🎉");
    setOpen(false);
    setForm({ name: "", phone: "", date: "", time: "", duration: "30" });
    setTimes(null);
    onCreated();
  }

  return (
    <>
      <Button onClick={() => setOpen(true)}><Plus className="h-4 w-4" /> Agendar consulta</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="gap-0 p-0">
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle className="font-heading">
              {standalone ? "Agendar consulta (Modo Standalone)" : "Agendar consulta (Clinicorp)"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-4 px-6 py-5">
            <div className="space-y-1.5">
              <Label>Nome do paciente</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ex: Maria Oliveira" />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>WhatsApp</Label>
                <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="82999999999" />
              </div>
              <div className="space-y-1.5">
                <Label>Duração (min)</Label>
                <Input type="number" value={form.duration} onChange={(e) => setForm({ ...form, duration: e.target.value })} />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>Data</Label>
                <Input type="date" value={form.date} onChange={(e) => loadTimes(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label>Horário</Label>
                <Input type="time" value={form.time} onChange={(e) => setForm({ ...form, time: e.target.value })} />
              </div>
            </div>
            {times !== null && (
              <div>
                <div className="mb-1.5 text-xs text-muted-foreground">
                  {times.length > 0 ? "Horários livres:" : "Nenhum horário configurado pra essa data — informe o horário manualmente."}
                </div>
                <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                  {times.map((t) => (
                    <button
                      key={t}
                      onClick={() => setForm((f) => ({ ...f, time: t }))}
                      className={`rounded-md border px-2 py-1 text-xs ${form.time === t ? "border-primary bg-primary/15 text-primary" : "border-border text-muted-foreground hover:border-primary/40"}`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="border-t border-border px-6 py-4">
            <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button onClick={create} disabled={busy}>{busy ? "Agendando..." : "Agendar"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
