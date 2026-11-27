import test from "node:test";
import assert from "node:assert/strict";
import {
  API_SCOPES,
  checkRateLimit,
  extractApiKey,
  generateApiKey,
  hasScope,
  hashApiKey,
  isValidApiKeyFormat,
  phoneCanon,
} from "../lib/server/api-auth";
import {
  WEBHOOK_EVENTS,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../lib/server/webhooks";
import { OPENAPI_SPEC, buildOpenApiSpec } from "../lib/api-v1-spec";

test("generateApiKey gera formato cpk_live_<32hex> e hash SHA-256 determinístico", () => {
  const a = generateApiKey();
  const b = generateApiKey();
  assert.match(a.rawKey, /^cpk_live_[0-9a-f]{32}$/);
  assert.match(b.rawKey, /^cpk_live_[0-9a-f]{32}$/);
  assert.notEqual(a.rawKey, b.rawKey);
  assert.equal(a.prefix, a.rawKey.slice(0, 16));
  assert.equal(a.hash.length, 64);
  assert.equal(a.hash, hashApiKey(a.rawKey));
  assert.equal(isValidApiKeyFormat(a.rawKey), true);
  assert.equal(isValidApiKeyFormat("cpk_live_curta"), false);
});

test("extractApiKey extrai de Authorization Bearer e de X-API-Key", () => {
  const { rawKey } = generateApiKey();
  const reqBearer = new Request("https://crm.invalid/api/v1/patients", {
    headers: { Authorization: `Bearer ${rawKey}` },
  });
  assert.equal(extractApiKey(reqBearer), rawKey);

  const reqHeader = new Request("https://crm.invalid/api/v1/patients", {
    headers: { "X-API-Key": rawKey },
  });
  assert.equal(extractApiKey(reqHeader), rawKey);

  const reqNone = new Request("https://crm.invalid/api/v1/patients");
  assert.equal(extractApiKey(reqNone), null);
});

test("hasScope valida escopos exatos, curinga de recurso e curinga global *", () => {
  assert.equal(hasScope(["patients:read"], "patients:read"), true);
  assert.equal(hasScope(["patients:read"], "patients:write"), false);
  assert.equal(hasScope(["patients:*"], "patients:write"), true);
  assert.equal(hasScope(["*"], "webhooks:manage"), true);
  assert.equal(hasScope([], "metrics:read"), false);
  assert.equal(hasScope(["metrics:read"], undefined), true);
  assert.ok(API_SCOPES.includes("webhooks:manage"));
});

test("checkRateLimit aplica limite por minuto por key_id e reseta após a janela", () => {
  const store = new Map<string, { count: number; resetAt: number }>();
  const t0 = 1_700_000_000_000;
  assert.equal(checkRateLimit("k1", 2, t0, store).allowed, true);
  assert.equal(checkRateLimit("k1", 2, t0 + 1000, store).allowed, true);
  const blocked = checkRateLimit("k1", 2, t0 + 2000, store);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  // Outra chave tem bucket independente
  assert.equal(checkRateLimit("k2", 2, t0 + 2000, store).allowed, true);
  // Após 60s reseta a janela
  assert.equal(checkRateLimit("k1", 2, t0 + 61_000, store).allowed, true);
});

test("assinatura HMAC-SHA256 de webhook gera sha256=<hex> e valida integridade", () => {
  const secret = "whsec_segredo_teste_123";
  const body = JSON.stringify({ event: "patient.created", data: { id: "p1" } });
  const sig = signWebhookPayload(secret, body);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(verifyWebhookSignature(secret, body, sig), true);
  assert.equal(verifyWebhookSignature(secret, body + " ", sig), false);
  assert.equal(verifyWebhookSignature("outro_segredo", body, sig), false);
  assert.equal(verifyWebhookSignature(secret, body, null), false);
  assert.equal(WEBHOOK_EVENTS.includes("payment.confirmed"), true);
});

test("phoneCanon normaliza DDD + 8 últimos dígitos", () => {
  assert.equal(phoneCanon("+55 (82) 99121-2108"), "8291212108");
  assert.equal(phoneCanon("8291212108"), "8291212108");
  assert.equal(phoneCanon("12345"), null);
});

test("especificação OpenAPI 3.1 cobre endpoints, esquemas de segurança e eventos", () => {
  assert.equal(OPENAPI_SPEC.openapi, "3.1.0");
  assert.ok(OPENAPI_SPEC.components.securitySchemes.bearerAuth);
  assert.ok(OPENAPI_SPEC.components.securitySchemes.apiKeyAuth);
  for (const route of [
    "/openapi",
    "/patients",
    "/patients/{id}",
    "/deals",
    "/deals/{id}",
    "/messages",
    "/appointments",
    "/appointments/{id}",
    "/metrics",
    "/webhooks",
    "/payments/pix-webhook",
  ]) {
    assert.ok(route in OPENAPI_SPEC.paths, `path ausente no OpenAPI: ${route}`);
  }
  const custom = buildOpenApiSpec("https://clinica.example.com/api/v1");
  assert.equal(custom.servers[0].url, "https://clinica.example.com/api/v1");
  assert.equal(OPENAPI_SPEC["x-webhook-events"].length, WEBHOOK_EVENTS.length);
});
