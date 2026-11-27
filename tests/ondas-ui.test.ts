import test from "node:test";
import assert from "node:assert/strict";
import { parseLeadsCsv, detectCsvDelimiter, parseCsvLine } from "../lib/csv-leads";
import {
  buildPixPayload,
  crc16Ccitt,
  formatPixWhatsappMessage,
  sanitizePixText,
  sanitizePixTxid,
} from "../lib/pix";
import {
  applyMetaTemplate,
  formatInboxTitle,
  isLossStageName,
  isMissingDbResourceError,
  isSafeLogoUrl,
  nextAudioRate,
} from "../lib/ui-helpers";

test("parseLeadsCsv suporta delimitador vírgula, aspas e BOM", () => {
  const csv = [
    "\uFEFFNome,Telefone,E-mail,Origem,utm_campaign,Interesse",
    '"Maria Silva, Dra.",(82) 99999-1122,maria@clinica.br,instagram,campanha-implante,Implante Total',
    'João Santos,"82 98888-7766",joao@teste.com,google,busca-lentes,"Lentes de ""Porcelana"""',
    ",82999990000,,manual,,Limpeza",
  ].join("\n");

  const res = parseLeadsCsv(csv);
  assert.equal(res.delimiter, ",");
  assert.equal(res.totalRows, 3);
  assert.equal(res.skipped, 1);
  assert.equal(res.leads.length, 2);

  assert.deepEqual(res.leads[0], {
    name: "Maria Silva, Dra.",
    phone: "82999991122",
    email: "maria@clinica.br",
    source: "instagram",
    utm_campaign: "campanha-implante",
    treatment_interest: "Implante Total",
  });
  assert.equal(res.leads[1].treatment_interest, 'Lentes de "Porcelana"');
});

test("parseLeadsCsv detecta ponto e vírgula (padrão Excel PT-BR) e cabeçalhos alternativos", () => {
  const csv = [
    "Paciente;WhatsApp;Campanha;Procedimento;Fonte",
    "Ana Clara;55 (11) 91234-5678;black-odonto;Clareamento;meta_ads",
  ].join("\r\n");

  assert.equal(detectCsvDelimiter("Paciente;WhatsApp;Campanha"), ";");
  assert.deepEqual(parseCsvLine('"a;b";c', ";"), ["a;b", "c"]);

  const res = parseLeadsCsv(csv);
  assert.equal(res.delimiter, ";");
  assert.equal(res.leads.length, 1);
  assert.deepEqual(res.leads[0], {
    name: "Ana Clara",
    phone: "5511912345678",
    email: null,
    source: "meta_ads",
    utm_campaign: "black-odonto",
    treatment_interest: "Clareamento",
  });
});

test("crc16Ccitt calcula vetor padrão EMV 0x29B1 para '123456789'", () => {
  assert.equal(crc16Ccitt("123456789"), "29B1");
});

test("buildPixPayload gera BR Code EMV válido com CRC16 conferindo", () => {
  const payload = buildPixPayload({
    pixKey: "contato@clinprime.com.br",
    merchantName: "Clínica Prime Saúde",
    merchantCity: "Maceió",
    amount: 150.5,
    txid: "CP-123_abc!",
    description: "Sinal Avaliação",
  });

  assert.ok(payload.startsWith("000201"));
  assert.ok(payload.includes("br.gov.bcb.pix"));
  assert.ok(payload.includes("contato@clinprime.com.br"));
  assert.ok(payload.includes("52040000"));
  assert.ok(payload.includes("5303986"));
  assert.ok(payload.includes("5406150.50"));
  assert.ok(payload.includes("5802BR"));
  assert.ok(payload.includes("5919CLINICA PRIME SAUDE"));
  assert.ok(payload.includes("6006MACEIO"));
  assert.ok(payload.includes("0508CP123abc"));

  const bodyWithoutCrc = payload.slice(0, -4);
  const crc = payload.slice(-4);
  assert.ok(bodyWithoutCrc.endsWith("6304"));
  assert.equal(crc, crc16Ccitt(bodyWithoutCrc));
});

test("buildPixPayload omite campo 54 quando valor é zero e valida chave obrigatória", () => {
  const noAmount = buildPixPayload({ pixKey: "12345678900", amount: 0 });
  assert.equal(noAmount.includes("540"), false);
  assert.equal(noAmount.slice(-4), crc16Ccitt(noAmount.slice(0, -4)));

  assert.equal(sanitizePixText("São Paulo - SP!", 10), "SAO PAULO");
  assert.equal(sanitizePixTxid(""), "***");
  assert.throws(() => buildPixPayload({ pixKey: "   " }), /Chave PIX obrigatória/);

  const waText = formatPixWhatsappMessage({
    patientName: "Mariana Costa",
    amount: 200,
    description: "Sinal",
    pixPayload: noAmount,
  });
  assert.match(waText, /Olá, Mariana!/);
  assert.match(waText, /200,00/);
  assert.ok(waText.includes(noAmount));
});

test("utilitários de UI: logo segura, etapa de perda, velocidade de áudio, título, templates e erro DB", () => {
  assert.equal(isSafeLogoUrl("https://cdn.clinprime.shop/logo.png"), "https://cdn.clinprime.shop/logo.png");
  assert.equal(isSafeLogoUrl("/images/logo.png"), "/images/logo.png");
  assert.equal(isSafeLogoUrl("//evil.example/x.png"), null);
  assert.equal(isSafeLogoUrl("javascript:alert(1)"), null);
  assert.equal(isSafeLogoUrl("data:text/html,<script>"), null);

  assert.equal(isLossStageName("Perdido"), true);
  assert.equal(isLossStageName("Orçamento Reprovado"), true);
  assert.equal(isLossStageName("Agendado"), false);

  assert.equal(nextAudioRate(1), 1.5);
  assert.equal(nextAudioRate(1.5), 2);
  assert.equal(nextAudioRate(2), 1);

  assert.equal(formatInboxTitle(3), "(3) Conversas · ClinPrime");
  assert.equal(formatInboxTitle(0), "ClinPrime CRM");

  assert.equal(applyMetaTemplate("Oi {{nome}}, tudo bem?", "Fernanda Lima"), "Oi Fernanda, tudo bem?");
  assert.equal(applyMetaTemplate("Oi {{1}}", null), "Oi tudo bem");

  assert.equal(isMissingDbResourceError({ code: "42703", message: "column does not exist" }), true);
  assert.equal(isMissingDbResourceError({ code: "PGRST205", message: "Could not find the table" }), true);
  assert.equal(isMissingDbResourceError({ code: "23505", message: "duplicate key" }), false);
});
