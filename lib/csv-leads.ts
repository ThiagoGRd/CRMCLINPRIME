// Parser puro de CSV para importação em lote de leads/campanhas.

export type ParsedCsvLead = {
  name: string;
  phone: string | null;
  email: string | null;
  source: string | null;
  utm_campaign: string | null;
  treatment_interest: string | null;
};

export type CsvParseResult = {
  leads: ParsedCsvLead[];
  skipped: number;
  totalRows: number;
  delimiter: "," | ";";
};

function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, "_");
}

export function detectCsvDelimiter(headerLine: string): "," | ";" {
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === ",") commas++;
      else if (ch === ";") semis++;
    }
  }
  return semis > commas ? ";" : ",";
}

export function parseCsvLine(line: string, delimiter: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

const FIELD_ALIASES: Record<keyof ParsedCsvLead, string[]> = {
  name: ["nome", "name", "paciente", "lead", "cliente", "nome_completo", "full_name"],
  phone: ["telefone", "phone", "whatsapp", "celular", "fone", "tel", "numero", "mobile"],
  email: ["email", "e_mail", "mail"],
  source: ["origem", "source", "canal", "fonte", "utm_source"],
  utm_campaign: ["utm_campaign", "campanha", "campaign"],
  treatment_interest: ["interesse", "treatment_interest", "tratamento", "procedimento", "servico", "interest"],
};

function findColumnIndex(headers: string[], aliases: string[]): number {
  for (const alias of aliases) {
    const idx = headers.indexOf(alias);
    if (idx !== -1) return idx;
  }
  return -1;
}

export function parseLeadsCsv(rawText: string): CsvParseResult {
  const clean = rawText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = clean.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { leads: [], skipped: 0, totalRows: 0, delimiter: "," };
  }

  const delimiter = detectCsvDelimiter(lines[0]);
  const headers = parseCsvLine(lines[0], delimiter).map(normalizeHeader);

  const idxName = findColumnIndex(headers, FIELD_ALIASES.name);
  const idxPhone = findColumnIndex(headers, FIELD_ALIASES.phone);
  const idxEmail = findColumnIndex(headers, FIELD_ALIASES.email);
  const idxSource = findColumnIndex(headers, FIELD_ALIASES.source);
  const idxCampaign = findColumnIndex(headers, FIELD_ALIASES.utm_campaign);
  const idxInterest = findColumnIndex(headers, FIELD_ALIASES.treatment_interest);

  const leads: ParsedCsvLead[] = [];
  let skipped = 0;
  const dataLines = lines.slice(1);

  for (const line of dataLines) {
    const cols = parseCsvLine(line, delimiter);
    const name = idxName >= 0 ? (cols[idxName] ?? "").trim() : "";
    if (!name) {
      skipped++;
      continue;
    }
    const rawPhone = idxPhone >= 0 ? (cols[idxPhone] ?? "").replace(/\D/g, "") : "";
    const email = idxEmail >= 0 ? (cols[idxEmail] ?? "").trim() || null : null;
    const source = idxSource >= 0 ? (cols[idxSource] ?? "").trim() || null : null;
    const utm_campaign = idxCampaign >= 0 ? (cols[idxCampaign] ?? "").trim() || null : null;
    const treatment_interest = idxInterest >= 0 ? (cols[idxInterest] ?? "").trim() || null : null;

    leads.push({
      name,
      phone: rawPhone || null,
      email,
      source,
      utm_campaign,
      treatment_interest,
    });
  }

  return {
    leads,
    skipped,
    totalRows: dataLines.length,
    delimiter,
  };
}
