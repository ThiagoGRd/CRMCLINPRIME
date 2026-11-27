"use client";

import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { formatPhoneDisplay, waLink } from "@/lib/format";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AlertTriangle, CalendarCheck2, Clock, Plus, Send, Trash2, XCircle } from "lucide-react";
import { toast } from "sonner";

type WaitlistStatus = "waiting" | "offered" | "booked" | "cancelled";
type PreferredShift = "any" | "morning" | "afternoon";

type WaitlistRow = {
  id: string;
  org_id: string;
  patient_id: string | null;
  patient_name: string;
  phone: string;
  procedure_interest: string | null;
  preferred_shift: PreferredShift;
  priority: number;
  status: WaitlistStatus;
  offered_slot: { label?: string } | null;
  offered_at: string | null;
  created_at: string;
};

const SHIFT_LABEL: Record<PreferredShift, string> = {
  any: "Qualquer turno",
  morning: "Manhã",
  afternoon: "Tarde",
};

const PRIORITY_LABEL: Record<number, { label: string; color: string }> = {
  3: { label: "Urgente", color: "#ef4444" },
  2: { label: "Alta", color: "#f59e0b" },
  1: { label: "Normal", color: "#94a3b8" },
};

const STATUS_META: Record<WaitlistStatus, { label: string; color: string }> = {
  waiting: { label: "Aguardando", color: "#3b82f6" },
  offered: { label: "Vaga ofertada", color: "#f59e0b" },
  booked: { label: "Agendado", color: "#10b981" },
  cancelled: { label: "Cancelado", color: "#94a3b8" },
};

type NewEntryForm = {
  patient_name: string;
  phone: string;
  procedure_interest: string;
  preferred_shift: PreferredShift;
  priority: string;
};

const EMPTY_FORM: NewEntryForm = {
  patient_name: "",
  phone: "",
  procedure_interest: "",
  preferred_shift: "any",
  priority: "1",
};

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const msg = `${error.code ?? ""} ${error.message ?? ""}`.toLowerCase();
  return msg.includes("42p01") || msg.includes("pgrst205") || msg.includes("crm_waitlist");
}

export function WaitlistClient() {
  const org = useOrg();
  const qc = useQueryClient();
  const supabase = useMemo(() => createClient(), []);
  const [statusFilter, setStatusFilter] = useState<WaitlistStatus | "all">("all");
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<NewEntryForm>({ ...EMPTY_FORM });
  const [saving, setSaving] = useState(false);

  const [offerRow, setOfferRow] = useState<WaitlistRow | null>(null);
  const [offerSlotText, setOfferSlotText] = useState("");
  const [offerMessage, setOfferMessage] = useState("");
  const [sendingOffer, setSendingOffer] = useState(false);

  const { data, isLoading } = useQuery({
    queryKey: ["waitlist", org.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("crm_waitlist")
        .select("*")
        .eq("org_id", org.id)
        .order("priority", { ascending: false })
        .order("created_at", { ascending: true })
        .limit(500);
      if (error) {
        if (isMissingTableError(error)) {
          return { unavailable: true, rows: [] as WaitlistRow[] };
        }
        throw error;
      }
      return { unavailable: false, rows: (data ?? []) as WaitlistRow[] };
    },
  });

  const unavailable = data?.unavailable ?? false;
  const rows = data?.rows ?? [];
  const filtered = statusFilter === "all" ? rows : rows.filter((r) => r.status === statusFilter);
  const counts = rows.reduce<Record<string, number>>((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {});

  const refresh = () => qc.invalidateQueries({ queryKey: ["waitlist", org.id] });

  async function addEntry() {
    const name = form.patient_name.trim();
    const digits = form.phone.replace(/\D/g, "");
    if (!name || digits.length < 10) {
      toast.error("Informe o nome e um telefone válido com DDD");
      return;
    }
    setSaving(true);
    try {
      const { data: matched } = await supabase
        .from("patients")
        .select("id")
        .eq("org_id", org.id)
        .ilike("phone", `%${digits.slice(-8)}`)
        .limit(1)
        .maybeSingle();

      const { error } = await supabase.from("crm_waitlist").insert({
        org_id: org.id,
        patient_id: matched?.id ?? null,
        patient_name: name,
        phone: digits,
        procedure_interest: form.procedure_interest.trim() || null,
        preferred_shift: form.preferred_shift,
        priority: Number(form.priority) || 1,
        status: "waiting",
      });
      if (error) {
        toast.error("Erro ao cadastrar na lista de espera");
        return;
      }
      toast.success("Paciente adicionado à Lista de Espera ASAP");
      setForm({ ...EMPTY_FORM });
      setFormOpen(false);
      refresh();
    } finally {
      setSaving(false);
    }
  }

  async function updateStatus(row: WaitlistRow, nextStatus: WaitlistStatus) {
    const { error } = await supabase
      .from("crm_waitlist")
      .update({ status: nextStatus })
      .eq("id", row.id)
      .eq("org_id", org.id);
    if (error) toast.error("Erro ao atualizar status");
    else {
      toast.success(`Status atualizado para ${STATUS_META[nextStatus].label}`);
      refresh();
    }
  }

  async function removeEntry(row: WaitlistRow) {
    if (!confirm(`Remover ${row.patient_name} da lista de espera?`)) return;
    const { error } = await supabase
      .from("crm_waitlist")
      .delete()
      .eq("id", row.id)
      .eq("org_id", org.id);
    if (error) toast.error("Erro ao remover registro");
    else {
      toast.success("Removido da fila");
      refresh();
    }
  }

  function openOfferDialog(row: WaitlistRow) {
    const first = row.patient_name.trim().split(/\s+/)[0] || "Olá";
    const proc = row.procedure_interest ? ` para ${row.procedure_interest}` : "";
    const defaultSlot = "Hoje às 16:00";
    setOfferRow(row);
    setOfferSlotText(defaultSlot);
    setOfferMessage(
      `Oi ${first}! Abriu uma vaga na nossa agenda (${defaultSlot})${proc}. Como você estava na lista de prioridade, quer que eu reserve esse horário para você? Responda SIM para confirmar!`
    );
  }

  async function sendOffer() {
    if (!offerRow) return;
    const text = offerMessage.trim();
    if (!text) {
      toast.error("Informe a mensagem da oferta");
      return;
    }
    setSendingOffer(true);
    try {
      let patientId = offerRow.patient_id;
      const digits = offerRow.phone.replace(/\D/g, "");
      if (!patientId && digits) {
        const { data: existing } = await supabase
          .from("patients")
          .select("id")
          .eq("org_id", org.id)
          .ilike("phone", `%${digits.slice(-8)}`)
          .limit(1)
          .maybeSingle();
        patientId = existing?.id ?? null;
      }

      if (!patientId) {
        const { data: created } = await supabase
          .from("patients")
          .insert({
            org_id: org.id,
            name: offerRow.patient_name,
            phone: digits,
            treatment_interest: offerRow.procedure_interest,
            source: "waitlist",
          })
          .select("id")
          .single();
        patientId = created?.id ?? null;
      }

      let sentViaApi = false;
      if (patientId) {
        const { error: fnErr } = await supabase.functions.invoke("whatsapp-send", {
          body: { patient_id: patientId, text },
        });
        sentViaApi = !fnErr;
      }

      await supabase
        .from("crm_waitlist")
        .update({
          status: "offered",
          patient_id: patientId,
          offered_slot: { label: offerSlotText.trim() || "Vaga liberada" },
          offered_at: new Date().toISOString(),
        })
        .eq("id", offerRow.id)
        .eq("org_id", org.id);

      if (sentViaApi) {
        toast.success("Vaga ofertada via WhatsApp!");
      } else {
        const url = waLink(offerRow.phone);
        toast.warning("Vaga marcada como ofertada. Envio automático indisponível; finalize pelo WhatsApp Web se necessário.");
        if (url && typeof window !== "undefined") {
          window.open(`${url}?text=${encodeURIComponent(text)}`, "_blank", "noopener,noreferrer");
        }
      }
      setOfferRow(null);
      refresh();
    } finally {
      setSendingOffer(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-heading text-base font-bold">Waitlist ASAP — Encaixe em 1 Toque</div>
          <div className="text-sm text-muted-foreground">
            Quando um horário vaga na agenda, oferte rapidamente aos pacientes em espera via WhatsApp.
          </div>
        </div>
        <Button onClick={() => setFormOpen(true)} disabled={unavailable}>
          <Plus className="h-4 w-4" /> Adicionar à fila
        </Button>
      </div>

      {unavailable && (
        <Card className="flex flex-row items-start gap-3 border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            A tabela <code className="rounded bg-black/30 px-1 py-0.5 text-xs">crm_waitlist</code> ainda não foi criada no banco remoto. Aplique a migration{" "}
            <code className="rounded bg-black/30 px-1 py-0.5 text-xs">20261127000000_waves_1_2_3_and_api.sql</code> para ativar a Lista de Espera ASAP.
          </div>
        </Card>
      )}

      {/* Filtros / resumo */}
      <div className="flex flex-wrap gap-2">
        {(
          [
            { key: "all", label: `Todos (${rows.length})` },
            { key: "waiting", label: `Aguardando (${counts.waiting ?? 0})` },
            { key: "offered", label: `Vaga ofertada (${counts.offered ?? 0})` },
            { key: "booked", label: `Agendados (${counts.booked ?? 0})` },
            { key: "cancelled", label: `Cancelados (${counts.cancelled ?? 0})` },
          ] as const
        ).map((item) => (
          <Button
            key={item.key}
            size="sm"
            variant={statusFilter === item.key ? "default" : "outline"}
            onClick={() => setStatusFilter(item.key)}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {/* Lista */}
      <div className="overflow-x-auto rounded-xl border border-white/[0.08] bg-card/95 shadow-[0_10px_28px_-10px_rgba(0,0,0,0.5)]">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/[0.08] bg-white/[0.02] text-left text-xs tracking-wider text-muted-foreground uppercase">
              <th className="px-4 py-3.5 font-semibold">Paciente</th>
              <th className="px-4 py-3.5 font-semibold">Procedimento</th>
              <th className="px-4 py-3.5 font-semibold">Turno</th>
              <th className="px-4 py-3.5 font-semibold">Prioridade</th>
              <th className="px-4 py-3.5 font-semibold">Status</th>
              <th className="px-4 py-3.5 font-semibold text-right">Ações</th>
            </tr>
          </thead>
          <tbody>
            {isLoading && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                  Carregando fila de espera...
                </td>
              </tr>
            )}
            {!isLoading && filtered.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">
                  {unavailable ? "Lista de espera indisponível até aplicar a migration." : "Nenhum paciente nessa fila."}
                </td>
              </tr>
            )}
            {filtered.map((row) => {
              const st = STATUS_META[row.status] ?? STATUS_META.waiting;
              const prio = PRIORITY_LABEL[row.priority] ?? PRIORITY_LABEL[1];
              return (
                <tr key={row.id} className="border-b border-white/[0.05] last:border-0 hover:bg-white/[0.03]">
                  <td className="px-4 py-3">
                    <div className="font-medium text-foreground">{row.patient_name}</div>
                    <div className="text-xs text-muted-foreground">{formatPhoneDisplay(row.phone)}</div>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">{row.procedure_interest || "—"}</td>
                  <td className="px-4 py-3">
                    <Badge variant="outline" className="gap-1">
                      <Clock className="h-3 w-3" /> {SHIFT_LABEL[row.preferred_shift] ?? "Qualquer turno"}
                    </Badge>
                  </td>
                  <td className="px-4 py-3">
                    <span className="text-xs font-semibold" style={{ color: prio.color }}>
                      {prio.label}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold"
                      style={{
                        color: st.color,
                        borderColor: `${st.color}40`,
                        backgroundColor: `${st.color}15`,
                      }}
                    >
                      {st.label}
                    </span>
                    {row.status === "offered" && row.offered_slot?.label && (
                      <div className="mt-1 text-[11px] text-amber-300/90">{row.offered_slot.label}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex items-center justify-end gap-1.5">
                      {(row.status === "waiting" || row.status === "offered") && (
                        <Button size="xs" variant="outline" onClick={() => openOfferDialog(row)}>
                          <Send className="h-3.5 w-3.5" /> Ofertar vaga
                        </Button>
                      )}
                      {row.status !== "booked" && row.status !== "cancelled" && (
                        <Button size="xs" variant="success" onClick={() => updateStatus(row, "booked")}>
                          <CalendarCheck2 className="h-3.5 w-3.5" /> Agendado
                        </Button>
                      )}
                      {row.status !== "cancelled" && row.status !== "booked" && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title="Cancelar vaga"
                          onClick={() => updateStatus(row, "cancelled")}
                        >
                          <XCircle className="h-3.5 w-3.5 text-muted-foreground" />
                        </Button>
                      )}
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        title="Excluir da fila"
                        className="hover:bg-red-500/15 hover:text-red-400"
                        onClick={() => removeEntry(row)}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Modal cadastrar paciente na fila */}
      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="gap-0 p-0">
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle className="font-heading">Adicionar paciente na Lista de Espera</DialogTitle>
          </DialogHeader>
          <div className="space-y-4 px-6 py-5">
            <div className="space-y-1.5">
              <Label>Nome do paciente</Label>
              <Input
                value={form.patient_name}
                onChange={(e) => setForm({ ...form, patient_name: e.target.value })}
                placeholder="Ex: Maria Clara"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Telefone (WhatsApp)</Label>
              <Input
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}
                placeholder="(82) 99999-9999"
              />
            </div>
            <div className="space-y-1.5">
              <Label>Procedimento</Label>
              <Input
                value={form.procedure_interest}
                onChange={(e) => setForm({ ...form, procedure_interest: e.target.value })}
                placeholder="Ex: Profilaxia, Botox, Avaliação Implante"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label>Turno preferido</Label>
                <Select
                  value={form.preferred_shift}
                  onValueChange={(v) => setForm({ ...form, preferred_shift: (v ?? "any") as PreferredShift })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{SHIFT_LABEL[form.preferred_shift]}</SelectValue>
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
                <Select
                  value={form.priority}
                  onValueChange={(v) => setForm({ ...form, priority: v ?? "1" })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{PRIORITY_LABEL[Number(form.priority)]?.label ?? "Normal"}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="1">Normal</SelectItem>
                    <SelectItem value="2">Alta</SelectItem>
                    <SelectItem value="3">Urgente</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
          <DialogFooter className="border-t border-border px-6 py-4">
            <Button variant="outline" onClick={() => setFormOpen(false)} disabled={saving}>
              Cancelar
            </Button>
            <Button onClick={addEntry} disabled={saving}>
              {saving ? "Salvando..." : "Salvar na fila"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal ofertar vaga via WhatsApp */}
      <Dialog open={!!offerRow} onOpenChange={(o) => !o && setOfferRow(null)}>
        <DialogContent className="gap-0 p-0">
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle className="font-heading">Ofertar vaga via WhatsApp</DialogTitle>
          </DialogHeader>
          {offerRow && (
            <div className="space-y-4 px-6 py-5">
              <div className="text-sm text-muted-foreground">
                Paciente: <strong className="text-foreground">{offerRow.patient_name}</strong> ({formatPhoneDisplay(offerRow.phone)})
              </div>
              <div className="space-y-1.5">
                <Label>Horário / vaga liberada</Label>
                <Input
                  value={offerSlotText}
                  onChange={(e) => setOfferSlotText(e.target.value)}
                  placeholder="Ex: Amanhã às 14:30 com Dr. Thiago"
                />
              </div>
              <div className="space-y-1.5">
                <Label>Mensagem WhatsApp</Label>
                <Textarea
                  rows={4}
                  value={offerMessage}
                  onChange={(e) => setOfferMessage(e.target.value)}
                />
              </div>
            </div>
          )}
          <DialogFooter className="border-t border-border px-6 py-4">
            <Button variant="outline" onClick={() => setOfferRow(null)} disabled={sendingOffer}>
              Cancelar
            </Button>
            <Button onClick={sendOffer} disabled={sendingOffer}>
              <Send className="h-4 w-4" /> {sendingOffer ? "Enviando..." : "Enviar oferta"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
