// Utilitários puros para geração de payload PIX EMV (BR Code) e CRC16-CCITT.

export type PixPayloadInput = {
  pixKey: string;
  merchantName?: string;
  merchantCity?: string;
  amount?: number;
  txid?: string;
  description?: string;
};

function stripAccents(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function sanitizePixText(value: string, maxLength: number): string {
  const cleaned = stripAccents(value)
    .replace(/[^A-Za-z0-9 .,/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
  return cleaned.slice(0, maxLength).trim();
}

export function sanitizePixTxid(value?: string): string {
  const cleaned = stripAccents(value ?? "")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 25);
  return cleaned || "***";
}

function emvField(id: string, value: string): string {
  const len = String(value.length).padStart(2, "0");
  return `${id}${len}${value}`;
}

/**
 * Calcula CRC16-CCITT (polinômio 0x1021, valor inicial 0xFFFF) conforme padrão EMV PIX.
 */
export function crc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i++) {
    crc ^= (payload.charCodeAt(i) & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

export function buildPixPayload(input: PixPayloadInput): string {
  const key = input.pixKey.trim();
  if (!key) throw new Error("Chave PIX obrigatória");

  const merchantAccountParts = [
    emvField("00", "br.gov.bcb.pix"),
    emvField("01", key.slice(0, 77)),
  ];
  const desc = input.description ? sanitizePixText(input.description, 40) : "";
  if (desc && merchantAccountParts.join("").length + desc.length + 4 <= 99) {
    merchantAccountParts.push(emvField("02", desc));
  }

  const merchantName = sanitizePixText(input.merchantName || "CLINPRIME", 25) || "CLINPRIME";
  const merchantCity = sanitizePixText(input.merchantCity || "BRASIL", 15) || "BRASIL";
  const txid = sanitizePixTxid(input.txid);

  const parts = [
    emvField("00", "01"),
    emvField("26", merchantAccountParts.join("")),
    emvField("52", "0000"),
    emvField("53", "986"),
  ];

  const amount = Number(input.amount ?? 0);
  if (Number.isFinite(amount) && amount > 0) {
    parts.push(emvField("54", amount.toFixed(2)));
  }

  parts.push(
    emvField("58", "BR"),
    emvField("59", merchantName),
    emvField("60", merchantCity),
    emvField("62", emvField("05", txid)),
  );

  const withoutCrc = `${parts.join("")}6304`;
  return `${withoutCrc}${crc16Ccitt(withoutCrc)}`;
}

export function formatPixWhatsappMessage(params: {
  patientName?: string | null;
  amount: number;
  description?: string;
  pixPayload: string;
}): string {
  const firstName = (params.patientName ?? "").trim().split(/\s+/)[0];
  const greeting = firstName ? `Olá, ${firstName}!` : "Olá!";
  const amountBRL = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(Number(params.amount) || 0);
  const desc = params.description?.trim() ? ` referente a *${params.description.trim()}*` : "";
  return [
    `${greeting} Segue o código PIX Copia e Cola${desc} no valor de *${amountBRL}*:`,
    "",
    params.pixPayload,
    "",
    "Assim que realizar o pagamento, por favor me envie o comprovante por aqui para confirmarmos seu horário.",
  ].join("\n");
}
