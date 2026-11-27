// Helpers puros das Ondas 0, 1, 2 e 3 (sem dependência exclusiva de Deno ou Node; testáveis em ambos).

export type AttributionResult = {
  ctwa_clid: string | null;
  ad_id: string | null;
  ad_headline: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  gclid: string | null;
};

export type ReferralInput = {
  ctwa_clid?: unknown;
  ctwaClid?: unknown;
  source_id?: unknown;
  ad_id?: unknown;
  source_type?: unknown;
  source_url?: unknown;
  headline?: unknown;
  ad_headline?: unknown;
  body?: unknown;
  utm_source?: unknown;
  utm_medium?: unknown;
  utm_campaign?: unknown;
  campaign?: unknown;
} | null | undefined;

function nonEmptyStr(v: unknown): string | null {
  if (v == null) return null;
  const s = String(v).trim();
  return s.length > 0 ? s : null;
}

function stripDiacritics(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

/**
 * Extrai atribuição de mídia (Meta CTWA referral + parâmetros UTM/GCLID + códigos/frases-chave discretas no texto).
 */
export function extractAttribution(input: { referral?: ReferralInput; text?: string | null }): AttributionResult {
  const ref = input?.referral && typeof input.referral === "object" ? input.referral : null;
  const rawText = String(input?.text ?? "");

  let ctwa_clid = nonEmptyStr(ref?.ctwa_clid) ?? nonEmptyStr(ref?.ctwaClid);
  let ad_id = nonEmptyStr(ref?.source_id) ?? nonEmptyStr(ref?.ad_id);
  const ad_headline = nonEmptyStr(ref?.headline) ?? nonEmptyStr(ref?.ad_headline) ?? nonEmptyStr(ref?.body);
  let utm_source = nonEmptyStr(ref?.utm_source);
  let utm_medium = nonEmptyStr(ref?.utm_medium);
  let utm_campaign = nonEmptyStr(ref?.utm_campaign) ?? nonEmptyStr(ref?.campaign);
  let gclid: string | null = null;

  // 1. Parâmetros em URL ou formato key=value no texto ou source_url
  const searchBlob = [rawText, nonEmptyStr(ref?.source_url) ?? ""].filter(Boolean).join(" ");
  if (searchBlob) {
    const kvRegex = /(?:^|[?&\s([])(ctwa_clid|ad_id|utm_source|utm_medium|utm_campaign|gclid)=([A-Za-z0-9_.%+-]+)/gi;
    let match: RegExpExecArray | null;
    while ((match = kvRegex.exec(searchBlob)) !== null) {
      const k = match[1].toLowerCase();
      const val = nonEmptyStr(safeDecodeURIComponent(match[2]));
      if (!val) continue;
      if (k === "ctwa_clid" && !ctwa_clid) ctwa_clid = val;
      else if (k === "ad_id" && !ad_id) ad_id = val;
      else if (k === "utm_source" && !utm_source) utm_source = val;
      else if (k === "utm_medium" && !utm_medium) utm_medium = val;
      else if (k === "utm_campaign" && !utm_campaign) utm_campaign = val;
      else if (k === "gclid" && !gclid) gclid = val;
    }

    // Códigos discretos no texto: [CTWA:...], [AD:...], [SRC:...], [UTM:...], [CAMP:...], [GCLID:...], (ref: ...)
    const tagPatterns: Array<[RegExp, (v: string) => void]> = [
      [/\[(?:ctwa|ctwa_clid):([^\]]+)\]/i, (v) => { if (!ctwa_clid) ctwa_clid = v; }],
      [/\[(?:ad|ad_id):([^\]]+)\]/i, (v) => { if (!ad_id) ad_id = v; }],
      [/\[(?:src|utm_source):([^\]]+)\]/i, (v) => { if (!utm_source) utm_source = v; }],
      [/\[(?:med|utm_medium):([^\]]+)\]/i, (v) => { if (!utm_medium) utm_medium = v; }],
      [/\[(?:camp|utm|utm_campaign):([^\]]+)\]/i, (v) => { if (!utm_campaign) utm_campaign = v; }],
      [/\[gclid:([^\]]+)\]/i, (v) => { if (!gclid) gclid = v; }],
      [/(?:\(|\[)?(?:ref|codigo|código):\s*([A-Za-z0-9_.-]{2,64})(?:\)|\])?/i, (v) => { if (!utm_campaign) utm_campaign = v; }],
    ];
    for (const [re, setter] of tagPatterns) {
      const m = rawText.match(re);
      if (m?.[1]) {
        const val = nonEmptyStr(m[1]);
        if (val) setter(val);
      }
    }

    // Frases-chave discretas comuns em mensagens pré-preenchidas de anúncio
    const norm = stripDiacritics(rawText).toLowerCase();
    if (!utm_source) {
      if (/\b(vim pelo instagram|vi no instagram|anuncio do instagram)\b/.test(norm)) utm_source = "instagram";
      else if (/\b(vim pelo facebook|vi no facebook|anuncio do facebook)\b/.test(norm)) utm_source = "facebook";
      else if (/\b(vi no google|vim pelo google|encontrei no google)\b/.test(norm)) utm_source = "google";
    }
    if (!utm_campaign) {
      const phraseMatch = rawText.match(/(?:vim pelo an[uú]ncio(?:\s+de)?|vi o an[uú]ncio(?:\s+de)?)\s+([^.!?\n]{2,60})/i);
      if (phraseMatch?.[1]) {
        const cand = nonEmptyStr(phraseMatch[1]);
        if (cand) utm_campaign = cand;
      }
    }
  }

  // Inferências seguras quando há ctwa_clid ou gclid sem utm_source explícito
  if (ctwa_clid || ref?.source_type === "ad") {
    if (!utm_source) utm_source = "meta_ads";
    if (!utm_medium) utm_medium = "ctwa";
  } else if (gclid) {
    if (!utm_source) utm_source = "google";
    if (!utm_medium) utm_medium = "cpc";
  }

  return { ctwa_clid, ad_id, ad_headline, utm_source, utm_medium, utm_campaign, gclid };
}

/**
 * Detecta solicitação explícita de opt-out LGPD.
 */
export function isOptOutMessage(text: string | null | undefined): boolean {
  const norm = stripDiacritics(String(text ?? ""))
    .toUpperCase()
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return false;

  const exact = new Set([
    "PARAR",
    "SAIR",
    "DESCADASTRAR",
    "DESCADASTRAR ME",
    "STOP",
    "NAO QUERO",
    "NAO QUERO MAIS",
    "NAO QUERO RECEBER",
    "NAO QUERO MAIS RECEBER",
    "CANCELAR RECEBIMENTO",
    "PARAR MENSAGENS",
    "PARAR DE RECEBER",
  ]);
  if (exact.has(norm)) return true;

  return /^(PARAR|SAIR|DESCADASTRAR|STOP|NAO QUERO)(?:\s+(?:MENSAGENS|CONTATO|DE RECEBER|POR FAVOR|OBRIGADO|OBRIGADA|MAIS))+$/.test(
    norm,
  );
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function normalizePhoneForMeta(phone: string): string | null {
  const d = String(phone ?? "").replace(/\D/g, "");
  if (d.length < 10) return null;
  return d.startsWith("55") && d.length >= 12 ? d : `55${d}`;
}

const FORBIDDEN_CLINICAL_KEYS = new Set([
  "procedure",
  "procedimento",
  "pathology",
  "patologia",
  "treatment",
  "treatment_interest",
  "tratamento",
  "diagnosis",
  "diagnostico",
  "condition",
  "condicao",
  "disease",
  "doenca",
  "symptom",
  "sintoma",
  "clinical_notes",
  "notes",
  "observacoes",
  "category",
  "content_name",
  "service_name",
]);

const SAFE_CUSTOM_DATA_KEYS = new Set([
  "value",
  "currency",
  "order_id",
  "num_items",
  "predicted_ltv",
  "status",
  "content_type",
]);

export type MetaCapiInput = {
  eventName: string;
  eventId: string;
  eventTime?: number;
  ctwaClid?: string | null;
  ctwaTimestamp?: string | Date | number | null;
  fbc?: string | null;
  fbp?: string | null;
  phone?: string | null;
  email?: string | null;
  externalId?: string | null;
  pageId?: string | null;
  value?: number | null;
  currency?: string | null;
  eventSourceUrl?: string | null;
  customData?: Record<string, unknown> | null;
  testEventCode?: string | null;
};

/**
 * Monta payload Meta Conversions API (CAPI v25.0).
 * - Usa `business_messaging` + `whatsapp` + `ctwa_clid` (sem hash) quando houver `ctwa_clid` dentro de 7 dias.
 * - Caso contrário usa `website` + `_fbc`/`_fbp`.
 * - Normaliza e aplica SHA-256 (Web Crypto) em telefone/email/external_id.
 * - LGPD: nunca inclui nomes de patologias ou procedimentos clínicos em `custom_data`.
 */
export async function buildMetaCapiPayload(input: MetaCapiInput): Promise<Record<string, unknown>> {
  const eventTime = Number.isFinite(input.eventTime)
    ? Math.floor(Number(input.eventTime))
    : Math.floor(Date.now() / 1000);

  const ctwaClid = nonEmptyStr(input.ctwaClid);
  let withinCtwaWindow = Boolean(ctwaClid);
  if (ctwaClid && input.ctwaTimestamp != null) {
    const tsMs = typeof input.ctwaTimestamp === "number"
      ? (input.ctwaTimestamp < 1e12 ? input.ctwaTimestamp * 1000 : input.ctwaTimestamp)
      : new Date(input.ctwaTimestamp).getTime();
    if (Number.isFinite(tsMs)) {
      const diffMs = eventTime * 1000 - tsMs;
      withinCtwaWindow = diffMs >= -3600_000 && diffMs <= 7 * 24 * 3600 * 1000;
    }
  }

  const useBusinessMessaging = Boolean(ctwaClid && withinCtwaWindow);

  const userData: Record<string, unknown> = {};
  if (input.phone) {
    const normPhone = normalizePhoneForMeta(input.phone);
    if (normPhone) userData.ph = [await sha256Hex(normPhone)];
  }
  if (input.email) {
    const normEmail = String(input.email).trim().toLowerCase();
    if (normEmail) userData.em = [await sha256Hex(normEmail)];
  }
  if (input.externalId) {
    const ext = String(input.externalId).trim();
    if (ext) userData.external_id = [await sha256Hex(ext)];
  }

  if (useBusinessMessaging) {
    userData.ctwa_clid = ctwaClid;
    if (nonEmptyStr(input.pageId)) userData.page_id = nonEmptyStr(input.pageId);
  } else {
    const fbc = nonEmptyStr(input.fbc);
    const fbp = nonEmptyStr(input.fbp);
    if (fbc) userData.fbc = fbc;
    if (fbp) userData.fbp = fbp;
  }

  // LGPD: sanitização estrita de custom_data (somente chaves comerciais seguras)
  const customData: Record<string, unknown> = {};
  if (input.customData && typeof input.customData === "object") {
    for (const [k, v] of Object.entries(input.customData)) {
      const lk = k.toLowerCase();
      if (FORBIDDEN_CLINICAL_KEYS.has(lk)) continue;
      if (!SAFE_CUSTOM_DATA_KEYS.has(lk)) continue;
      if (v !== undefined && v !== null && v !== "") customData[k] = v;
    }
  }
  if (input.value != null && Number.isFinite(Number(input.value))) {
    customData.value = Number(input.value);
    customData.currency = nonEmptyStr(input.currency) ?? nonEmptyStr(customData.currency) ?? "BRL";
  } else if (nonEmptyStr(input.currency) && customData.value != null) {
    customData.currency = nonEmptyStr(input.currency);
  }

  const eventObj: Record<string, unknown> = {
    event_name: input.eventName,
    event_time: eventTime,
    event_id: input.eventId,
    action_source: useBusinessMessaging ? "business_messaging" : "website",
    user_data: userData,
  };

  if (useBusinessMessaging) {
    eventObj.messaging_channel = "whatsapp";
  } else if (nonEmptyStr(input.eventSourceUrl)) {
    eventObj.event_source_url = nonEmptyStr(input.eventSourceUrl);
  }

  if (Object.keys(customData).length > 0) {
    eventObj.custom_data = customData;
  }

  const payload: Record<string, unknown> = { data: [eventObj] };
  if (nonEmptyStr(input.testEventCode)) {
    payload.test_event_code = nonEmptyStr(input.testEventCode);
  }
  return payload;
}

export type AutomationRule = {
  field: string;
  op: string;
  value: unknown;
};

export type AutomationConditions = {
  rules?: AutomationRule[] | null;
  match?: "all" | "any" | string | null;
  raw?: string | null;
} | null | undefined;

const RAW_FIELD_ALIASES: Record<string, string> = {
  origem: "source",
  source: "source",
  campanha: "utm_campaign",
  utm_campaign: "utm_campaign",
  tratamento: "treatment_interest",
  procedimento: "treatment_interest",
  treatment_interest: "treatment_interest",
  status: "clinicorp_status",
  clinicorp_status: "clinicorp_status",
  valor: "clinicorp_amount",
  orcamento: "clinicorp_amount",
  clinicorp_amount: "clinicorp_amount",
  tag: "tags",
  tags: "tags",
  canal: "channel",
  channel: "channel",
  mensagem: "text",
  texto: "text",
  text: "text",
};

function evaluateSingleRule(rule: AutomationRule, context: Record<string, unknown>): boolean {
  const field = String(rule?.field ?? "").trim();
  const op = String(rule?.op ?? "equals").trim().toLowerCase();
  if (!field) return true;

  const actual = context[field];
  const expected = rule.value;

  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    const a = Number(actual);
    const b = Number(expected);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (op === "gt") return a > b;
    if (op === "gte") return a >= b;
    if (op === "lt") return a < b;
    return a <= b;
  }

  const expectedNorm = stripDiacritics(String(expected ?? "")).trim().toLowerCase();

  if (Array.isArray(actual)) {
    const items = actual.map((item) => stripDiacritics(String(item ?? "")).trim().toLowerCase());
    if (op === "equals" || op === "eq") return items.includes(expectedNorm);
    if (op === "not_equals" || op === "neq") return !items.includes(expectedNorm);
    if (op === "contains") return items.some((item) => item.includes(expectedNorm));
    return false;
  }

  const actualNorm = stripDiacritics(String(actual ?? "")).trim().toLowerCase();
  if (op === "equals" || op === "eq" || op === "=") return actualNorm === expectedNorm;
  if (op === "not_equals" || op === "neq" || op === "!=") return actualNorm !== expectedNorm;
  if (op === "contains" || op === "~") return expectedNorm.length > 0 && actualNorm.includes(expectedNorm);
  if (op === "in") {
    const list = Array.isArray(expected)
      ? expected.map((x) => stripDiacritics(String(x)).trim().toLowerCase())
      : expectedNorm.split(",").map((x) => x.trim()).filter(Boolean);
    return list.includes(actualNorm);
  }

  return false;
}

/**
 * Avalia condições estruturadas (`rules: [{ field, op, value }]`) com fallback seguro para `conditions.raw`.
 */
export function evaluateAutomationConditions(
  conditions: AutomationConditions,
  context: Record<string, unknown>,
): boolean {
  if (!conditions || typeof conditions !== "object") return true;

  const rules = Array.isArray(conditions.rules)
    ? conditions.rules.filter((r) => r && typeof r === "object" && r.field)
    : [];

  if (rules.length > 0) {
    const mode = String(conditions.match ?? "all").toLowerCase();
    return mode === "any"
      ? rules.some((r) => evaluateSingleRule(r, context))
      : rules.every((r) => evaluateSingleRule(r, context));
  }

  const raw = nonEmptyStr(conditions.raw);
  if (!raw) return true;

  // Fallback seguro sem eval para expressões simples em conditions.raw
  const expr = raw.match(/^([a-zA-ZÀ-ÿ_]+)\s*(=|==|!=|>=|<=|>|<|~|contem|contém|contains)\s*(.+)$/i);
  if (expr) {
    const rawKey = stripDiacritics(expr[1]).toLowerCase();
    const field = RAW_FIELD_ALIASES[rawKey] ?? expr[1];
    const opTok = stripDiacritics(expr[2]).toLowerCase();
    const opMap: Record<string, string> = {
      "=": "equals",
      "==": "equals",
      "!=": "not_equals",
      ">": "gt",
      ">=": "gte",
      "<": "lt",
      "<=": "lte",
      "~": "contains",
      contem: "contains",
      contains: "contains",
    };
    const val = expr[3].trim().replace(/^["']|["']$/g, "");
    return evaluateSingleRule({ field, op: opMap[opTok] ?? "equals", value: val }, context);
  }

  // Texto livre sem operador: busca nos campos principais de contexto
  const needle = stripDiacritics(raw).toLowerCase();
  const searchable = [
    context.text,
    context.message,
    context.source,
    context.utm_campaign,
    context.treatment_interest,
    context.clinicorp_status,
    Array.isArray(context.tags) ? context.tags.join(" ") : context.tags,
  ]
    .filter((v) => v != null)
    .map((v) => stripDiacritics(String(v)).toLowerCase());

  return searchable.some((s) => s.includes(needle));
}

function tlv(id: string, value: string): string {
  const len = String(value.length).padStart(2, "0");
  return `${id}${len}${value}`;
}

function sanitizePixAscii(value: string, maxLen: number): string {
  return stripDiacritics(value)
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * Calcula CRC16-CCITT (polinômio 0x1021, valor inicial 0xFFFF) padrão EMVCo / BR Code PIX.
 */
export function crc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export type PixCopyPasteInput = {
  pixKey: string;
  merchantName: string;
  merchantCity: string;
  amount?: number | null;
  txid?: string | null;
  description?: string | null;
};

/**
 * Gera payload EMV BR Code PIX (Copia e Cola) válido com CRC16-CCITT.
 */
export function buildPixCopyPaste(input: PixCopyPasteInput): string {
  const key = String(input.pixKey ?? "").trim();
  if (!key) throw new Error("pixKey é obrigatória");

  const name = sanitizePixAscii(input.merchantName || "CLINICA", 25).toUpperCase() || "CLINICA";
  const city = sanitizePixAscii(input.merchantCity || "SAO PAULO", 15).toUpperCase() || "SAO PAULO";

  const rawTxid = stripDiacritics(String(input.txid ?? "")).replace(/[^A-Za-z0-9]/g, "").slice(0, 25);
  const txid = rawTxid || "***";

  let mai = tlv("00", "br.gov.bcb.pix") + tlv("01", key);
  const rawDesc = input.description ? sanitizePixAscii(input.description, 72) : "";
  if (rawDesc) {
    // Tag 26 completa precisa caber em até 99 chars de valor
    const maxDescLen = Math.max(0, 99 - mai.length - 4);
    const desc = rawDesc.slice(0, maxDescLen);
    if (desc) mai += tlv("02", desc);
  }

  const parts: string[] = [
    tlv("00", "01"),
    tlv("26", mai),
    tlv("52", "0000"),
    tlv("53", "986"),
  ];

  const amountNum = input.amount != null ? Number(input.amount) : NaN;
  if (Number.isFinite(amountNum) && amountNum > 0) {
    parts.push(tlv("54", amountNum.toFixed(2)));
  }

  parts.push(tlv("58", "BR"));
  parts.push(tlv("59", name));
  parts.push(tlv("60", city));
  parts.push(tlv("62", tlv("05", txid)));

  const base = parts.join("") + "6304";
  return base + crc16Ccitt(base);
}

/**
 * Interpreta nota de satisfação (1 a 5) em respostas pós-consulta.
 */
export function parseReviewScore(text: string | null | undefined): 1 | 2 | 3 | 4 | 5 | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;

  // Keycap emojis 1️⃣..5️⃣
  const keycapMatch = raw.match(/^([1-5])\uFE0F?\u20E3$/);
  if (keycapMatch) return Number(keycapMatch[1]) as 1 | 2 | 3 | 4 | 5;

  // Contagem de estrelas (⭐)
  const starsOnly = raw.replace(/\s+/g, "");
  if (/^⭐{1,5}$/.test(starsOnly)) {
    return Array.from(starsOnly).length as 1 | 2 | 3 | 4 | 5;
  }

  const norm = stripDiacritics(raw).toLowerCase();

  // Ignora horários (14:00), datas (25/11), valores monetários (R$ 5)
  if (/\b\d{1,2}:\d{2}\b/.test(norm) || /\b\d{1,2}\/\d{2,4}\b/.test(norm) || /r\$\s*\d/.test(norm)) {
    return null;
  }

  // Número exato "1".."5" ou com pontuação leve "5!" / "5."
  const exactNum = norm.match(/^([1-5])[!.\s]*$/);
  if (exactNum) return Number(exactNum[1]) as 1 | 2 | 3 | 4 | 5;

  // Padrões explícitos: "nota 5", "dou 4", "5/5", "4 de 5", "5 estrelas", "4 ⭐"
  const explicit = norm.match(
    /^(?:(?:minha\s+)?nota(?:\s+[eé])?|dou(?:\s+nota)?|avaliacao(?:\s+[eé])?)[:\s-]*([1-5])(?:\s*(?:\/|de)\s*5|\s*estrelas?|\s*pontos?|\s*⭐)?[!.\s]*$/,
  ) ?? norm.match(/^([1-5])\s*(?:\/5|de\s*5|estrelas?|pontos?|⭐)[!.\s]*$/);

  if (explicit) return Number(explicit[1]) as 1 | 2 | 3 | 4 | 5;
  return null;
}

/**
 * Assina payload JSON em HMAC-SHA256 hexadecimal para entregas de crm_webhooks.
 */
export async function signHmacSha256(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}
