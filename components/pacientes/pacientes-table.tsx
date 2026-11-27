"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { CC_BADGE } from "@/lib/funil";
import { formatPhoneDisplay, formatDateBR } from "@/lib/format";
import { parseLeadsCsv, type CsvParseResult } from "@/lib/csv-leads";
import { isMissingDbResourceError } from "@/lib/ui-helpers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { MessageSquare, Pencil, Plus, Search, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { PatientPanel } from "./patient-panel";

const PAGE_SIZE = 40;
const BASE_SELECT = "id,name,phone,email,treatment_interest,treatment_value,source,channel,tags,created_at,clinicorp_status";
const EXTENDED_SELECT = `${BASE_SELECT},utm_campaign`;

type Row = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  treatment_interest: string | null;
  treatment_value: number | null;
  source: string | null;
  utm_campaign?: string | null;
  channel: string | null;
  tags: string[] | null;
  created_at: string | null;
  clinicorp_status: string | null;
};

type FormState = {
  id?: string;
  name: string;
  phone: string;
  email: string;
  treatment_interest: string;
  treatment_value: string;
  source: string;
  utm_campaign: string;
};

const EMPTY: FormState = {
  name: "",
  phone: "",
  email: "",
  treatment_interest: "",
  treatment_value: "",
  source: "manual",
  utm_campaign: "",
};

export function PacientesTable() {
  const org = useOrg();
  const router = useRouter();
  const qc = useQueryClient();
  const searchParams = useSearchParams();
  const [panelId, setPanelId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [origem, setOrigem] = useState("all");
  const [page, setPage] = useState(0);
  const [form, setForm] = useState<FormState | null>(null);

  const [csvOpen, setCsvOpen] = useState(false);
  const [csvParsed, setCsvParsed] = useState<CsvParseResult | null>(null);
  const [csvDefaultSource, setCsvDefaultSource] = useState("csv");
  const [csvDefaultCampaign, setCsvDefaultCampaign] = useState("");
  const [csvBusy, setCsvBusy] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => { setDebounced(search); setPage(0); }, 350);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    if (searchParams.get("novo") === "1") {
      queueMicrotask(() => { if (!cancelled) setForm({ ...EMPTY }); });
    }
    const editar = searchParams.get("editar");
    if (editar) {
      (async () => {
        const supabase = createClient();
        let res = await supabase
          .from("patients")
          .select("id,name,phone,email,treatment_interest,treatment_value,source,utm_campaign")
          .eq("id", editar)
          .maybeSingle();
        if (res.error && isMissingDbResourceError(res.error)) {
          res = await supabase
            .from("patients")
            .select("id,name,phone,email,treatment_interest,treatment_value,source")
            .eq("id", editar)
            .maybeSingle();
        }
        const data = res.data as Partial<Row> | null;
        if (!cancelled && data?.id) {
          setForm({
            id: data.id,
            name: data.name ?? "",
            phone: data.phone ?? "",
            email: data.email ?? "",
            treatment_interest: data.treatment_interest ?? "",
            treatment_value: data.treatment_value ? String(data.treatment_value) : "",
            source: data.source ?? "",
            utm_campaign: data.utm_campaign ?? "",
          });
        }
      })();
    }
    return () => { cancelled = true; };
  }, [searchParams]);

  // origens distintas pro filtro
  const { data: origens } = useQuery({
    queryKey: ["patient-sources"],
    queryFn: async () => {
      const { data } = await createClient().from("patients").select("source").not("source", "is", null).limit(1000);
      return Array.from(new Set((data ?? []).map((r) => r.source as string))).sort();
    },
  });

  const queryKey = useMemo(() => ["patients", debounced, origem, page], [debounced, origem, page]);
  const { data, isLoading } = useQuery({
    queryKey,
    queryFn: async () => {
      const supabase = createClient();
      const buildQuery = (columns: string) => {
        let q = supabase
          .from("patients")
          .select(columns, { count: "exact" })
          .order("created_at", { ascending: false })
          .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1);
        if (debounced.trim()) {
          // dentro de .or() o coringa do PostgREST é "*", não "%"
          const s = debounced.replace(/[*(),]/g, "").trim();
          q = q.or(`name.ilike.*${s}*,phone.ilike.*${s}*`);
        }
        if (origem !== "all") q = q.eq("source", origem);
        return q;
      };

      let res = await buildQuery(EXTENDED_SELECT);
      if (res.error && isMissingDbResourceError(res.error)) {
        res = await buildQuery(BASE_SELECT);
      }
      if (res.error) throw res.error;
      return { rows: (res.data ?? []) as unknown as Row[], count: res.count ?? 0 };
    },
  });

  const rows = data?.rows ?? [];
  const total = data?.count ?? 0;
  const maxPage = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);

  async function removePatient(r: Row) {
    if (!confirm(`Excluir o paciente "${r.name}"? Isso remove o cadastro e o card do funil.`)) return;
    const { error } = await createClient().from("patients").delete().eq("id", r.id);
    if (error) { toast.error("Erro ao excluir", { description: error.message }); return; }
    toast.success("Paciente excluído");
    qc.invalidateQueries({ queryKey: ["patients"] });
  }

  async function save() {
    if (!form) return;
    if (!form.name.trim()) { toast.error("Informe o nome"); return; }
    const supabase = createClient();
    const basePayload = {
      name: form.name.trim(),
      phone: form.phone.replace(/\D/g, "") || null,
      email: form.email.trim() || null,
      treatment_interest: form.treatment_interest.trim() || null,
      treatment_value: form.treatment_value ? Number(form.treatment_value) : null,
      source: form.source.trim() || "manual",
    };
    const fullPayload = {
      ...basePayload,
      utm_campaign: form.utm_campaign.trim() || null,
    };

    try {
      if (form.id) {
        let { error } = await supabase.from("patients").update(fullPayload).eq("id", form.id);
        if (error && isMissingDbResourceError(error)) {
          ({ error } = await supabase.from("patients").update(basePayload).eq("id", form.id));
        }
        if (error) throw error;
        toast.success("Paciente atualizado");
      } else {
        let { error } = await supabase
          .from("patients")
          .insert({ ...fullPayload, org_id: org.id, channel: "manual" });
        if (error && isMissingDbResourceError(error)) {
          ({ error } = await supabase
            .from("patients")
            .insert({ ...basePayload, org_id: org.id, channel: "manual" }));
        }
        if (error) throw error;
        toast.success("Paciente cadastrado");
      }
      setForm(null);
      qc.invalidateQueries({ queryKey: ["patients"] });
      qc.invalidateQueries({ queryKey: ["patient-sources"] });
    } catch (e) {
      toast.error("Erro ao salvar", { description: String((e as Error).message) });
    }
  }

  async function handleCsvFile(file: File | null) {
    if (!file) return;
    try {
      const content = await file.text();
      const parsed = parseLeadsCsv(content);
      setCsvParsed(parsed);
      if (parsed.leads.length === 0) {
        toast.error("Nenhum lead válido encontrado. Verifique se existe coluna 'nome'.");
      }
    } catch {
      toast.error("Não foi possível ler o arquivo CSV");
    }
  }

  async function importCsvLeads() {
    if (!csvParsed || csvParsed.leads.length === 0) return;
    setCsvBusy(true);
    const supabase = createClient();
    try {
      const rowsFull = csvParsed.leads.map((l) => ({
        org_id: org.id,
        name: l.name,
        phone: l.phone,
        email: l.email,
        source: l.source || csvDefaultSource.trim() || "csv",
        utm_campaign: l.utm_campaign || csvDefaultCampaign.trim() || null,
        treatment_interest: l.treatment_interest,
        channel: "import",
      }));

      let omitUtm = false;
      for (let i = 0; i < rowsFull.length; i += 100) {
        const chunk = rowsFull.slice(i, i + 100);
        const stripUtm = (items: typeof chunk) =>
          items.map((item) => ({
            org_id: item.org_id,
            name: item.name,
            phone: item.phone,
            email: item.email,
            source: item.source,
            treatment_interest: item.treatment_interest,
            channel: item.channel,
          }));
        const payload = omitUtm ? stripUtm(chunk) : chunk;
        let { error } = await supabase.from("patients").insert(payload);
        if (error && !omitUtm && isMissingDbResourceError(error)) {
          omitUtm = true;
          ({ error } = await supabase.from("patients").insert(stripUtm(chunk)));
        }
        if (error) throw error;
      }

      toast.success(`${rowsFull.length} lead(s) importado(s) com sucesso!`);
      setCsvOpen(false);
      setCsvParsed(null);
      qc.invalidateQueries({ queryKey: ["patients"] });
      qc.invalidateQueries({ queryKey: ["patient-sources"] });
    } catch (e) {
      toast.error("Erro ao importar CSV", { description: String((e as Error).message) });
    } finally {
      setCsvBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="relative w-full max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar por nome ou telefone..."
            className="pl-9"
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Select value={origem} onValueChange={(v) => { setOrigem(v ?? "all"); setPage(0); }}>
            <SelectTrigger className="w-[160px]">
              <SelectValue>{origem === "all" ? "Todas as origens" : origem}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as origens</SelectItem>
              {(origens ?? []).map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="text-sm text-muted-foreground">{total} pacientes</span>
          <Button variant="outline" onClick={() => { setCsvParsed(null); setCsvOpen(true); }}>
            <Upload className="h-4 w-4" /> Importar CSV
          </Button>
          <Button onClick={() => setForm({ ...EMPTY })}>
            <Plus className="h-4 w-4" /> Cadastrar
          </Button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-white/[0.08] bg-card/95 shadow-[0_10px_28px_-10px_rgba(0,0,0,0.5)]">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/[0.08] bg-white/[0.02] text-left text-xs tracking-wider text-muted-foreground uppercase">
              <th className="px-4 py-3.5 font-semibold">Paciente</th>
              <th className="px-4 py-3.5 font-semibold">Telefone</th>
              <th className="px-4 py-3.5 font-semibold">Interesse / Origem</th>
              <th className="px-4 py-3.5 font-semibold">Clinicorp</th>
              <th className="px-4 py-3.5 font-semibold">Entrou em</th>
              <th className="px-4 py-3.5 text-right font-semibold">Ações</th>
            </tr>
          </thead>
          <tbody>
            {isLoading && (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">Carregando...</td></tr>
            )}
            {!isLoading && rows.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-muted-foreground">Nenhum paciente encontrado.</td></tr>
            )}
            {rows.map((r) => {
              const cc = r.clinicorp_status ? CC_BADGE[r.clinicorp_status] : null;
              return (
                <tr key={r.id} className="border-b border-white/[0.05] transition-colors last:border-0 hover:bg-white/[0.03]">
                  <td className="px-4 py-3 font-medium text-foreground">
                    <button type="button" className="text-left underline-offset-4 hover:underline" onClick={() => setPanelId(r.id)}>{r.name}</button>
                  </td>
                  <td className="px-4 py-3 tabular-nums text-muted-foreground">{formatPhoneDisplay(r.phone)}</td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center rounded-md border border-white/[0.08] bg-white/[0.04] px-2 py-0.5 text-xs text-muted-foreground">
                        {r.treatment_interest || r.source || "—"}
                      </span>
                      {r.utm_campaign && (
                        <span className="inline-flex items-center rounded-md border border-primary/25 bg-primary/10 px-2 py-0.5 text-[11px] text-primary">
                          {r.utm_campaign}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    {cc ? (
                      <span
                        style={{ background: cc.bg, color: cc.color }}
                        className="inline-flex items-center rounded-md px-2 py-0.5 text-xs font-semibold"
                      >
                        {cc.label}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3 tabular-nums text-muted-foreground">{formatDateBR(r.created_at)}</td>
                  <td className="px-4 py-3">
                    <div className="flex items-center justify-end gap-1.5">
                      <Button
                        variant="success"
                        size="xs"
                        title="Atender no Inbox"
                        onClick={() => router.push(`/inbox?p=${r.id}`)}
                      >
                        <MessageSquare className="h-3.5 w-3.5" /> Atender
                      </Button>
                      <Button
                        variant="outline"
                        size="icon-xs"
                        title="Editar paciente"
                        onClick={() => setForm({
                          id: r.id,
                          name: r.name,
                          phone: r.phone ?? "",
                          email: r.email ?? "",
                          treatment_interest: r.treatment_interest ?? "",
                          treatment_value: r.treatment_value ? String(r.treatment_value) : "",
                          source: r.source ?? "",
                          utm_campaign: r.utm_campaign ?? "",
                        })}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        title="Excluir paciente"
                        className="hover:border-red-500/30 hover:bg-red-500/15 hover:text-red-400"
                        onClick={() => removePatient(r)}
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

      {maxPage > 0 && (
        <div className="flex items-center justify-end gap-3">
          <span className="text-sm text-muted-foreground">Página {page + 1} de {maxPage + 1}</span>
          <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>Anterior</Button>
          <Button variant="outline" size="sm" disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)}>Próxima</Button>
        </div>
      )}

      {/* Modal add/edit */}
      <Dialog open={!!form} onOpenChange={(o) => !o && setForm(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="font-heading">{form?.id ? "Editar Paciente" : "Novo Paciente"}</DialogTitle>
          </DialogHeader>
          {form && (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>Nome</Label>
                <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Ex: Maria Oliveira" />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>WhatsApp</Label>
                  <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="82999999999" />
                </div>
                <div className="space-y-2">
                  <Label>E-mail</Label>
                  <Input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="email@exemplo.com" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Interesse / Tratamento</Label>
                  <Input value={form.treatment_interest} onChange={(e) => setForm({ ...form, treatment_interest: e.target.value })} placeholder="Ex: Implante" />
                </div>
                <div className="space-y-2">
                  <Label>Valor (R$)</Label>
                  <Input type="number" value={form.treatment_value} onChange={(e) => setForm({ ...form, treatment_value: e.target.value })} placeholder="8000" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label>Origem (source)</Label>
                  <Input value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} placeholder="Ex: instagram, google, indicacao" />
                </div>
                <div className="space-y-2">
                  <Label>Campanha (utm_campaign)</Label>
                  <Input value={form.utm_campaign} onChange={(e) => setForm({ ...form, utm_campaign: e.target.value })} placeholder="Ex: implante-novembro" />
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setForm(null)}>Cancelar</Button>
            <Button onClick={save}>Salvar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Modal importar CSV */}
      <Dialog open={csvOpen} onOpenChange={setCsvOpen}>
        <DialogContent className="gap-0 p-0 sm:max-w-xl">
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle className="font-heading">Importar Leads via CSV</DialogTitle>
            <DialogDescription>
              Colunas aceitas: nome, telefone, email, origem, utm_campaign, interesse (separador vírgula ou ponto e vírgula).
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 px-6 py-5">
            <div className="space-y-1.5">
              <Label htmlFor="csv-file">Arquivo CSV</Label>
              <Input
                id="csv-file"
                type="file"
                accept=".csv,text/csv"
                onChange={(e) => void handleCsvFile(e.target.files?.[0] ?? null)}
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <Label htmlFor="csv-default-source">Origem padrão (fallback)</Label>
                <Input
                  id="csv-default-source"
                  value={csvDefaultSource}
                  onChange={(e) => setCsvDefaultSource(e.target.value)}
                  placeholder="csv"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="csv-default-campaign">Campanha padrão (utm_campaign)</Label>
                <Input
                  id="csv-default-campaign"
                  value={csvDefaultCampaign}
                  onChange={(e) => setCsvDefaultCampaign(e.target.value)}
                  placeholder="Ex: black-november"
                />
              </div>
            </div>

            {csvParsed && (
              <div className="space-y-2 rounded-lg border border-white/10 bg-white/[0.02] p-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-foreground">
                    {csvParsed.leads.length} lead(s) pronto(s) para importar
                  </span>
                  {csvParsed.skipped > 0 && (
                    <span className="text-amber-400">{csvParsed.skipped} linha(s) ignorada(s) sem nome</span>
                  )}
                </div>
                {csvParsed.leads.length > 0 && (
                  <div className="max-h-40 overflow-y-auto text-xs">
                    <table className="w-full text-left">
                      <thead className="text-[11px] text-muted-foreground">
                        <tr>
                          <th className="py-1 pr-2">Nome</th>
                          <th className="py-1 pr-2">Telefone</th>
                          <th className="py-1 pr-2">Origem</th>
                          <th className="py-1">Campanha</th>
                        </tr>
                      </thead>
                      <tbody>
                        {csvParsed.leads.slice(0, 5).map((l, idx) => (
                          <tr key={idx} className="border-t border-white/[0.06]">
                            <td className="py-1 pr-2 font-medium">{l.name}</td>
                            <td className="py-1 pr-2 text-muted-foreground">{l.phone ?? "—"}</td>
                            <td className="py-1 pr-2 text-muted-foreground">{l.source || csvDefaultSource || "csv"}</td>
                            <td className="py-1 text-muted-foreground">{l.utm_campaign || csvDefaultCampaign || "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {csvParsed.leads.length > 5 && (
                      <p className="mt-1.5 text-[11px] text-muted-foreground">
                        ... e mais {csvParsed.leads.length - 5} lead(s).
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          <DialogFooter className="border-t border-border px-6 py-4">
            <Button type="button" variant="outline" onClick={() => setCsvOpen(false)}>Cancelar</Button>
            <Button
              type="button"
              disabled={csvBusy || !csvParsed || csvParsed.leads.length === 0}
              onClick={() => void importCsvLeads()}
            >
              {csvBusy ? "Importando..." : `Importar ${csvParsed?.leads.length ?? 0} leads`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <PatientPanel patientId={panelId} onClose={() => setPanelId(null)} />
    </div>
  );
}
