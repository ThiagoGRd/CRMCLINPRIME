"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { FRONTS, type Front } from "@/lib/tasks";
import { inviteMember, updateMember } from "@/lib/team";
import { STAGE_FALLBACK_COLORS } from "@/lib/funil";
import { Plus, Trash2, ArrowUp, ArrowDown, Save, AlertTriangle } from "lucide-react";
import { toast } from "sonner";

type Stage = { id: string; name: string; position: number; color: string | null };
type Member = { id: string; user_id: string; role: string | null; display_name: string | null; front: Front | null; is_manager: boolean };
const NO_FRONT = "none";
const frontLabel = (f: Front | null) => FRONTS.find((x) => x.key === f)?.label ?? "Sem frente";
type FunnelFilter = { creator_ids?: string[]; include_api?: boolean; categories?: string[] };

const DEFAULT_COMPARECEU_IDS = "5042370073067520, 5859874752167936, 5989519816392704, 4998570332127232";
const DEFAULT_FALTOU_IDS = "6239752731230208";
const DEFAULT_LGPD_OPT_OUT_MSG =
  "Entendido! Você não receberá mais mensagens automáticas promocionais ou de lembrete por aqui. Caso precise agendar, basta nos chamar.";

export function ConfiguracoesClient() {
  const org = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const supabase = useMemo(() => createClient(), []);
  const isAdmin = org.role === "admin";
  const orgSettingsJson = (org.settings ?? {}) as Record<string, unknown>;

  // ---------- org_settings (non-secret multi-tenant table) ----------
  const { data: orgSettingsQuery } = useQuery({
    queryKey: ["cfg-org-settings", org.id],
    enabled: isAdmin,
    queryFn: async () => {
      try {
        const { data, error } = await supabase
          .from("org_settings")
          .select("key,value")
          .eq("org_id", org.id)
          .eq("is_secret", false);
        if (error) return { unavailable: true, map: {} as Record<string, string> };
        const map: Record<string, string> = {};
        for (const r of (data ?? []) as { key: string; value: string | null }[]) {
          if (r.value != null) map[r.key] = r.value;
        }
        return { unavailable: false, map };
      } catch {
        return { unavailable: true, map: {} as Record<string, string> };
      }
    },
  });
  const orgSettingsUnavailable = orgSettingsQuery?.unavailable ?? false;
  const kv = useMemo(() => orgSettingsQuery?.map ?? {}, [orgSettingsQuery]);

  // Helper to persist non-secret keys to org_settings (best-effort) + organizations.settings
  async function persistSettings(
    settingsPatch: Record<string, unknown>,
    kvPairs: { key: string; value: string }[],
    successMsg: string
  ) {
    const nextSettings = { ...(org.settings ?? {}), ...settingsPatch };
    const { error } = await supabase.from("organizations").update({ settings: nextSettings }).eq("id", org.id);
    if (error) {
      toast.error("Erro ao salvar configurações (somente admins)");
      return;
    }

    if (!orgSettingsUnavailable && kvPairs.length > 0) {
      const rows = kvPairs.map((p) => ({
        org_id: org.id,
        key: p.key,
        value: p.value,
        is_secret: false,
        updated_at: new Date().toISOString(),
      }));
      const { error: kvErr } = await supabase
        .from("org_settings")
        .upsert(rows, { onConflict: "org_id,key" });
      if (kvErr) {
        toast.warning("Salvo em organizations.settings; org_settings indisponível no banco remoto.");
        router.refresh();
        return;
      }
      qc.invalidateQueries({ queryKey: ["cfg-org-settings", org.id] });
    }

    toast.success(successMsg);
    router.refresh();
  }

  // ---------- Organização ----------
  const [orgForm, setOrgForm] = useState({
    name: org.name ?? "",
    contactLabel: org.contactLabel ?? "Paciente",
    logoUrl: org.logoUrl ?? "",
  });

  async function saveOrg() {
    const { error } = await supabase
      .from("organizations")
      .update({
        name: orgForm.name.trim() || null,
        contact_label: orgForm.contactLabel.trim() || null,
        logo_url: orgForm.logoUrl.trim() || null,
      })
      .eq("id", org.id);
    if (error) toast.error("Erro ao salvar (só admins podem alterar)");
    else { toast.success("Organização atualizada"); router.refresh(); }
  }

  // ---------- Etapas do funil ----------
  const { data: stages } = useQuery({
    queryKey: ["cfg-stages"],
    queryFn: async () => {
      const { data } = await supabase.from("pipeline_stages").select("id,name,position,color").order("position");
      return (data ?? []) as Stage[];
    },
  });
  const [newStage, setNewStage] = useState("");
  const refreshStages = () => qc.invalidateQueries({ queryKey: ["cfg-stages"] });

  async function renameStage(s: Stage, name: string) {
    if (!name.trim() || name === s.name) return;
    const { error } = await supabase.from("pipeline_stages").update({ name: name.trim() }).eq("id", s.id);
    if (error) toast.error("Erro ao renomear");
    else { toast.success("Etapa renomeada"); refreshStages(); }
  }
  async function recolorStage(s: Stage, color: string) {
    const { error } = await supabase.from("pipeline_stages").update({ color }).eq("id", s.id);
    if (error) toast.error("Erro ao alterar cor");
    else refreshStages();
  }
  async function moveStage(s: Stage, dir: -1 | 1) {
    const list = stages ?? [];
    const idx = list.findIndex((x) => x.id === s.id);
    const other = list[idx + dir];
    if (!other) return;
    await supabase.from("pipeline_stages").update({ position: other.position }).eq("id", s.id);
    await supabase.from("pipeline_stages").update({ position: s.position }).eq("id", other.id);
    refreshStages();
  }
  async function addStage() {
    const name = newStage.trim();
    if (!name) return;
    const maxPos = Math.max(0, ...(stages ?? []).map((s) => s.position));
    const { error } = await supabase
      .from("pipeline_stages")
      .insert({ name, position: maxPos + 1, color: STAGE_FALLBACK_COLORS[(stages ?? []).length % STAGE_FALLBACK_COLORS.length], org_id: org.id });
    if (error) toast.error("Erro ao criar etapa");
    else { toast.success("Etapa criada"); setNewStage(""); refreshStages(); }
  }
  async function deleteStage(s: Stage) {
    if (!confirm(`Excluir a etapa "${s.name}"? Os cards que estiverem nela voltam para a primeira etapa do funil.`)) return;
    const { error } = await supabase.from("pipeline_stages").delete().eq("id", s.id);
    if (error) toast.error("Erro ao excluir etapa");
    else { toast.success("Etapa excluída"); refreshStages(); }
  }

  // ---------- Regra do funil (CRC/Layla) ----------
  const ff = ((orgSettingsJson.funnel_filter as FunnelFilter) ?? {}) as FunnelFilter;
  const [ruleForm, setRuleForm] = useState({
    includeApi: ff.include_api ?? true,
    creators: (ff.creator_ids ?? []).join(", "),
    categories: (ff.categories ?? []).join(", "),
  });

  async function saveRule() {
    const funnel_filter = {
      include_api: ruleForm.includeApi,
      creator_ids: ruleForm.creators.split(",").map((s) => s.trim()).filter(Boolean),
      categories: ruleForm.categories.split(",").map((s) => s.trim()).filter(Boolean),
    };
    const settings = { ...(org.settings ?? {}), funnel_filter };
    const { error } = await supabase.from("organizations").update({ settings }).eq("id", org.id);
    if (error) toast.error("Erro ao salvar regra (só admins)");
    else { toast.success("Regra do funil salva — vale a partir do próximo sync"); router.refresh(); }
  }

  // ---------- Card 1: Agenda & Clinicorp por Clínica ----------
  const [agendaDraft, setAgendaDraft] = useState<
    Partial<{
      standaloneAgenda: boolean;
      clinicorpUrl: string;
      clinicorpSubscriber: string;
      clinicorpCodeLink: string;
      clinicorpBusinessId: string;
      clinicorpProfessionalId: string;
      clinicorpAuth: string;
      compareceuIds: string;
      faltouIds: string;
    }>
  >({});

  const agendaForm = {
    standaloneAgenda:
      agendaDraft.standaloneAgenda ??
      (kv.standalone_agenda ? kv.standalone_agenda === "true" : Boolean(orgSettingsJson.standalone_agenda)),
    clinicorpUrl:
      agendaDraft.clinicorpUrl ?? kv.clinicorp_url ?? String(orgSettingsJson.clinicorp_url ?? ""),
    clinicorpSubscriber:
      agendaDraft.clinicorpSubscriber ??
      kv.clinicorp_subscriber ??
      String(orgSettingsJson.clinicorp_subscriber ?? ""),
    clinicorpCodeLink:
      agendaDraft.clinicorpCodeLink ??
      kv.clinicorp_code_link ??
      String(orgSettingsJson.clinicorp_code_link ?? ""),
    clinicorpBusinessId:
      agendaDraft.clinicorpBusinessId ??
      kv.clinicorp_business_id ??
      String(orgSettingsJson.clinicorp_business_id ?? ""),
    clinicorpProfessionalId:
      agendaDraft.clinicorpProfessionalId ??
      kv.clinicorp_professional_id ??
      String(orgSettingsJson.clinicorp_professional_id ?? ""),
    clinicorpAuth: agendaDraft.clinicorpAuth ?? String(orgSettingsJson.clinicorp_auth ?? ""),
    compareceuIds:
      agendaDraft.compareceuIds ??
      kv.compareceu_ids ??
      (Array.isArray(orgSettingsJson.compareceu_ids)
        ? (orgSettingsJson.compareceu_ids as string[]).join(", ")
        : String(orgSettingsJson.compareceu_ids ?? DEFAULT_COMPARECEU_IDS)),
    faltouIds:
      agendaDraft.faltouIds ??
      kv.faltou_ids ??
      (Array.isArray(orgSettingsJson.faltou_ids)
        ? (orgSettingsJson.faltou_ids as string[]).join(", ")
        : String(orgSettingsJson.faltou_ids ?? DEFAULT_FALTOU_IDS)),
  };
  const setAgendaForm = (next: typeof agendaForm) => setAgendaDraft(next);

  // ---------- Card 2: PIX, Google Reviews, Alertas & Meta CAPI ----------
  const [opsDraft, setOpsDraft] = useState<
    Partial<{
      pixKey: string;
      pixDefaultDeposit: string;
      googleReviewUrl: string;
      alertPhone: string;
      metaPixelId: string;
      metaCapiToken: string;
      lgpdOptOutMessage: string;
    }>
  >({});

  const opsForm = {
    pixKey: opsDraft.pixKey ?? kv.pix_key ?? String(orgSettingsJson.pix_key ?? ""),
    pixDefaultDeposit:
      opsDraft.pixDefaultDeposit ??
      kv.pix_default_deposit ??
      String(orgSettingsJson.pix_default_deposit ?? "150"),
    googleReviewUrl:
      opsDraft.googleReviewUrl ??
      kv.google_review_url ??
      String(orgSettingsJson.google_review_url ?? ""),
    alertPhone:
      opsDraft.alertPhone ?? kv.alert_phone ?? String(orgSettingsJson.alert_phone ?? ""),
    metaPixelId:
      opsDraft.metaPixelId ?? kv.meta_pixel_id ?? String(orgSettingsJson.meta_pixel_id ?? ""),
    metaCapiToken: opsDraft.metaCapiToken ?? String(orgSettingsJson.meta_capi_token ?? ""),
    lgpdOptOutMessage:
      opsDraft.lgpdOptOutMessage ??
      kv.lgpd_opt_out_message ??
      String(orgSettingsJson.lgpd_opt_out_message ?? DEFAULT_LGPD_OPT_OUT_MSG),
  };
  const setOpsForm = (next: typeof opsForm) => setOpsDraft(next);

  async function saveAgendaClinicorp() {
    const compareceuList = agendaForm.compareceuIds.split(",").map((s) => s.trim()).filter(Boolean);
    const faltouList = agendaForm.faltouIds.split(",").map((s) => s.trim()).filter(Boolean);

    const patch: Record<string, unknown> = {
      standalone_agenda: agendaForm.standaloneAgenda,
      clinicorp_url: agendaForm.clinicorpUrl.trim() || null,
      clinicorp_subscriber: agendaForm.clinicorpSubscriber.trim() || null,
      clinicorp_code_link: agendaForm.clinicorpCodeLink.trim() || null,
      clinicorp_business_id: agendaForm.clinicorpBusinessId.trim() || null,
      clinicorp_professional_id: agendaForm.clinicorpProfessionalId.trim() || null,
      compareceu_ids: compareceuList,
      faltou_ids: faltouList,
    };
    if (agendaForm.clinicorpAuth.trim()) {
      patch.clinicorp_auth = agendaForm.clinicorpAuth.trim();
    }

    const kvPairs = [
      { key: "standalone_agenda", value: String(agendaForm.standaloneAgenda) },
      { key: "clinicorp_url", value: agendaForm.clinicorpUrl.trim() },
      { key: "clinicorp_subscriber", value: agendaForm.clinicorpSubscriber.trim() },
      { key: "clinicorp_code_link", value: agendaForm.clinicorpCodeLink.trim() },
      { key: "clinicorp_business_id", value: agendaForm.clinicorpBusinessId.trim() },
      { key: "clinicorp_professional_id", value: agendaForm.clinicorpProfessionalId.trim() },
      { key: "compareceu_ids", value: compareceuList.join(",") },
      { key: "faltou_ids", value: faltouList.join(",") },
    ];

    await persistSettings(patch, kvPairs, "Configurações de Agenda & Clinicorp salvas");
  }

  async function saveOpsSettings() {
    const depositNum = Number(String(opsForm.pixDefaultDeposit).replace(",", "."));
    const patch: Record<string, unknown> = {
      pix_key: opsForm.pixKey.trim() || null,
      pix_default_deposit: Number.isFinite(depositNum) && depositNum > 0 ? depositNum : 150,
      google_review_url: opsForm.googleReviewUrl.trim() || null,
      alert_phone: opsForm.alertPhone.replace(/\D/g, "") || null,
      meta_pixel_id: opsForm.metaPixelId.trim() || null,
      lgpd_opt_out_message: opsForm.lgpdOptOutMessage.trim() || DEFAULT_LGPD_OPT_OUT_MSG,
    };
    if (opsForm.metaCapiToken.trim()) {
      patch.meta_capi_token = opsForm.metaCapiToken.trim();
    }

    const kvPairs = [
      { key: "pix_key", value: opsForm.pixKey.trim() },
      { key: "pix_default_deposit", value: String(patch.pix_default_deposit) },
      { key: "google_review_url", value: opsForm.googleReviewUrl.trim() },
      { key: "alert_phone", value: opsForm.alertPhone.replace(/\D/g, "") },
      { key: "meta_pixel_id", value: opsForm.metaPixelId.trim() },
      { key: "lgpd_opt_out_message", value: String(patch.lgpd_opt_out_message) },
    ];

    await persistSettings(patch, kvPairs, "Configurações de PIX, Reviews, Alertas & Meta CAPI salvas");
  }

  // ---------- Equipe ----------
  const { data: members } = useQuery({
    queryKey: ["cfg-members"],
    queryFn: async () => {
      const { data } = await supabase.from("org_members").select("id,user_id,role,display_name,front,is_manager").order("created_at");
      return (data ?? []) as Member[];
    },
  });

  async function renameMember(m: Member, name: string) {
    if (!name.trim() || name === m.display_name) return;
    const { error } = await supabase.from("org_members").update({ display_name: name.trim() }).eq("user_id", m.user_id).eq("org_id", org.id);
    if (error) toast.error("Erro ao renomear (só admins)");
    else { toast.success("Membro atualizado"); qc.invalidateQueries({ queryKey: ["cfg-members"] }); }
  }

  const [savingId, setSavingId] = useState<string | null>(null);
  async function saveMember(m: Member, patch: { front?: Front | null; isManager?: boolean }) {
    setSavingId(m.id);
    try {
      await updateMember(supabase, {
        memberId: m.id, orgId: org.id,
        front: patch.front !== undefined ? patch.front : m.front,
        isManager: patch.isManager ?? m.is_manager,
      });
      toast.success("Membro atualizado");
      await qc.invalidateQueries({ queryKey: ["cfg-members"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Não foi possível atualizar o membro. Tente de novo.");
    } finally { setSavingId(null); }
  }

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [invite, setInvite] = useState<{ email: string; displayName: string; front: Front; isManager: boolean }>({ email: "", displayName: "", front: "recepcao", isManager: false });
  async function submitInvite() {
    setInviting(true);
    try {
      const { invited } = await inviteMember(supabase, invite);
      toast.success(invited ? "Convite enviado por e-mail." : "Membro adicionado. Nenhum e-mail foi enviado, a conta já existia.");
      setInviteOpen(false);
      setInvite({ email: "", displayName: "", front: "recepcao", isManager: false });
      await qc.invalidateQueries({ queryKey: ["cfg-members"] });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Não foi possível adicionar o membro. Tente de novo.");
    } finally { setInviting(false); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      {orgSettingsUnavailable && isAdmin && (
        <Card className="flex flex-row items-start gap-3 border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            Tabela <code className="rounded bg-black/30 px-1 text-xs">org_settings</code> ainda não existe no banco remoto. As alterações continuarão sendo salvas em <code className="rounded bg-black/30 px-1 text-xs">organizations.settings</code>.
          </div>
        </Card>
      )}

      {/* Organização */}
      <Card className="gap-4 p-6">
        <div>
          <div className="font-heading text-base font-bold">Organização</div>
          <div className="text-sm text-muted-foreground">Identidade da clínica no CRM.</div>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Nome</Label>
            <Input value={orgForm.name} onChange={(e) => setOrgForm({ ...orgForm, name: e.target.value })} />
          </div>
          <div className="space-y-1.5">
            <Label>Como chamar o contato</Label>
            <Input value={orgForm.contactLabel} onChange={(e) => setOrgForm({ ...orgForm, contactLabel: e.target.value })} placeholder="Paciente, Lead, Cliente..." />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>URL do logo (opcional)</Label>
            <Input value={orgForm.logoUrl} onChange={(e) => setOrgForm({ ...orgForm, logoUrl: e.target.value })} placeholder="https://..." />
          </div>
        </div>
        <div className="flex justify-end">
          <Button onClick={saveOrg} disabled={!isAdmin} title={isAdmin ? "" : "Somente admins"}>
            <Save className="h-4 w-4" /> Salvar
          </Button>
        </div>
      </Card>

      {/* Agenda & Clinicorp por Clínica */}
      <Card className="gap-4 p-6">
        <div>
          <div className="font-heading text-base font-bold">Agenda & Clinicorp por Clínica</div>
          <div className="text-sm text-muted-foreground">
            Configure credenciais isoladas desta clínica ou ative o modo standalone sem ERP externo.
          </div>
        </div>

        <label className="flex items-center justify-between rounded-lg bg-bg-tertiary p-3">
          <div>
            <div className="text-sm font-medium">Modo Standalone (Agenda própria sem Clinicorp)</div>
            <div className="text-xs text-muted-foreground">
              Opera agendamentos e confirmações diretamente na base interna do CRM.
            </div>
          </div>
          <Switch
            checked={agendaForm.standaloneAgenda}
            onCheckedChange={(v) => setAgendaForm({ ...agendaForm, standaloneAgenda: v })}
          />
        </label>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Clinicorp API URL</Label>
            <Input
              value={agendaForm.clinicorpUrl}
              onChange={(e) => setAgendaForm({ ...agendaForm, clinicorpUrl: e.target.value })}
              placeholder="https://api.clinicorp.com/rest/v1"
              disabled={agendaForm.standaloneAgenda}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Subscriber ID</Label>
            <Input
              value={agendaForm.clinicorpSubscriber}
              onChange={(e) => setAgendaForm({ ...agendaForm, clinicorpSubscriber: e.target.value })}
              placeholder="clinica_subscriber"
              disabled={agendaForm.standaloneAgenda}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Business ID</Label>
            <Input
              value={agendaForm.clinicorpBusinessId}
              onChange={(e) => setAgendaForm({ ...agendaForm, clinicorpBusinessId: e.target.value })}
              placeholder="ID da unidade"
              disabled={agendaForm.standaloneAgenda}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Code Link</Label>
            <Input
              value={agendaForm.clinicorpCodeLink}
              onChange={(e) => setAgendaForm({ ...agendaForm, clinicorpCodeLink: e.target.value })}
              placeholder="code_link"
              disabled={agendaForm.standaloneAgenda}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Professional ID padrão</Label>
            <Input
              value={agendaForm.clinicorpProfessionalId}
              onChange={(e) => setAgendaForm({ ...agendaForm, clinicorpProfessionalId: e.target.value })}
              placeholder="ID do profissional avaliador"
              disabled={agendaForm.standaloneAgenda}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Token / Authorization Clinicorp (opcional)</Label>
            <Input
              type="password"
              value={agendaForm.clinicorpAuth}
              onChange={(e) => setAgendaForm({ ...agendaForm, clinicorpAuth: e.target.value })}
              placeholder="Basic ... ou Bearer ..."
              disabled={agendaForm.standaloneAgenda}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Status IDs — Compareceu (compareceu_ids)</Label>
            <Input
              value={agendaForm.compareceuIds}
              onChange={(e) => setAgendaForm({ ...agendaForm, compareceuIds: e.target.value })}
              placeholder={DEFAULT_COMPARECEU_IDS}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Status IDs — Faltou (faltou_ids)</Label>
            <Input
              value={agendaForm.faltouIds}
              onChange={(e) => setAgendaForm({ ...agendaForm, faltouIds: e.target.value })}
              placeholder={DEFAULT_FALTOU_IDS}
            />
          </div>
        </div>

        <div className="flex justify-end">
          <Button onClick={saveAgendaClinicorp} disabled={!isAdmin} title={isAdmin ? "" : "Somente admins"}>
            <Save className="h-4 w-4" /> Salvar Agenda & Clinicorp
          </Button>
        </div>
      </Card>

      {/* PIX, Google Reviews, Alertas & Meta CAPI */}
      <Card className="gap-4 p-6">
        <div>
          <div className="font-heading text-base font-bold">PIX, Google Reviews, Alertas & Meta CAPI</div>
          <div className="text-sm text-muted-foreground">
            Cobrança de sinal, avaliação pós-consulta, monitoramento e atribuição oficial Meta.
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label>Chave PIX da clínica</Label>
            <Input
              value={opsForm.pixKey}
              onChange={(e) => setOpsForm({ ...opsForm, pixKey: e.target.value })}
              placeholder="CNPJ, e-mail, celular ou chave aleatória"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Valor padrão de sinal (R$)</Label>
            <Input
              type="number"
              min="1"
              step="1"
              value={opsForm.pixDefaultDeposit}
              onChange={(e) => setOpsForm({ ...opsForm, pixDefaultDeposit: e.target.value })}
              placeholder="150"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>URL de avaliação do Google Meu Negócio (google_review_url)</Label>
            <Input
              value={opsForm.googleReviewUrl}
              onChange={(e) => setOpsForm({ ...opsForm, googleReviewUrl: e.target.value })}
              placeholder="https://g.page/r/.../review"
            />
          </div>
          <div className="space-y-1.5">
            <Label>WhatsApp de alertas do Health Monitor (alert_phone)</Label>
            <Input
              value={opsForm.alertPhone}
              onChange={(e) => setOpsForm({ ...opsForm, alertPhone: e.target.value })}
              placeholder="5582999999999"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Meta Pixel / Dataset ID (meta_pixel_id)</Label>
            <Input
              value={opsForm.metaPixelId}
              onChange={(e) => setOpsForm({ ...opsForm, metaPixelId: e.target.value })}
              placeholder="123456789012345"
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label>Meta CAPI Access Token (opcional)</Label>
            <Input
              type="password"
              value={opsForm.metaCapiToken}
              onChange={(e) => setOpsForm({ ...opsForm, metaCapiToken: e.target.value })}
              placeholder="EAA..."
            />
          </div>
        </div>

        <div className="rounded-lg border border-sky-500/25 bg-sky-500/10 p-3.5 text-xs text-sky-200/95">
          <strong>Aviso Meta CAPI & Coexistence API:</strong> O token CAPI também pode ser provisionado como segredo seguro no Supabase Edge (<code className="rounded bg-black/30 px-1">META_CAPI_TOKEN</code> / <code className="rounded bg-black/30 px-1">org_settings</code>). Caso utilize a <strong>WhatsApp Coexistence API</strong> (app no celular + CRM simultâneos), lembre a equipe de abrir o aplicativo <strong>WhatsApp Business no celular pelo menos a cada 10–14 dias</strong> para evitar expiração da sessão espelhada.
        </div>

        <div className="space-y-1.5">
          <Label>Mensagem automática de opt-out LGPD</Label>
          <Textarea
            rows={2}
            value={opsForm.lgpdOptOutMessage}
            onChange={(e) => setOpsForm({ ...opsForm, lgpdOptOutMessage: e.target.value })}
            placeholder={DEFAULT_LGPD_OPT_OUT_MSG}
          />
        </div>

        <div className="flex justify-end">
          <Button onClick={saveOpsSettings} disabled={!isAdmin} title={isAdmin ? "" : "Somente admins"}>
            <Save className="h-4 w-4" /> Salvar Operação & Meta CAPI
          </Button>
        </div>
      </Card>

      {/* Etapas do funil */}
      <Card className="gap-4 p-6">
        <div>
          <div className="font-heading text-base font-bold">Etapas do funil</div>
          <div className="text-sm text-muted-foreground">Renomeie, reordene, mude a cor ou crie novas etapas do kanban.</div>
        </div>
        <div className="space-y-2">
          {(stages ?? []).map((s, i) => (
            <div key={s.id} className="flex items-center gap-2 rounded-lg bg-bg-tertiary p-2.5">
              <input
                type="color"
                defaultValue={s.color ?? "#6366f1"}
                onBlur={(e) => e.target.value !== (s.color ?? "#6366f1") && recolorStage(s, e.target.value)}
                className="h-7 w-8 shrink-0 cursor-pointer rounded border-0 bg-transparent"
                title="Cor da etapa"
              />
              <Input
                defaultValue={s.name}
                onBlur={(e) => renameStage(s, e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                className="h-8"
              />
              <Button variant="ghost" size="icon" disabled={i === 0} onClick={() => moveStage(s, -1)} title="Subir">
                <ArrowUp className="h-4 w-4" />
              </Button>
              <Button variant="ghost" size="icon" disabled={i === (stages ?? []).length - 1} onClick={() => moveStage(s, 1)} title="Descer">
                <ArrowDown className="h-4 w-4" />
              </Button>
              <Button variant="ghost" size="icon" onClick={() => deleteStage(s)} title="Excluir etapa">
                <Trash2 className="h-4 w-4 text-muted-foreground" />
              </Button>
            </div>
          ))}
        </div>
        <div className="flex gap-2">
          <Input
            value={newStage}
            onChange={(e) => setNewStage(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addStage(); } }}
            placeholder="Nova etapa..."
            className="h-9"
          />
          <Button onClick={addStage}><Plus className="h-4 w-4" /> Adicionar</Button>
        </div>
      </Card>

      {/* Regra do funil (CRC) */}
      <Card className="gap-4 p-6">
        <div>
          <div className="font-heading text-base font-bold">Regra do funil (CRC)</div>
          <div className="text-sm text-muted-foreground">
            Define quais agendamentos do Clinicorp contam como funil de marketing (agendamentos/comparecimentos das Metas).
          </div>
        </div>
        <label className="flex items-center justify-between rounded-lg bg-bg-tertiary p-3">
          <div>
            <div className="text-sm font-medium">Contar agendamentos criados via API</div>
            <div className="text-xs text-muted-foreground">O app CRC agenda via API — mantém ligado para contar o trabalho da equipe CRC.</div>
          </div>
          <Switch checked={ruleForm.includeApi} onCheckedChange={(v) => setRuleForm({ ...ruleForm, includeApi: v })} />
        </label>
        <div className="space-y-1.5">
          <Label>IDs dos usuários do Clinicorp que contam (separados por vírgula)</Label>
          <Input value={ruleForm.creators} onChange={(e) => setRuleForm({ ...ruleForm, creators: e.target.value })} placeholder="4895808292913153" />
          <div className="text-xs text-muted-foreground">Hoje: Layla Ventura (4895808292913153).</div>
        </div>
        <div className="space-y-1.5">
          <Label>Categorias de agendamento que contam (separadas por vírgula)</Label>
          <Input value={ruleForm.categories} onChange={(e) => setRuleForm({ ...ruleForm, categories: e.target.value })} placeholder="AVALIAÇÃO MARKETING, Nova avaliação de paciente" />
        </div>
        <div className="flex justify-end">
          <Button onClick={saveRule} disabled={!isAdmin} title={isAdmin ? "" : "Somente admins"}>
            <Save className="h-4 w-4" /> Salvar regra
          </Button>
        </div>
      </Card>

      {/* Equipe */}
      <Card className="gap-4 p-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="font-heading text-base font-bold">Equipe</div>
            <div className="text-sm text-muted-foreground">
              Membros da organização. A fila de cada pessoa segue a frente em que ela atua.
            </div>
          </div>
          {isAdmin && (
            <Button size="sm" onClick={() => setInviteOpen(true)} className="shrink-0">
              <Plus className="h-4 w-4" /> Adicionar membro
            </Button>
          )}
        </div>
        <div className="space-y-2">
          {(members ?? []).map((m) => (
            <div key={m.user_id} className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-bg-tertiary p-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary to-emerald-500 text-[11px] font-bold text-white">
                {(m.display_name ?? "?").slice(0, 2).toUpperCase()}
              </div>
              <Input
                defaultValue={m.display_name ?? ""}
                onBlur={(e) => renameMember(m, e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
                className="h-8 min-w-0 flex-1 basis-40"
                disabled={!isAdmin}
              />
              <Badge variant={m.role === "admin" ? "default" : "secondary"}>{m.role ?? "membro"}</Badge>
              {isAdmin ? (
                <>
                  <Select
                    value={m.front ?? NO_FRONT}
                    onValueChange={(v) => saveMember(m, { front: v === NO_FRONT ? null : (v as Front) })}
                    disabled={savingId === m.id}
                  >
                    <SelectTrigger className="h-8 w-[130px]" aria-label={`Frente de ${m.display_name ?? "membro"}`}>
                      <SelectValue>{frontLabel(m.front)}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NO_FRONT}>Sem frente</SelectItem>
                      {FRONTS.map((f) => <SelectItem key={f.key} value={f.key}>{f.label}</SelectItem>)}
                    </SelectContent>
                  </Select>
                  <label className="flex items-center gap-2 text-sm">
                    <Switch checked={m.is_manager} onCheckedChange={(v) => saveMember(m, { isManager: v })} disabled={savingId === m.id} />
                    Gestor
                  </label>
                </>
              ) : (
                <span className="text-sm text-muted-foreground">{frontLabel(m.front)}{m.is_manager ? " · Gestor" : ""}</span>
              )}
            </div>
          ))}
        </div>
      </Card>

      {isAdmin && (
        <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
          <DialogContent>
            <DialogHeader><DialogTitle className="font-heading">Adicionar membro</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="inv-email">E-mail</Label>
                <Input id="inv-email" type="email" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="inv-name">Nome</Label>
                <Input id="inv-name" value={invite.displayName} maxLength={80} onChange={(e) => setInvite({ ...invite, displayName: e.target.value })} />
              </div>
              <div className="space-y-1.5">
                <Label>Frente</Label>
                <Select value={invite.front} onValueChange={(v) => setInvite({ ...invite, front: (v ?? "recepcao") as Front })}>
                  <SelectTrigger className="w-full"><SelectValue>{frontLabel(invite.front)}</SelectValue></SelectTrigger>
                  <SelectContent>
                    {FRONTS.map((f) => <SelectItem key={f.key} value={f.key}>{f.label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={invite.isManager} onCheckedChange={(v) => setInvite({ ...invite, isManager: v })} />
                Gestor
              </label>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setInviteOpen(false)} disabled={inviting}>Cancelar</Button>
              <Button onClick={submitInvite} disabled={inviting}>{inviting ? "Enviando..." : "Enviar convite"}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
