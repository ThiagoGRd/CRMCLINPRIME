"use client";

import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { Card } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Workflow, Plus, Pencil, Trash2, X } from "lucide-react";
import { toast } from "sonner";

export type ConditionField =
  | "source"
  | "utm_campaign"
  | "treatment_interest"
  | "clinicorp_status"
  | "tags";
export type ConditionOp = "equals" | "contains" | "gt";

export type ConditionRule = {
  field: ConditionField;
  op: ConditionOp;
  value: string;
};

export type StoredConditions = {
  raw?: string | null;
  rules?: ConditionRule[];
} | null;

type Action = { type: string; value: string };
type Rule = {
  id: string;
  name: string;
  trigger_type: string | null;
  conditions: StoredConditions;
  actions: Action[] | null;
  is_active: boolean;
  runs_count: number | null;
};

export const CONDITION_FIELDS: { value: ConditionField; label: string }[] = [
  { value: "source", label: "Origem (source)" },
  { value: "utm_campaign", label: "Campanha (utm_campaign)" },
  { value: "treatment_interest", label: "Procedimento de interesse" },
  { value: "clinicorp_status", label: "Status Clinicorp" },
  { value: "tags", label: "Tags" },
];

export const CONDITION_OPS: { value: ConditionOp; label: string }[] = [
  { value: "equals", label: "é igual a" },
  { value: "contains", label: "contém" },
  { value: "gt", label: "maior que (>)" },
];

const TRIGGERS: { value: string; label: string }[] = [
  { value: "new_contact", label: "Novo contato chegar" },
  { value: "new_message", label: "Nova mensagem recebida" },
  { value: "stage_change", label: "Contato mudar de etapa" },
  { value: "tag_added", label: "Tag for adicionada" },
  { value: "inactivity", label: "Contato ficar inativo (24h+)" },
  { value: "appointment_created", label: "Agendamento criado" },
];

const ACTIONS: { value: string; label: string }[] = [
  { value: "send_message", label: "Enviar mensagem WhatsApp" },
  { value: "add_tag", label: "Adicionar tag" },
  { value: "move_stage", label: "Mover para etapa" },
  { value: "create_task", label: "Criar tarefa" },
  { value: "notify_team", label: "Notificar equipe" },
  { value: "webhook", label: "Disparar Webhook" },
];

const label = (list: { value: string; label: string }[], v: string | null) =>
  list.find((x) => x.value === v)?.label ?? v ?? "—";

const FIELD_ALIAS_MAP: Record<string, ConditionField> = {
  source: "source",
  origem: "source",
  utm_campaign: "utm_campaign",
  campanha: "utm_campaign",
  treatment_interest: "treatment_interest",
  interesse: "treatment_interest",
  procedimento: "treatment_interest",
  clinicorp_status: "clinicorp_status",
  status: "clinicorp_status",
  tags: "tags",
  tag: "tags",
};

export function serializeAutomationConditions(
  rules: ConditionRule[],
  rawFallback?: string | null
): { raw: string | null; rules?: ConditionRule[] } {
  const cleaned = rules
    .map((r) => ({
      field: r.field,
      op: r.op,
      value: r.value.trim(),
    }))
    .filter((r) => r.value.length > 0);

  if (cleaned.length > 0) {
    const summary = cleaned
      .map((r) => `${r.field} ${r.op} "${r.value}"`)
      .join(" AND ");
    return { raw: summary, rules: cleaned };
  }

  return { raw: rawFallback?.trim() || null };
}

export function parseAutomationConditions(conditions: StoredConditions): {
  rules: ConditionRule[];
  raw: string;
} {
  if (Array.isArray(conditions?.rules) && conditions.rules.length > 0) {
    const validRules = conditions.rules.filter(
      (r): r is ConditionRule =>
        Boolean(r && r.field && r.op && typeof r.value === "string")
    );
    if (validRules.length > 0) {
      return { rules: validRules, raw: conditions.raw ?? "" };
    }
  }

  const raw = conditions?.raw?.trim() ?? "";
  if (!raw) return { rules: [], raw: "" };

  const match = raw.match(/^([a-zA-Z_]+)\s*(=|==|equals|contains|>|gt)\s*["']?(.+?)["']?$/i);
  if (match) {
    const mappedField = FIELD_ALIAS_MAP[match[1].toLowerCase()];
    if (mappedField) {
      const opToken = match[2].toLowerCase();
      const op: ConditionOp =
        opToken === "contains" ? "contains" : opToken === ">" || opToken === "gt" ? "gt" : "equals";
      return {
        rules: [{ field: mappedField, op, value: match[3].trim() }],
        raw,
      };
    }
  }

  return { rules: [], raw };
}

function evalSingleRule(rule: ConditionRule, context: Record<string, unknown>): boolean {
  const target = rule.value.trim();
  if (!target) return true;
  const ctxVal = context[rule.field];

  if (Array.isArray(ctxVal)) {
    const items = ctxVal.map((v) => String(v).trim().toLowerCase());
    const needle = target.toLowerCase();
    if (rule.op === "equals") return items.some((x) => x === needle);
    if (rule.op === "contains") return items.some((x) => x.includes(needle));
    return items.length > Number(target);
  }

  if (rule.op === "gt") {
    const left = Number(ctxVal);
    const right = Number(target);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    return left > right;
  }

  const leftStr = String(ctxVal ?? "").trim().toLowerCase();
  const rightStr = target.toLowerCase();
  if (rule.op === "equals") return leftStr === rightStr;
  return leftStr.includes(rightStr);
}

export function evaluateAutomationConditions(
  conditions: StoredConditions,
  context: Record<string, unknown>
): boolean {
  if (Array.isArray(conditions?.rules) && conditions.rules.length > 0) {
    return conditions.rules.every((r) => evalSingleRule(r, context));
  }

  const parsed = parseAutomationConditions(conditions);
  if (parsed.rules.length > 0) {
    return parsed.rules.every((r) => evalSingleRule(r, context));
  }

  const raw = conditions?.raw?.trim();
  if (!raw) return true;

  const normalizedRaw = raw.toLowerCase();
  return Object.values(context).some((val) => {
    if (Array.isArray(val)) return val.some((x) => String(x).toLowerCase() === normalizedRaw);
    return val != null && String(val).toLowerCase() === normalizedRaw;
  });
}

type FormState = {
  id?: string;
  name: string;
  trigger: string;
  rules: ConditionRule[];
  legacyRaw: string;
  actionType: string;
  actionValue: string;
};

const EMPTY_RULE: ConditionRule = { field: "source", op: "equals", value: "" };
const EMPTY: FormState = {
  name: "",
  trigger: "new_contact",
  rules: [],
  legacyRaw: "",
  actionType: "send_message",
  actionValue: "",
};

function actionPlaceholder(actionType: string): string {
  switch (actionType) {
    case "send_message":
      return "Olá {nome}! Bem-vindo à clínica 😊";
    case "add_tag":
      return "nome-da-tag";
    case "move_stage":
      return "Nome ou ID da etapa do funil";
    case "create_task":
      return "Ex: Ligar para confirmar avaliação";
    case "notify_team":
      return "Ex: Novo lead VIP aguardando atendimento";
    case "webhook":
      return "https://seu-endpoint.com/webhook";
    default:
      return "valor";
  }
}

export function AutomacoesClient() {
  const org = useOrg();
  const qc = useQueryClient();
  const supabase = useMemo(() => createClient(), []);
  const [form, setForm] = useState<FormState | null>(null);

  const { data } = useQuery({
    queryKey: ["automation-rules", org.id],
    queryFn: async () => {
      const { data } = await supabase
        .from("automations")
        .select("id,name,trigger_type,conditions,actions,is_active,runs_count")
        .eq("org_id", org.id)
        .order("created_at", { ascending: true });
      return (data ?? []) as Rule[];
    },
  });

  const rules = data ?? [];
  const refresh = () => qc.invalidateQueries({ queryKey: ["automation-rules", org.id] });

  async function toggle(r: Rule, next: boolean) {
    const { error } = await supabase
      .from("automations")
      .update({ is_active: next })
      .eq("id", r.id)
      .eq("org_id", org.id);
    if (error) toast.error("Erro ao alterar");
    else {
      toast.success(next ? "Automação ativada" : "Automação desativada");
      refresh();
    }
  }

  async function save() {
    if (!form) return;
    if (!form.name.trim() || !form.actionValue.trim()) {
      toast.error("Preencha o nome e o conteúdo da ação");
      return;
    }
    const conditions = serializeAutomationConditions(form.rules, form.legacyRaw);
    const payload = {
      name: form.name.trim(),
      trigger_type: form.trigger,
      conditions,
      actions: [{ type: form.actionType, value: form.actionValue.trim() }],
      is_active: true,
    };
    const q = form.id
      ? supabase.from("automations").update(payload).eq("id", form.id).eq("org_id", org.id)
      : supabase.from("automations").insert({ ...payload, org_id: org.id });
    const { error } = await q;
    if (error) toast.error("Erro ao salvar automação");
    else {
      toast.success("Automação salva ⚡");
      setForm(null);
      refresh();
    }
  }

  async function remove(r: Rule) {
    if (!confirm(`Excluir a automação "${r.name}"?`)) return;
    const { error } = await supabase
      .from("automations")
      .delete()
      .eq("id", r.id)
      .eq("org_id", org.id);
    if (error) toast.error("Erro ao excluir");
    else {
      toast.success("Automação excluída");
      refresh();
    }
  }

  function edit(r: Rule) {
    const a = (r.actions ?? [])[0];
    const parsed = parseAutomationConditions(r.conditions);
    setForm({
      id: r.id,
      name: r.name,
      trigger: r.trigger_type ?? "new_contact",
      rules: parsed.rules,
      legacyRaw: parsed.rules.length === 0 ? parsed.raw : "",
      actionType: a?.type ?? "send_message",
      actionValue: a?.value ?? "",
    });
  }

  function updateRuleRow(index: number, patch: Partial<ConditionRule>) {
    if (!form) return;
    const next = form.rules.map((item, i) => (i === index ? { ...item, ...patch } : item));
    setForm({ ...form, rules: next });
  }

  function removeRuleRow(index: number) {
    if (!form) return;
    setForm({ ...form, rules: form.rules.filter((_, i) => i !== index) });
  }

  return (
    <div className="max-w-3xl space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm text-muted-foreground">
          Gatilho → condições estruturadas → ação. As regras ativas rodam automaticamente.
        </div>
        <Button onClick={() => setForm({ ...EMPTY, rules: [{ ...EMPTY_RULE }] })}>
          <Plus className="h-4 w-4" /> Nova automação
        </Button>
      </div>

      {rules.length === 0 && (
        <div className="rounded-xl border border-dashed border-border py-10 text-center text-muted-foreground">
          Nenhuma automação configurada.
        </div>
      )}

      {rules.map((r) => {
        const a = (r.actions ?? [])[0];
        const parsed = parseAutomationConditions(r.conditions);
        return (
          <Card key={r.id} className="flex flex-row items-center gap-4 p-4 transition-all hover:border-white/15">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/15 text-primary shadow-xs">
              <Workflow className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-foreground">{r.name}</div>
              <div className="mt-0.5 truncate text-xs text-muted-foreground">
                Quando <strong className="text-foreground/90">{label(TRIGGERS, r.trigger_type)}</strong>
                {parsed.rules.length > 0 ? (
                  <>
                    {" "}
                    · se{" "}
                    <em>
                      {parsed.rules
                        .map((cr) => `${cr.field} ${label(CONDITION_OPS, cr.op)} "${cr.value}"`)
                        .join(" e ")}
                    </em>
                  </>
                ) : r.conditions?.raw ? (
                  <>
                    {" "}
                    · se <em>{r.conditions.raw}</em>
                  </>
                ) : null}
                {a ? (
                  <>
                    {" "}
                    → <span className="text-primary">{label(ACTIONS, a.type)}</span>
                  </>
                ) : null}
                {r.runs_count ? ` · ${r.runs_count} execuções` : ""}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span
                className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold ${
                  r.is_active
                    ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-400"
                    : "border-white/10 bg-white/[0.04] text-muted-foreground"
                }`}
              >
                {r.is_active ? "Ativa" : "Inativa"}
              </span>
              <Switch checked={r.is_active} onCheckedChange={(v) => toggle(r, v)} />
              <Button variant="outline" size="icon-xs" title="Editar automação" onClick={() => edit(r)}>
                <Pencil className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                title="Excluir automação"
                className="hover:border-red-500/30 hover:bg-red-500/15 hover:text-red-400"
                onClick={() => remove(r)}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            </div>
          </Card>
        );
      })}

      {/* Builder */}
      <Dialog open={!!form} onOpenChange={(o) => !o && setForm(null)}>
        <DialogContent className="gap-0 p-0 sm:max-w-lg">
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle className="font-heading">
              {form?.id ? "Editar automação" : "Nova automação"}
            </DialogTitle>
          </DialogHeader>
          {form && (
            <div className="max-h-[70vh] space-y-4 overflow-y-auto px-6 py-5">
              <div className="space-y-1.5">
                <Label>Nome</Label>
                <Input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Ex: Boas-vindas automática"
                />
              </div>

              <div className="space-y-1.5">
                <Label>Gatilho (quando…)</Label>
                <Select
                  value={form.trigger}
                  onValueChange={(v) => setForm({ ...form, trigger: v ?? form.trigger })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{label(TRIGGERS, form.trigger)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {TRIGGERS.map((t) => (
                      <SelectItem key={t.value} value={t.value}>
                        {t.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label>Condições estruturadas (opcional)</Label>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      setForm({ ...form, rules: [...form.rules, { ...EMPTY_RULE }] })
                    }
                  >
                    <Plus className="h-3 w-3" /> Adicionar condição
                  </Button>
                </div>

                {form.rules.length === 0 && (
                  <div className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                    Sem condições (aplica para todos os eventos desse gatilho).
                  </div>
                )}

                {form.rules.map((rule, idx) => (
                  <div key={idx} className="grid grid-cols-[1fr_130px_1fr_auto] items-center gap-2">
                    <Select
                      value={rule.field}
                      onValueChange={(v) =>
                        updateRuleRow(idx, { field: (v ?? rule.field) as ConditionField })
                      }
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue>{label(CONDITION_FIELDS, rule.field)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {CONDITION_FIELDS.map((f) => (
                          <SelectItem key={f.value} value={f.value}>
                            {f.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <Select
                      value={rule.op}
                      onValueChange={(v) =>
                        updateRuleRow(idx, { op: (v ?? rule.op) as ConditionOp })
                      }
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue>{label(CONDITION_OPS, rule.op)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {CONDITION_OPS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <Input
                      value={rule.value}
                      onChange={(e) => updateRuleRow(idx, { value: e.target.value })}
                      placeholder="Valor..."
                    />

                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      title="Remover condição"
                      onClick={() => removeRuleRow(idx)}
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}

                {form.legacyRaw && form.rules.length === 0 && (
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">Condição legada (raw)</Label>
                    <Input
                      value={form.legacyRaw}
                      onChange={(e) => setForm({ ...form, legacyRaw: e.target.value })}
                    />
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <Label>Ação (então…)</Label>
                <Select
                  value={form.actionType}
                  onValueChange={(v) => setForm({ ...form, actionType: v ?? form.actionType })}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue>{label(ACTIONS, form.actionType)}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {ACTIONS.map((a) => (
                      <SelectItem key={a.value} value={a.value}>
                        {a.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label>Conteúdo da ação</Label>
                <Textarea
                  rows={3}
                  value={form.actionValue}
                  onChange={(e) => setForm({ ...form, actionValue: e.target.value })}
                  placeholder={actionPlaceholder(form.actionType)}
                />
              </div>
            </div>
          )}
          <DialogFooter className="border-t border-border px-6 py-4">
            <Button variant="outline" onClick={() => setForm(null)}>
              Cancelar
            </Button>
            <Button onClick={save}>Salvar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
