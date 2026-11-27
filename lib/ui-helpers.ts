// Utilitários puros compartilhados pelas telas das Ondas 1–3.

export function isSafeLogoUrl(url?: string | null): string | null {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isLossStageName(stageName?: string | null): boolean {
  const normalized = (stageName ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return normalized.includes("perd") || normalized.includes("reprov");
}

export const AUDIO_PLAYBACK_RATES = [1, 1.5, 2] as const;

export function nextAudioRate(current: number): number {
  const idx = AUDIO_PLAYBACK_RATES.indexOf(current as (typeof AUDIO_PLAYBACK_RATES)[number]);
  return AUDIO_PLAYBACK_RATES[(idx + 1) % AUDIO_PLAYBACK_RATES.length];
}

export function formatInboxTitle(awaitingCount: number, baseTitle = "ClinPrime CRM"): string {
  return awaitingCount > 0 ? `(${awaitingCount}) Conversas · ClinPrime` : baseTitle;
}

export type MetaTemplateItem = {
  id: string;
  name: string;
  category: "UTILIDADE" | "MARKETING";
  description: string;
  body: string;
};

export const META_TEMPLATES: MetaTemplateItem[] = [
  {
    id: "confirmacao_consulta",
    name: "confirmacao_consulta",
    category: "UTILIDADE",
    description: "Confirmar horário agendado (>24h)",
    body: "Olá {{nome}}, tudo bem? Passando para confirmar sua avaliação na clínica. Responda por aqui para confirmarmos seu horário!",
  },
  {
    id: "retorno_orcamento",
    name: "retorno_orcamento",
    category: "MARKETING",
    description: "Retomar orçamento em aberto (>24h)",
    body: "Oi {{nome}}, tudo bem? Ficou alguma dúvida sobre o planejamento que conversamos? Posso verificar as melhores condições e horários para você.",
  },
  {
    id: "reagendamento_falta",
    name: "reagendamento_falta",
    category: "UTILIDADE",
    description: "Resgatar paciente que faltou (>24h)",
    body: "Olá {{nome}}! Sentimos sua falta hoje na clínica. Gostaria de remarcar seu atendimento para um horário mais conveniente esta semana?",
  },
  {
    id: "boas_vindas_clinica",
    name: "boas_vindas_clinica",
    category: "MARKETING",
    description: "Reabertura de contato frio (>24h)",
    body: "Olá {{nome}}! Aqui é da equipe de atendimento da clínica. Ainda tem interesse em agendar sua avaliação? Tenho horários disponíveis esta semana.",
  },
];

export function applyMetaTemplate(body: string, patientName?: string | null): string {
  const firstName = (patientName ?? "").trim().split(/\s+/)[0] || "tudo bem";
  return body.replace(/\{\{\s*(?:nome|1)\s*\}\}/gi, firstName);
}

export function isMissingDbResourceError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; message?: string; details?: string };
  const code = err.code ?? "";
  const msg = `${err.message ?? ""} ${err.details ?? ""}`.toLowerCase();
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    code === "PGRST202" ||
    msg.includes("does not exist") ||
    msg.includes("schema cache") ||
    msg.includes("could not find")
  );
}
