"use client";

import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  KeyRound,
  Plus,
  Copy,
  Check,
  Trash2,
  Webhook,
  Send,
  ExternalLink,
  AlertTriangle,
  ShieldAlert,
  Activity,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";

type ApiKeyRow = {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  rate_limit_per_min: number;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

type WebhookRow = {
  id: string;
  name: string;
  target_url: string;
  events: string[];
  is_active: boolean;
  last_triggered_at: string | null;
  last_status: number | null;
  created_at: string;
};

type DeliveryRow = {
  id: string;
  webhook_id: string | null;
  event_type: string;
  response_status: number | null;
  ok: boolean;
  created_at: string;
};

type SettingsResponse = {
  ok: boolean;
  migrated?: boolean;
  keys?: ApiKeyRow[];
  webhooks?: WebhookRow[];
  deliveries?: DeliveryRow[];
  error?: string;
};

const ALL_SCOPES = [
  { key: "patients:read", label: "Pacientes (leitura)" },
  { key: "patients:write", label: "Pacientes (escrita)" },
  { key: "deals:read", label: "Funil/Deals (leitura)" },
  { key: "deals:write", label: "Funil/Deals (escrita)" },
  { key: "messages:read", label: "Mensagens (leitura)" },
  { key: "messages:write", label: "Mensagens (envio)" },
  { key: "appointments:read", label: "Agenda (leitura)" },
  { key: "appointments:write", label: "Agenda (escrita)" },
  { key: "metrics:read", label: "Métricas & SLA" },
  { key: "webhooks:manage", label: "Gerenciar Webhooks" },
  { key: "*", label: "Acesso total (*)" },
] as const;

const ALL_WEBHOOK_EVENTS = [
  { key: "patient.created", label: "patient.created" },
  { key: "deal.stage_changed", label: "deal.stage_changed" },
  { key: "message.sent", label: "message.sent" },
  { key: "message.received", label: "message.received" },
  { key: "appointment.status_changed", label: "appointment.status_changed" },
  { key: "payment.confirmed", label: "payment.confirmed" },
  { key: "*", label: "* (todos os eventos)" },
] as const;

function randomSecretHex(bytes = 24): string {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return "whsec_" + Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function ApiSettingsClient() {
  const org = useOrg();
  const qc = useQueryClient();
  const supabase = useMemo(() => createClient(), []);
  const isAdmin = org.role === "admin";

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<{ name: string; secret: string } | null>(null);
  const [revealedWebhookSecret, setRevealedWebhookSecret] = useState<{
    name: string;
    secret: string;
  } | null>(null);

  // API Key creation dialog state
  const [keyOpen, setKeyOpen] = useState(false);
  const [keySaving, setKeySaving] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [keyRate, setKeyRate] = useState("120");
  const [keyScopes, setKeyScopes] = useState<string[]>([
    "patients:read",
    "patients:write",
    "deals:read",
    "deals:write",
    "metrics:read",
  ]);

  // Webhook creation dialog state
  const [hookOpen, setHookOpen] = useState(false);
  const [hookSaving, setHookSaving] = useState(false);
  const [hookName, setHookName] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookSecret, setHookSecret] = useState("");
  const [hookEvents, setHookEvents] = useState<string[]>([
    "patient.created",
    "deal.stage_changed",
    "appointment.status_changed",
    "payment.confirmed",
  ]);
  const [testingHookId, setTestingHookId] = useState<string | null>(null);

  const { data, isLoading } = useQuery<SettingsResponse>({
    queryKey: ["api-settings", org.id],
    enabled: isAdmin,
    queryFn: async () => {
      const res = await fetch("/api/settings/api-keys", { cache: "no-store" });
      const json = (await res.json().catch(() => ({ ok: false }))) as SettingsResponse;
      if (!res.ok && !json.error) {
        throw new Error("Erro ao carregar configurações de API.");
      }
      return json;
    },
  });

  const migrated = data?.migrated !== false;
  const keys = data?.keys ?? [];
  const webhooks = data?.webhooks ?? [];
  const deliveries = data?.deliveries ?? [];

  const refresh = () => qc.invalidateQueries({ queryKey: ["api-settings", org.id] });

  function copyText(text: string, id: string) {
    void navigator.clipboard.writeText(text).then(
      () => {
        setCopiedId(id);
        toast.success("Copiado para a área de transferência");
        setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 2000);
      },
      () => toast.error("Não foi possível copiar")
    );
  }

  function toggleScope(scope: string) {
    setKeyScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  }

  function toggleEvent(ev: string) {
    setHookEvents((prev) =>
      prev.includes(ev) ? prev.filter((e) => e !== ev) : [...prev, ev]
    );
  }

  async function createApiKey() {
    if (!keyName.trim()) {
      toast.error("Informe um nome para a API Key.");
      return;
    }
    if (keyScopes.length === 0) {
      toast.error("Selecione ao menos um escopo.");
      return;
    }
    setKeySaving(true);
    try {
      const res = await fetch("/api/settings/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: keyName.trim(),
          scopes: keyScopes,
          rate_limit_per_min: Number(keyRate) || 120,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        secret?: string;
        key?: ApiKeyRow;
        error?: string;
      };
      if (!res.ok || !json.ok || !json.secret) {
        throw new Error(json.error ?? "Não foi possível criar a API key.");
      }
      setRevealedKey({ name: json.key?.name ?? keyName.trim(), secret: json.secret });
      setKeyOpen(false);
      setKeyName("");
      setKeyRate("120");
      toast.success("API Key criada");
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao criar chave");
    } finally {
      setKeySaving(false);
    }
  }

  async function revokeApiKey(k: ApiKeyRow) {
    if (!confirm(`Revogar a chave "${k.name}" (${k.key_prefix}...)? Integrações usando ela vão parar imediatamente.`)) {
      return;
    }
    try {
      const res = await fetch(`/api/settings/api-keys?id=${encodeURIComponent(k.id)}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) {
        throw new Error(json.error ?? "Erro ao revogar chave.");
      }
      toast.success("Chave revogada");
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao revogar chave");
    }
  }

  async function createWebhook() {
    if (!hookName.trim() || !hookUrl.trim()) {
      toast.error("Informe nome e URL de destino.");
      return;
    }
    if (hookEvents.length === 0) {
      toast.error("Selecione ao menos um evento.");
      return;
    }
    try {
      const parsed = new URL(hookUrl.trim());
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error();
      }
    } catch {
      toast.error("Informe uma URL http:// ou https:// válida.");
      return;
    }

    setHookSaving(true);
    try {
      const secret = hookSecret.trim() || randomSecretHex();
      const { error } = await supabase.from("crm_webhooks").insert({
        org_id: org.id,
        name: hookName.trim(),
        target_url: hookUrl.trim(),
        secret,
        events: hookEvents,
        is_active: true,
      });
      if (error) throw error;
      setRevealedWebhookSecret({ name: hookName.trim(), secret });
      setHookOpen(false);
      setHookName("");
      setHookUrl("");
      setHookSecret("");
      toast.success("Webhook cadastrado");
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao cadastrar webhook");
    } finally {
      setHookSaving(false);
    }
  }

  async function toggleWebhookActive(w: WebhookRow, next: boolean) {
    const { error } = await supabase
      .from("crm_webhooks")
      .update({ is_active: next })
      .eq("id", w.id)
      .eq("org_id", org.id);
    if (error) toast.error("Erro ao atualizar webhook");
    else {
      toast.success(next ? "Webhook ativado" : "Webhook pausado");
      await refresh();
    }
  }

  async function deleteWebhook(w: WebhookRow) {
    if (!confirm(`Remover o webhook "${w.name}"?`)) return;
    const { error } = await supabase
      .from("crm_webhooks")
      .delete()
      .eq("id", w.id)
      .eq("org_id", org.id);
    if (error) toast.error("Erro ao remover webhook");
    else {
      toast.success("Webhook removido");
      await refresh();
    }
  }

  async function testWebhook(w: WebhookRow) {
    setTestingHookId(w.id);
    try {
      const res = await fetch("/api/settings/webhooks-test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ webhook_id: w.id }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        delivery?: { ok: boolean; status: number };
        error?: string;
      };
      if (!res.ok || !json.ok) {
        throw new Error(json.error ?? "Erro ao testar webhook.");
      }
      if (json.delivery?.ok) {
        toast.success(`Ping entregue com sucesso (HTTP ${json.delivery.status})`);
      } else {
        toast.warning(`Destino respondeu HTTP ${json.delivery?.status || "sem resposta"}`);
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erro ao testar webhook");
    } finally {
      setTestingHookId(null);
    }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "https://seu-crm.vercel.app";
  const openApiUrl = `${origin}/api/v1/openapi`;

  const curlExamples = [
    {
      id: "curl-list",
      title: "1. Listar pacientes com filtro por campanha UTM",
      cmd: `curl -s "${origin}/api/v1/patients?limit=20&utm_campaign=implantes_2026" \\\n  -H "Authorization: Bearer cpk_live_SUA_CHAVE"`,
    },
    {
      id: "curl-create",
      title: "2. Criar/atualizar lead (upsert por telefone) com CTWA/UTM",
      cmd: `curl -s -X POST "${origin}/api/v1/patients" \\\n  -H "X-API-Key: cpk_live_SUA_CHAVE" \\\n  -H "Content-Type: application/json" \\\n  -d '{"name":"Maria Silva","phone":"82999990000","source":"Meta Ads","utm_campaign":"clareamento","ctwa_clid":"IwAR..."}'`,
    },
    {
      id: "curl-msg",
      title: "3. Enviar mensagem WhatsApp para paciente",
      cmd: `curl -s -X POST "${origin}/api/v1/messages" \\\n  -H "Authorization: Bearer cpk_live_SUA_CHAVE" \\\n  -H "Content-Type: application/json" \\\n  -d '{"patient_id":"UUID_DO_PACIENTE","text":"Olá! Confirmando sua avaliação amanhã às 14h."}'`,
    },
    {
      id: "curl-metrics",
      title: "4. Consultar métricas do mês, funil por origem e SLA",
      cmd: `curl -s "${origin}/api/v1/metrics?year=2026&month=11" \\\n  -H "X-API-Key: cpk_live_SUA_CHAVE"`,
    },
  ];

  return (
    <div className="max-w-4xl space-y-6">
      {!isAdmin && (
        <Card className="flex flex-row items-start gap-3 border-amber-500/30 bg-amber-500/10 p-4">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
          <div className="space-y-1 text-sm">
            <div className="font-semibold text-amber-200">Acesso restrito a administradores</div>
            <p className="text-muted-foreground">
              Somente administradores da organização podem gerar/revogar API Keys e gerenciar webhooks de saída.
            </p>
          </div>
        </Card>
      )}

      {isAdmin && !isLoading && !migrated && (
        <Card className="flex flex-row items-start gap-3 border-amber-500/30 bg-amber-500/10 p-4">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
          <div className="space-y-1 text-sm">
            <div className="font-semibold text-amber-200">Migration pendente no banco</div>
            <p className="text-muted-foreground">
              As tabelas <code className="text-xs">crm_api_keys</code>, <code className="text-xs">crm_webhooks</code> e{" "}
              <code className="text-xs">crm_webhook_deliveries</code> ainda não foram aplicadas. Execute a migration{" "}
              <code className="text-xs">20261127000000_waves_1_2_3_and_api.sql</code> no Supabase para ativar o gerenciamento.
            </p>
          </div>
        </Card>
      )}

      {revealedKey && (
        <Card className="gap-3 border-emerald-500/40 bg-emerald-500/10 p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="font-heading text-sm font-bold text-emerald-300">
                Chave gerada: {revealedKey.name}
              </div>
              <p className="text-xs text-muted-foreground">
                Copie e guarde agora — por segurança, este segredo não será exibido novamente.
              </p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setRevealedKey(null)}>
              Fechar
            </Button>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-background/80 p-2.5 font-mono text-xs">
            <span className="min-w-0 flex-1 break-all text-emerald-200">{revealedKey.secret}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => copyText(revealedKey.secret, "revealed-key")}
            >
              {copiedId === "revealed-key" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              Copiar
            </Button>
          </div>
        </Card>
      )}

      {revealedWebhookSecret && (
        <Card className="gap-3 border-indigo-500/40 bg-indigo-500/10 p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="font-heading text-sm font-bold text-indigo-300">
                Segredo HMAC do webhook: {revealedWebhookSecret.name}
              </div>
              <p className="text-xs text-muted-foreground">
                Use este segredo para validar o header <code className="text-[11px]">X-ClinPrime-Signature</code> (HMAC-SHA256).
              </p>
            </div>
            <Button size="sm" variant="ghost" onClick={() => setRevealedWebhookSecret(null)}>
              Fechar
            </Button>
          </div>
          <div className="flex items-center gap-2 rounded-lg border border-indigo-500/30 bg-background/80 p-2.5 font-mono text-xs">
            <span className="min-w-0 flex-1 break-all text-indigo-200">{revealedWebhookSecret.secret}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => copyText(revealedWebhookSecret.secret, "revealed-whsec")}
            >
              {copiedId === "revealed-whsec" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              Copiar
            </Button>
          </div>
        </Card>
      )}

      {/* API Keys */}
      {isAdmin && (
        <Card className="gap-4 p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/15 text-primary">
                <KeyRound className="h-5 w-5" />
              </div>
              <div>
                <div className="font-heading text-base font-bold">Chaves de API (REST v1)</div>
                <div className="text-sm text-muted-foreground">
                  Autentique integrações externas via <code className="text-xs">Authorization: Bearer cpk_live_...</code> ou{" "}
                  <code className="text-xs">X-API-Key</code>.
                </div>
              </div>
            </div>
            <Button size="sm" onClick={() => setKeyOpen(true)} disabled={!migrated}>
              <Plus className="h-4 w-4" /> Nova API Key
            </Button>
          </div>

          {isLoading ? (
            <div className="py-6 text-center text-sm text-muted-foreground">Carregando chaves...</div>
          ) : keys.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
              Nenhuma API Key criada ainda.
            </div>
          ) : (
            <div className="space-y-2.5">
              {keys.map((k) => {
                const revoked = Boolean(k.revoked_at);
                return (
                  <div
                    key={k.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-bg-tertiary p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{k.name}</span>
                        <code className="rounded bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                          {k.key_prefix}••••••••
                        </code>
                        <Badge variant={revoked ? "destructive" : "default"}>
                          {revoked ? "Revogada" : "Ativa"}
                        </Badge>
                        <span className="text-xs text-muted-foreground">
                          {k.rate_limit_per_min} req/min
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {k.scopes.map((sc) => (
                          <Badge key={sc} variant="secondary" className="text-[10px]">
                            {sc}
                          </Badge>
                        ))}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        Criada em {fmtDateTime(k.created_at)} · Último uso: {fmtDateTime(k.last_used_at)}
                      </div>
                    </div>
                    {!revoked && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="border-red-500/30 text-red-400 hover:bg-red-500/15"
                        onClick={() => revokeApiKey(k)}
                      >
                        <Trash2 className="h-3.5 w-3.5" /> Revogar
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {/* Webhooks de saída */}
      {isAdmin && (
        <Card className="gap-4 p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-500/25 bg-emerald-500/15 text-emerald-400">
                <Webhook className="h-5 w-5" />
              </div>
              <div>
                <div className="font-heading text-base font-bold">Webhooks de Saída</div>
                <div className="text-sm text-muted-foreground">
                  Receba notificações em tempo real assinadas com HMAC-SHA256 (<code className="text-xs">X-ClinPrime-Signature</code>).
                </div>
              </div>
            </div>
            <Button size="sm" onClick={() => setHookOpen(true)} disabled={!migrated}>
              <Plus className="h-4 w-4" /> Novo Webhook
            </Button>
          </div>

          {webhooks.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border py-8 text-center text-sm text-muted-foreground">
              Nenhum webhook cadastrado ainda.
            </div>
          ) : (
            <div className="space-y-2.5">
              {webhooks.map((w) => (
                <div
                  key={w.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-bg-tertiary p-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{w.name}</span>
                      <Badge variant={w.is_active ? "default" : "secondary"}>
                        {w.is_active ? "Ativo" : "Pausado"}
                      </Badge>
                      {w.last_status !== null && (
                        <Badge
                          variant={w.last_status >= 200 && w.last_status < 300 ? "outline" : "destructive"}
                          className="text-[10px]"
                        >
                          Último HTTP {w.last_status}
                        </Badge>
                      )}
                    </div>
                    <div className="truncate font-mono text-xs text-muted-foreground">{w.target_url}</div>
                    <div className="flex flex-wrap gap-1">
                      {w.events.map((ev) => (
                        <Badge key={ev} variant="secondary" className="text-[10px]">
                          {ev}
                        </Badge>
                      ))}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Switch
                      checked={w.is_active}
                      onCheckedChange={(v) => toggleWebhookActive(w, v)}
                      aria-label={`Ativar webhook ${w.name}`}
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={testingHookId === w.id}
                      onClick={() => testWebhook(w)}
                    >
                      <Send className="h-3.5 w-3.5" />
                      {testingHookId === w.id ? "Enviando..." : "Testar"}
                    </Button>
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="text-muted-foreground hover:bg-red-500/15 hover:text-red-400"
                      onClick={() => deleteWebhook(w)}
                      title="Remover webhook"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* Entregas recentes */}
      {isAdmin && (
        <Card className="gap-4 p-6">
          <div className="flex items-center gap-2.5">
            <Activity className="h-4 w-4 text-muted-foreground" />
            <div className="font-heading text-base font-bold">Entregas Recentes de Webhook</div>
          </div>
          {deliveries.length === 0 ? (
            <div className="text-sm text-muted-foreground">Nenhuma entrega registrada ainda.</div>
          ) : (
            <div className="space-y-1.5">
              {deliveries.map((d) => (
                <div
                  key={d.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-bg-tertiary px-3 py-2 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <Badge variant={d.ok ? "default" : "destructive"} className="text-[10px]">
                      {d.ok ? "OK" : "Falha"}
                    </Badge>
                    <code className="font-mono text-foreground">{d.event_type}</code>
                  </div>
                  <div className="flex items-center gap-3 text-muted-foreground">
                    <span>HTTP {d.response_status ?? "timeout"}</span>
                    <span>{fmtDateTime(d.created_at)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* OpenAPI & Exemplos cURL */}
      <Card className="gap-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.04] text-foreground">
              <Terminal className="h-5 w-5" />
            </div>
            <div>
              <div className="font-heading text-base font-bold">Documentação OpenAPI 3.1 & Exemplos</div>
              <div className="text-sm text-muted-foreground">
                Importe a especificação no Postman, Insomnia, n8n ou Swagger Editor.
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={() => copyText(openApiUrl, "openapi-url")}>
              {copiedId === "openapi-url" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              Copiar URL
            </Button>
            <Button
              size="sm"
              render={<a href="/api/v1/openapi" target="_blank" rel="noreferrer" />}
            >
              <ExternalLink className="h-3.5 w-3.5" /> Abrir OpenAPI JSON
            </Button>
          </div>
        </div>

        <div className="space-y-3">
          {curlExamples.map((ex) => (
            <div key={ex.id} className="space-y-1.5 rounded-lg border border-white/[0.08] bg-bg-tertiary p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">{ex.title}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => copyText(ex.cmd, ex.id)}
                >
                  {copiedId === ex.id ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  Copiar
                </Button>
              </div>
              <pre className="overflow-x-auto text-[11px] leading-relaxed text-muted-foreground">
                <code>{ex.cmd}</code>
              </pre>
            </div>
          ))}
        </div>
      </Card>

      {/* Dialog: Nova API Key */}
      <Dialog open={keyOpen} onOpenChange={setKeyOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-heading">Criar nova API Key</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="key-name">Nome da integração</Label>
                <Input
                  id="key-name"
                  placeholder="Ex: n8n Produção, ERP..."
                  value={keyName}
                  onChange={(e) => setKeyName(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="key-rate">Limite (req/min)</Label>
                <Input
                  id="key-rate"
                  type="number"
                  min={1}
                  max={5000}
                  value={keyRate}
                  onChange={(e) => setKeyRate(e.target.value)}
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Escopos permitidos</Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {ALL_SCOPES.map((s) => {
                  const checked = keyScopes.includes(s.key);
                  return (
                    <label
                      key={s.key}
                      className="flex cursor-pointer items-center gap-2 rounded-md border border-white/[0.08] bg-bg-tertiary px-2.5 py-2 text-xs"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleScope(s.key)}
                        className="accent-primary"
                      />
                      <span className="font-medium text-foreground">{s.label}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setKeyOpen(false)} disabled={keySaving}>
              Cancelar
            </Button>
            <Button onClick={createApiKey} disabled={keySaving}>
              {keySaving ? "Gerando..." : "Gerar API Key"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog: Novo Webhook */}
      <Dialog open={hookOpen} onOpenChange={setHookOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle className="font-heading">Cadastrar Webhook de Saída</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="hook-name">Nome</Label>
              <Input
                id="hook-name"
                placeholder="Ex: Webhook n8n / Zapier"
                value={hookName}
                onChange={(e) => setHookName(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hook-url">URL de destino (POST)</Label>
              <Input
                id="hook-url"
                placeholder="https://n8n.seudominio.com/webhook/clinprime"
                value={hookUrl}
                onChange={(e) => setHookUrl(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hook-secret">Segredo HMAC (opcional — gerado automaticamente se vazio)</Label>
              <Input
                id="hook-secret"
                placeholder="whsec_..."
                value={hookSecret}
                onChange={(e) => setHookSecret(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label>Eventos assinados</Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {ALL_WEBHOOK_EVENTS.map((ev) => {
                  const checked = hookEvents.includes(ev.key);
                  return (
                    <label
                      key={ev.key}
                      className="flex cursor-pointer items-center gap-2 rounded-md border border-white/[0.08] bg-bg-tertiary px-2.5 py-2 text-xs"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleEvent(ev.key)}
                        className="accent-primary"
                      />
                      <code className="font-mono text-foreground">{ev.label}</code>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setHookOpen(false)} disabled={hookSaving}>
              Cancelar
            </Button>
            <Button onClick={createWebhook} disabled={hookSaving}>
              {hookSaving ? "Salvando..." : "Salvar Webhook"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
