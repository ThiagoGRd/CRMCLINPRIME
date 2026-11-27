"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { useOrg } from "@/components/org-context";
import { Button } from "@/components/ui/button";
import { ChevronDown, ChevronUp, ClipboardList, Lightbulb, Loader2, Sparkles, X } from "lucide-react";
import { toast } from "sonner";

const QUICK_TIPS = [
  "Ofereça 2 horários específicos para acelerar o agendamento.",
  "Digite / para inserir respostas rápidas da clínica.",
  "Em janela >24h no WhatsApp Cloud, use um Template Meta.",
];

export function CopilotBar({
  patientId,
  patientName,
  maySend,
  onSuggest,
}: {
  patientId: string;
  patientName?: string;
  maySend: boolean;
  onSuggest: (text: string) => void;
}) {
  const org = useOrg();
  const supabase = useMemo(() => createClient(), []);
  const [loadingMode, setLoadingMode] = useState<"inbox_suggest" | "inbox_summary" | null>(null);
  const [summaryState, setSummaryState] = useState<{
    patientId: string;
    text: string;
    collapsed: boolean;
  } | null>(null);

  const activeSummary = summaryState && summaryState.patientId === patientId ? summaryState : null;
  const tip = useMemo(() => {
    let hash = 0;
    for (let i = 0; i < patientId.length; i++) hash = (hash * 31 + patientId.charCodeAt(i)) | 0;
    return QUICK_TIPS[Math.abs(hash) % QUICK_TIPS.length];
  }, [patientId]);

  async function runSofia(mode: "inbox_suggest" | "inbox_summary") {
    if (loadingMode) return;
    setLoadingMode(mode);
    try {
      const label = patientName?.trim() || "o paciente";
      const query =
        mode === "inbox_suggest"
          ? `Sugira uma resposta curta, acolhedora e objetiva para ${label} com foco em agendamento.`
          : `Resuma a conversa atual com ${label}, destacando interesse, objeções e próximo passo.`;

      const { data, error } = await supabase.functions.invoke("dify-proxy", {
        body: {
          mode,
          patient_id: patientId,
          patient_name: patientName,
          org_id: org.id,
          query,
        },
      });
      if (error || data?.error) {
        throw new Error(data?.error ?? error?.message ?? "Falha ao consultar Sofia");
      }

      const content = String(
        (mode === "inbox_suggest" ? data?.suggestion : data?.summary) ?? data?.answer ?? ""
      ).trim();

      if (!content) {
        toast.info("Sofia não retornou conteúdo para esta conversa.");
        return;
      }

      if (mode === "inbox_suggest") {
        onSuggest(content);
        toast.success("Sugestão da Sofia inserida no campo de envio");
      } else {
        setSummaryState({ patientId, text: content, collapsed: false });
      }
    } catch (e) {
      toast.error("Não foi possível consultar a Sofia", {
        description: String((e as Error).message),
      });
    } finally {
      setLoadingMode(null);
    }
  }

  return (
    <div className="border-b border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 sm:px-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!maySend || loadingMode !== null}
          onClick={() => void runSofia("inbox_suggest")}
          title={maySend ? "Sofia gera uma sugestão de resposta para este paciente" : "Selecione um canal conectado para sugerir resposta"}
          className="h-7 gap-1 border-primary/30 bg-primary/10 px-2.5 text-[11px] font-medium text-primary hover:bg-primary/20"
        >
          {loadingMode === "inbox_suggest" ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Sparkles className="h-3 w-3" />
          )}
          ✨ Sugerir resposta
        </Button>

        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={loadingMode !== null}
          onClick={() => void runSofia("inbox_summary")}
          className="h-7 gap-1 border-white/10 bg-white/[0.03] px-2.5 text-[11px] font-medium text-foreground/85 hover:bg-white/[0.08]"
        >
          {loadingMode === "inbox_summary" ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <ClipboardList className="h-3 w-3 text-emerald-400" />
          )}
          📋 Resumir
        </Button>

        <span
          className="ml-auto hidden max-w-[320px] items-center gap-1 truncate rounded-full border border-amber-400/20 bg-amber-400/10 px-2.5 py-0.5 text-[10.5px] text-amber-200/90 md:inline-flex"
          title={tip}
        >
          <Lightbulb className="h-3 w-3 shrink-0 text-amber-400" />
          <span className="truncate">{tip}</span>
        </span>
      </div>

      {activeSummary && (
        <div className="mt-2 rounded-lg border border-primary/25 bg-[#1b1f33] p-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() =>
                setSummaryState((prev) =>
                  prev && prev.patientId === patientId ? { ...prev, collapsed: !prev.collapsed } : prev
                )
              }
              className="flex items-center gap-1.5 font-semibold text-primary outline-none hover:underline"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Resumo da conversa (Sofia)
              {activeSummary.collapsed ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronUp className="h-3.5 w-3.5" />
              )}
            </button>
            <button
              type="button"
              aria-label="Fechar resumo"
              onClick={() => setSummaryState(null)}
              className="rounded p-0.5 text-muted-foreground hover:bg-white/5 hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {!activeSummary.collapsed && (
            <p className="mt-1.5 whitespace-pre-wrap leading-relaxed text-foreground/85">
              {activeSummary.text}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
