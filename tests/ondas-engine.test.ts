import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractAttribution,
  isOptOutMessage,
  buildMetaCapiPayload,
  evaluateAutomationConditions,
  buildPixCopyPaste,
  crc16Ccitt,
  parseReviewScore,
  signHmacSha256,
} from "../supabase/functions/_shared/ondas.ts";

describe("ondas.ts — extractAttribution", () => {
  it("extrai referral CTWA da Meta (ctwa_clid, source_id, headline)", () => {
    const res = extractAttribution({
      referral: {
        ctwa_clid: "ctwa_abc_123",
        source_id: "120210999888",
        source_type: "ad",
        headline: "Implante Sem Dor",
      },
      text: "Olá, gostaria de agendar uma avaliação",
    });
    assert.equal(res.ctwa_clid, "ctwa_abc_123");
    assert.equal(res.ad_id, "120210999888");
    assert.equal(res.ad_headline, "Implante Sem Dor");
    assert.equal(res.utm_source, "meta_ads");
    assert.equal(res.utm_medium, "ctwa");
  });

  it("extrai UTM, gclid e códigos discretos do texto", () => {
    const res = extractAttribution({
      text: "Oi! Vim pelo anúncio https://clinica.com/?utm_source=instagram&utm_medium=cpc&utm_campaign=botox_nov&gclid=GCLID99 [AD:ad_77]",
    });
    assert.equal(res.utm_source, "instagram");
    assert.equal(res.utm_medium, "cpc");
    assert.equal(res.utm_campaign, "botox_nov");
    assert.equal(res.gclid, "GCLID99");
    assert.equal(res.ad_id, "ad_77");
  });

  it("extrai frase-chave discreta e código (ref: ...)", () => {
    const res = extractAttribution({
      text: "Olá! Vim pelo Instagram (ref: camp-clareamento)",
    });
    assert.equal(res.utm_source, "instagram");
    assert.equal(res.utm_campaign, "camp-clareamento");
  });

  it("lida com entrada vazia sem falhar", () => {
    assert.deepEqual(extractAttribution({}), {
      ctwa_clid: null,
      ad_id: null,
      ad_headline: null,
      utm_source: null,
      utm_medium: null,
      utm_campaign: null,
      gclid: null,
    });
  });
});

describe("ondas.ts — isOptOutMessage", () => {
  it("reconhece comandos de opt-out LGPD ignorando acentos e pontuação", () => {
    for (const msg of ["PARAR", "sair", "Descadastrar!", "STOP", "Não quero", "nao quero mais receber"]) {
      assert.equal(isOptOutMessage(msg), true, `Esperado opt-out para: ${msg}`);
    }
  });

  it("não marca mensagens comuns como opt-out", () => {
    for (const msg of ["Quero agendar", "Vou sair de casa agora e chego aí", "oi", ""]) {
      assert.equal(isOptOutMessage(msg), false, `Não esperado opt-out para: ${msg}`);
    }
  });
});

describe("ondas.ts — buildMetaCapiPayload", () => {
  it("usa business_messaging + whatsapp + ctwa_clid sem hash quando dentro da janela de 7 dias e remove termos clínicos (LGPD)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = await buildMetaCapiPayload({
      eventName: "Purchase",
      eventId: "evt-1",
      eventTime: nowSec,
      ctwaClid: "CTWA_RAW_TOKEN_123",
      ctwaTimestamp: (nowSec - 3 * 86400) * 1000,
      phone: "(82) 99121-2108",
      email: "  Maria@Example.COM ",
      value: 2500,
      currency: "BRL",
      customData: {
        procedure: "Implante Dentário",
        pathology: "Cárie",
        treatment_interest: "Prótese",
        order_id: "ord-42",
      },
    });

    type CapiEvent = {
      action_source?: string;
      messaging_channel?: string;
      event_source_url?: string;
      user_data: {
        ctwa_clid?: string;
        ph?: string[];
        em?: string[];
        fbc?: string;
        fbp?: string;
      };
      custom_data: Record<string, unknown>;
    };

    const events = payload.data as CapiEvent[];
    assert.equal(events.length, 1);
    const ev = events[0];
    assert.equal(ev.action_source, "business_messaging");
    assert.equal(ev.messaging_channel, "whatsapp");
    assert.equal(ev.user_data.ctwa_clid, "CTWA_RAW_TOKEN_123");
    assert.match(ev.user_data.ph?.[0] ?? "", /^[a-f0-9]{64}$/);
    assert.match(ev.user_data.em?.[0] ?? "", /^[a-f0-9]{64}$/);
    assert.equal(ev.custom_data.value, 2500);
    assert.equal(ev.custom_data.currency, "BRL");
    assert.equal(ev.custom_data.order_id, "ord-42");
    assert.equal(ev.custom_data.procedure, undefined);
    assert.equal(ev.custom_data.pathology, undefined);
    assert.equal(ev.custom_data.treatment_interest, undefined);
  });

  it("faz fallback para website + _fbc/_fbp quando ctwa_clid expirou (> 7 dias)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = await buildMetaCapiPayload({
      eventName: "QualifiedLead",
      eventId: "evt-2",
      eventTime: nowSec,
      ctwaClid: "CTWA_OLD",
      ctwaTimestamp: (nowSec - 10 * 86400) * 1000,
      fbc: "fb.1.1700000000.IwAR123",
      fbp: "fb.1.1700000000.99999",
      phone: "82991212108",
      eventSourceUrl: "https://clinprime.shop/agendamento",
    });

    type CapiEventWebsite = {
      action_source?: string;
      messaging_channel?: string;
      event_source_url?: string;
      user_data: {
        ctwa_clid?: string;
        fbc?: string;
        fbp?: string;
      };
    };

    const ev = (payload.data as CapiEventWebsite[])[0];
    assert.equal(ev.action_source, "website");
    assert.equal(ev.messaging_channel, undefined);
    assert.equal(ev.user_data.ctwa_clid, undefined);
    assert.equal(ev.user_data.fbc, "fb.1.1700000000.IwAR123");
    assert.equal(ev.user_data.fbp, "fb.1.1700000000.99999");
    assert.equal(ev.event_source_url, "https://clinprime.shop/agendamento");
  });
});

describe("ondas.ts — evaluateAutomationConditions", () => {
  const ctx = {
    source: "Instagram",
    utm_campaign: "botox_verão",
    treatment_interest: "Harmonização Facial",
    clinicorp_status: "OPEN",
    clinicorp_amount: 3200,
    tags: ["vip", "estetica"],
    text: "Quero saber sobre Botox",
  };

  it("avalia rules estruturadas (equals, contains, gt)", () => {
    assert.equal(
      evaluateAutomationConditions(
        {
          rules: [
            { field: "source", op: "equals", value: "instagram" },
            { field: "treatment_interest", op: "contains", value: "harmonizacao" },
            { field: "clinicorp_amount", op: "gt", value: 2000 },
            { field: "tags", op: "contains", value: "VIP" },
          ],
        },
        ctx,
      ),
      true,
    );

    assert.equal(
      evaluateAutomationConditions(
        {
          rules: [
            { field: "source", op: "equals", value: "Google" },
          ],
        },
        ctx,
      ),
      false,
    );
  });

  it("mantém fallback seguro para conditions.raw", () => {
    assert.equal(evaluateAutomationConditions({ raw: 'origem = "Instagram"' }, ctx), true);
    assert.equal(evaluateAutomationConditions({ raw: "valor > 5000" }, ctx), false);
    assert.equal(evaluateAutomationConditions({ raw: "Botox" }, ctx), true);
    assert.equal(evaluateAutomationConditions(null, ctx), true);
  });
});

describe("ondas.ts — buildPixCopyPaste", () => {
  it("gera BR Code EMV PIX válido com CRC16-CCITT conferido", () => {
    const brCode = buildPixCopyPaste({
      pixKey: "contato@clinprime.com.br",
      merchantName: "ClinPrime Odontologia",
      merchantCity: "Maceió",
      amount: 150.5,
      txid: "SINAL001",
      description: "Sinal consulta",
    });

    assert.ok(brCode.startsWith("000201"));
    assert.ok(brCode.includes("0014br.gov.bcb.pix"));
    assert.ok(brCode.includes("5406150.50"));
    assert.ok(brCode.includes("5802BR"));
    assert.ok(brCode.includes("5921CLINPRIME ODONTOLOGIA"));
    assert.ok(brCode.includes("6006MACEIO"));
    assert.ok(brCode.includes("0508SINAL001"));

    const bodyWithoutCrc = brCode.slice(0, -4);
    const embeddedCrc = brCode.slice(-4);
    assert.ok(bodyWithoutCrc.endsWith("6304"));
    assert.equal(embeddedCrc, crc16Ccitt(bodyWithoutCrc));
  });
});

describe("ondas.ts — parseReviewScore", () => {
  it("reconhece notas válidas de 1 a 5 e ignora falsos positivos", () => {
    assert.equal(parseReviewScore("5"), 5);
    assert.equal(parseReviewScore("Nota 4"), 4);
    assert.equal(parseReviewScore("3/5"), 3);
    assert.equal(parseReviewScore("2 estrelas"), 2);
    assert.equal(parseReviewScore("⭐⭐⭐⭐⭐"), 5);
    assert.equal(parseReviewScore("1️⃣"), 1);

    assert.equal(parseReviewScore("14:00"), null);
    assert.equal(parseReviewScore("25/11"), null);
    assert.equal(parseReviewScore("R$ 500"), null);
    assert.equal(parseReviewScore("10"), null);
  });
});

describe("ondas.ts — signHmacSha256", () => {
  it("gera assinatura HMAC-SHA256 determinística de 64 chars hex", async () => {
    const sig = await signHmacSha256("segredo-teste", '{"ok":true}');
    assert.match(sig, /^[a-f0-9]{64}$/);
    const sig2 = await signHmacSha256("segredo-teste", '{"ok":true}');
    assert.equal(sig, sig2);
  });
});
