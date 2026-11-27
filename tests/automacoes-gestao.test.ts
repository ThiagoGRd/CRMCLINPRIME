import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);

function loadExports<T extends Record<string, unknown>>(relPath: string): T {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText;

  const exports = {} as T;
  const stub = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "__esModule") return true;
        return () => null;
      },
    }
  );

  const wrapper = `(function(exports, module, require) {\n${transpiled}\n})`;
  const fn = vm.runInThisContext(wrapper) as (
    exports: T,
    module: { exports: T },
    require: (name: string) => unknown
  ) => void;
  fn(exports, { exports }, (name: string) => {
    if (name === "react") return require("react");
    if (name === "react/jsx-runtime") return require("react/jsx-runtime");
    return stub;
  });

  return exports;
}

const automacoesMod = loadExports<{
  serializeAutomationConditions: (
    rules: { field: string; op: string; value: string }[],
    rawFallback?: string | null
  ) => { raw: string | null; rules?: { field: string; op: string; value: string }[] };
  parseAutomationConditions: (conditions: unknown) => {
    rules: { field: string; op: string; value: string }[];
    raw: string;
  };
  evaluateAutomationConditions: (
    conditions: unknown,
    context: Record<string, unknown>
  ) => boolean;
}>("../components/automacoes/automacoes-client.tsx");

const dashboardMod = loadExports<{
  computeAverageSlaMinutes: (
    rows: { first_inbound_at?: string | null; first_response_at?: string | null }[]
  ) => { avgMinutes: number | null; count: number };
  formatSlaDuration: (minutes: number | null) => string;
}>("../components/dashboard/dashboard-overview.tsx");

const metasMod = loadExports<{
  aggregateLostReasons: (
    rows: { lost_reason?: string | null; lost_at?: string | null; moved_at?: string | null }[]
  ) => { reason: string; count: number; pct: number }[];
}>("../components/metas/metas-client.tsx");

test("serializa e faz parse de condições estruturadas preservando compatibilidade com raw", () => {
  const serialized = automacoesMod.serializeAutomationConditions([
    { field: "source", op: "equals", value: " Instagram " },
    { field: "utm_campaign", op: "contains", value: "botox" },
    { field: "tags", op: "equals", value: "   " },
  ]);

  assert.equal(serialized.rules?.length, 2);
  assert.deepEqual(serialized.rules, [
    { field: "source", op: "equals", value: "Instagram" },
    { field: "utm_campaign", op: "contains", value: "botox" },
  ]);
  assert.equal(serialized.raw, 'source equals "Instagram" AND utm_campaign contains "botox"');

  const parsed = automacoesMod.parseAutomationConditions(serialized);
  assert.equal(parsed.rules.length, 2);
  assert.equal(parsed.rules[0].field, "source");

  const legacyParsed = automacoesMod.parseAutomationConditions({ raw: 'origem = "Meta Ads"' });
  assert.deepEqual(legacyParsed.rules, [{ field: "source", op: "equals", value: "Meta Ads" }]);

  const fallbackOnly = automacoesMod.serializeAutomationConditions([], "regra manual antiga");
  assert.deepEqual(fallbackOnly, { raw: "regra manual antiga" });
});

test("avalia condições estruturadas (equals, contains, gt, tags) e legado raw", () => {
  const cond = {
    rules: [
      { field: "source", op: "equals", value: "Instagram" },
      { field: "utm_campaign", op: "contains", value: "implante" },
      { field: "tags", op: "equals", value: "vip" },
    ],
  };

  assert.equal(
    automacoesMod.evaluateAutomationConditions(cond, {
      source: "instagram",
      utm_campaign: "campanha_implante_2026",
      tags: ["Lead", "VIP"],
    }),
    true
  );

  assert.equal(
    automacoesMod.evaluateAutomationConditions(cond, {
      source: "Google",
      utm_campaign: "campanha_implante_2026",
      tags: ["VIP"],
    }),
    false
  );

  const gtCond = {
    rules: [{ field: "treatment_interest", op: "gt", value: "1000" }],
  };
  assert.equal(automacoesMod.evaluateAutomationConditions(gtCond, { treatment_interest: 1500 }), true);
  assert.equal(automacoesMod.evaluateAutomationConditions(gtCond, { treatment_interest: 900 }), false);

  assert.equal(
    automacoesMod.evaluateAutomationConditions({ raw: 'origem = "Instagram"' }, { source: "Instagram" }),
    true
  );
  assert.equal(automacoesMod.evaluateAutomationConditions({ raw: null }, { source: "Manual" }), true);
});

test("calcula SLA médio de 1ª resposta e formata duração", () => {
  const res = dashboardMod.computeAverageSlaMinutes([
    { first_inbound_at: "2026-11-10T10:00:00Z", first_response_at: "2026-11-10T10:10:00Z" },
    { first_inbound_at: "2026-11-10T11:00:00Z", first_response_at: "2026-11-10T11:20:00Z" },
    { first_inbound_at: "2026-11-10T12:00:00Z", first_response_at: null },
    { first_inbound_at: "2026-11-10T12:10:00Z", first_response_at: "2026-11-10T12:00:00Z" },
  ]);

  assert.deepEqual(res, { avgMinutes: 15, count: 2 });
  assert.deepEqual(dashboardMod.computeAverageSlaMinutes([]), { avgMinutes: null, count: 0 });

  assert.equal(dashboardMod.formatSlaDuration(null), "—");
  assert.equal(dashboardMod.formatSlaDuration(0), "< 1 min");
  assert.equal(dashboardMod.formatSlaDuration(15), "15 min");
  assert.equal(dashboardMod.formatSlaDuration(95), "1h 35min");
  assert.equal(dashboardMod.formatSlaDuration(120), "2h");
});

test("agrega motivos de perda ordenados por contagem e percentual", () => {
  const agg = metasMod.aggregateLostReasons([
    { lost_reason: "Preço" },
    { lost_reason: " Preço " },
    { lost_reason: "Sem retorno" },
    { lost_reason: "Distância" },
    { lost_reason: "Sem retorno" },
    { lost_reason: "Preço" },
    { lost_reason: null },
    { lost_reason: "   " },
  ]);

  assert.deepEqual(agg, [
    { reason: "Preço", count: 3, pct: 50 },
    { reason: "Sem retorno", count: 2, pct: 33 },
    { reason: "Distância", count: 1, pct: 17 },
  ]);
  assert.deepEqual(metasMod.aggregateLostReasons([]), []);
});
