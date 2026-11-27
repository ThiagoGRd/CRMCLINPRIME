"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { formatPhoneDisplay, formatCurrency, formatDateBR } from "@/lib/format";
import { CC_BADGE } from "@/lib/funil";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { CalendarPlus, QrCode, X } from "lucide-react";
import { toast } from "sonner";
import { ContactAvatar } from "./contact-avatar";
import { PixDepositDialog } from "./pix-deposit-dialog";

type Patient = {
  id: string;
  name: string;
  phone: string | null;
  tags: string[] | null;
  assigned_to: string | null;
  treatment_interest: string | null;
  source: string | null;
  clinicorp_status: string | null;
  clinicorp_amount: number | null;
  created_at: string | null;
};
type Member = { user_id: string; display_name: string | null };

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-right text-xs">{value}</span>
    </div>
  );
}

export function ContactDetails({
  className,
  onClose,
  patient,
  members,
  memberName,
  tagInput,
  setTagInput,
  onAddTag,
  onRemoveTag,
  onAssign,
}: {
  className: string;
  onClose: () => void;
  patient: Patient;
  members: Member[];
  memberName: (uid: string | null) => string;
  tagInput: string;
  setTagInput: (v: string) => void;
  onAddTag: () => void;
  onRemoveTag: (t: string) => void;
  onAssign: (uid: string) => void;
}) {
  const org = useOrg();
  const supabase = useMemo(() => createClient(), []);
  const cc = patient.clinicorp_status ? CC_BADGE[patient.clinicorp_status] : null;

  const [pixOpen, setPixOpen] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [schedBusy, setSchedBusy] = useState(false);
  const [schedForm, setSchedForm] = useState({
    name: patient.name,
    phone: patient.phone ?? "",
    date: "",
    time: "",
    duration: "30",
  });
  const [times, setTimes] = useState<string[] | null>(null);

  function openSchedule() {
    setSchedForm({
      name: patient.name,
      phone: patient.phone ?? "",
      date: "",
      time: "",
      duration: "30",
    });
    setTimes(null);
    setSchedOpen(true);
  }

  async function loadTimes(date: string) {
    setSchedForm((f) => ({ ...f, date }));
    setTimes(null);
    if (!date) return;
    try {
      const { data } = await supabase.functions.invoke("clinicorp-agenda", {
        body: { action: "available_times", date, org_id: org.id },
      });
      setTimes((data?.times ?? []) as string[]);
    } catch {
      setTimes([]);
    }
  }

  async function submitSchedule() {
    if (!schedForm.name.trim() || !schedForm.date || !schedForm.time) {
      toast.error("Preencha nome, data e horário");
      return;
    }
    setSchedBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke("clinicorp-agenda", {
        body: {
          action: "create",
          name: schedForm.name.trim(),
          phone: schedForm.phone,
          date: schedForm.date,
          time: schedForm.time,
          duration: Number(schedForm.duration) || 30,
          org_id: org.id,
        },
      });
      if (error || data?.error) {
        throw new Error(data?.detail ?? data?.error ?? error?.message ?? "Falha ao agendar");
      }
      toast.success("Consulta agendada com sucesso!");
      setSchedOpen(false);
    } catch (e) {
      toast.error("Não foi possível agendar", { description: String((e as Error).message) });
    } finally {
      setSchedBusy(false);
    }
  }

  return (
    <aside
      aria-label="Detalhes do paciente"
      className={`${className} relative min-h-0 w-full min-w-0 shrink-0 flex-col gap-5 overflow-y-auto rounded-2xl border border-white/[0.07] bg-card p-4 lg:absolute lg:inset-y-0 lg:right-0 lg:z-20 lg:w-[340px] lg:shadow-[-24px_0_60px_-20px_rgba(0,0,0,0.85)] xl:static xl:z-auto xl:w-[320px] xl:shadow-none motion-safe:lg:animate-in motion-safe:lg:slide-in-from-right-4 motion-safe:lg:fade-in-0 xl:animate-none`}
    >
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Fechar detalhes"
        onClick={onClose}
        className="absolute top-2 right-2 xl:hidden"
      >
        <X className="h-4 w-4" />
      </Button>
      <div className="flex flex-col items-center gap-2 border-b border-white/[0.06] pb-4 text-center">
        <ContactAvatar name={patient.name} seed={patient.id} size={72} />
        <div className="min-w-0 max-w-full">
          <div className="truncate font-heading text-base font-semibold">{patient.name}</div>
          <div className="text-xs text-muted-foreground">{formatPhoneDisplay(patient.phone)}</div>
        </div>
      </div>

      {/* Ações rápidas */}
      <div>
        <div className="mb-2 font-heading text-sm font-bold">Ações rápidas</div>
        <div className="grid grid-cols-2 gap-2">
          <Button type="button" variant="outline" size="sm" onClick={openSchedule} className="justify-start text-xs">
            <CalendarPlus className="h-3.5 w-3.5 text-primary" />
            Agendar consulta
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setPixOpen(true)}
            className="justify-start border-emerald-500/30 bg-emerald-500/10 text-xs text-emerald-300 hover:bg-emerald-500/20"
          >
            <QrCode className="h-3.5 w-3.5" />
            Cobrar Sinal PIX
          </Button>
        </div>
      </div>

      <div>
        <div className="font-heading text-sm font-bold">Paciente</div>
        <div className="mt-2.5 space-y-2">
          <Row label="WhatsApp" value={formatPhoneDisplay(patient.phone)} />
          <Row label="Interesse" value={patient.treatment_interest || patient.source || "—"} />
          <Row
            label="Orçamento"
            value={
              cc ? (
                <span style={{ color: cc.color }} className="font-semibold">
                  {cc.label.replace(/^[✓↻•✕] /u, "")}
                  {patient.clinicorp_amount ? ` · ${formatCurrency(patient.clinicorp_amount)}` : ""}
                </span>
              ) : (
                "—"
              )
            }
          />
          <Row label="Entrou em" value={formatDateBR(patient.created_at)} />
        </div>
      </div>

      <div>
        <div className="mb-2 font-heading text-sm font-bold">Atendente responsável</div>
        <Select value={patient.assigned_to ?? "none"} onValueChange={(v) => onAssign(v ?? "none")}>
          <SelectTrigger className="w-full">
            <SelectValue>{memberName(patient.assigned_to)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="none">Sem atendente</SelectItem>
            {members.map((m) => (
              <SelectItem key={m.user_id} value={m.user_id}>
                {m.display_name ?? m.user_id.slice(0, 8)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div>
        <div className="mb-2 font-heading text-sm font-bold">Tags</div>
        <div className="flex flex-wrap gap-1.5">
          {(patient.tags ?? []).map((t) => (
            <Badge key={t} variant="secondary" className="gap-1">
              {t}
              <button
                type="button"
                aria-label={`Remover tag ${t}`}
                onClick={() => onRemoveTag(t)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            </Badge>
          ))}
          {(patient.tags ?? []).length === 0 && <span className="text-xs text-muted-foreground">Nenhuma tag</span>}
        </div>
        <Input
          value={tagInput}
          onChange={(e) => setTagInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              onAddTag();
            }
          }}
          placeholder="+ tag e Enter"
          aria-label="Nova tag"
          className="mt-2 h-8 text-sm"
        />
      </div>

      <PixDepositDialog key={`${patient.id}-${pixOpen}`} open={pixOpen} onOpenChange={setPixOpen} patient={patient} />

      <Dialog open={schedOpen} onOpenChange={setSchedOpen}>
        <DialogContent className="gap-0 p-0">
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle className="font-heading">📅 Agendar consulta</DialogTitle>
            <DialogDescription>
              Agendamento rápido integrado à agenda da clínica.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-6 py-5">
            <div className="space-y-1.5">
              <Label>Nome do paciente</Label>
              <Input
                value={schedForm.name}
                onChange={(e) => setSchedForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>WhatsApp</Label>
                <Input
                  value={schedForm.phone}
                  onChange={(e) => setSchedForm((f) => ({ ...f, phone: e.target.value }))}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Duração (min)</Label>
                <Input
                  type="number"
                  value={schedForm.duration}
                  onChange={(e) => setSchedForm((f) => ({ ...f, duration: e.target.value }))}
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label>Data</Label>
                <Input
                  type="date"
                  value={schedForm.date}
                  onChange={(e) => void loadTimes(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label>Horário</Label>
                <Input
                  type="time"
                  value={schedForm.time}
                  onChange={(e) => setSchedForm((f) => ({ ...f, time: e.target.value }))}
                />
              </div>
            </div>
            {times !== null && (
              <div>
                <div className="mb-1.5 text-xs text-muted-foreground">
                  {times.length > 0
                    ? "Horários livres:"
                    : "Nenhum horário sugerido automaticamente — informe o horário manualmente."}
                </div>
                <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                  {times.map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setSchedForm((f) => ({ ...f, time: t }))}
                      className={`rounded-md border px-2 py-1 text-xs ${
                        schedForm.time === t
                          ? "border-primary bg-primary/15 text-primary"
                          : "border-border text-muted-foreground hover:border-primary/40"
                      }`}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="border-t border-border px-6 py-4">
            <Button type="button" variant="outline" onClick={() => setSchedOpen(false)}>
              Cancelar
            </Button>
            <Button type="button" onClick={() => void submitSchedule()} disabled={schedBusy}>
              {schedBusy ? "Agendando..." : "Agendar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
