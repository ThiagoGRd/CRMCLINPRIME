/* eslint-disable @typescript-eslint/no-require-imports -- Runs the real inbox component with controlled asynchronous dependencies. */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const Module = require("node:module");
const React = require("react");

const a = { id: "patient-a", name: "Paciente A", phone: "55001" };
const b = { id: "patient-b", name: "Paciente B", phone: "55002" };
const rec = { id: "recepcao-id", instance_name: "recepcao", status: "connected" };
const crc = { id: "layla-id", instance_name: "layla", status: "connected" };
const message = (patient, channel, id, direction = "inbound") => ({
  id, patient_id: patient.id, channel_id: channel.id, direction, content: id,
  created_at: id === "crc-atual" ? "2026-11-23T18:41:00Z" : "2026-11-23T18:40:00Z",
});
const history = [message(a, rec, "rec-antiga"), message(a, crc, "crc-atual", "outbound"), message(b, rec, "b-antiga")];

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function setup({ failPreviews = false, disconnected = false } = {}) {
  const state = [];
  const depsBySlot = [];
  const refs = [];
  let cursor = 0;
  let effects = [];
  const waitSend = deferred();
  const waitSync = deferred();
  const calls = [];
  let realtimeHandler;
  const params = new URLSearchParams();
  function from(table) {
    const filters = {};
    const q = {
      select(str) { filters.columns = str; return q; },
      eq(key, value) { filters[key] = value; return q; },
      in(key, value) { filters[key] = value; return q; },
      not() { return q; },
      order(key, { ascending } = {}) { if (key === "created_at") filters.ascending = ascending; return q; },
      limit() { return q; },
      maybeSingle() { filters.single = true; return q; },
      then(resolve) {
        let rows;
        if (table === "patients") rows = filters.id ? [a,b].filter((p) => p.id === filters.id) : [a,b];
        else if (table === "messages") {
          if (failPreviews && filters.columns.startsWith("patient_id,")) return resolve({ data: null, error: new Error("fixture: preview indisponível") });
          rows = history.filter((m) =>
          (filters.patient_id === undefined ||
            (Array.isArray(filters.patient_id) ? filters.patient_id.includes(m.patient_id) : m.patient_id === filters.patient_id))
          && (!filters.channel_id || m.channel_id === filters.channel_id));
        } else throw new Error("Unexpected table " + table);
        if (filters.ascending !== undefined) rows.sort((l, r) => l.created_at.localeCompare(r.created_at) * (filters.ascending ? 1 : -1));
        return resolve({ data: filters.single ? rows[0] ?? null : rows, error: null });
      },
    };
    return q;
  }
  const client = { from, auth: { getSession: async () => ({ data: { session: null } }) }, realtime: { setAuth() {} },
    channel: () => ({ on(...args) { realtimeHandler = args[2]; return this; }, subscribe() { return this; } }),
    removeChannel() {},
    functions: { invoke(name, args) { calls.push({ name, body: args.body }); return name === "whatsapp-send" ? waitSend.promise : waitSync.promise; } },
  };
  const same = (left, right) => left && right && left.length === right.length && left.every((x, i) => Object.is(x, right[i]));
  const qc = { invalidateQueries() {} };
  const channelData = [rec, disconnected ? { ...crc, status: "disconnected" } : crc];
  const previews = [...history].sort((l, r) => r.created_at.localeCompare(l.created_at));
  const empty = [];
  const byType = (name) => ({ [name]: name });
  const substitutions = {
    "./message-bubble": byType("MessageThread"), "./chat-header": byType("ChatHeader"), "./chat-composer": byType("ChatComposer"),
    "./contact-details": byType("ContactDetails"), "./quick-replies-dialog": byType("QuickRepliesDialog"),
    "./reception-pilot-panel": byType("ReceptionPilotPanel"), "./conversation-list": byType("ConversationList"),
    "@/components/pacientes/patient-panel": byType("PatientPanel"), "@/components/fila/new-task-dialog": byType("NewTaskDialog"),
    "@/components/ui/input": byType("Input"), "@/components/ui/button": byType("Button"),
    "@/components/org-context": { useOrg: () => ({ id: "org", userId: "user" }) },
    "@/lib/supabase/client": { createClient: () => client },
    "@/lib/tasks-data": { listOpenTasks() {}, createTask() {} },
    "@/lib/tasks": { demandDueAt: () => new Date(), demandTitle: () => "" },
    "@/lib/task-cache": { invalidateTaskCaches() {} },
    "next/navigation": { useSearchParams: () => params },
    "@tanstack/react-query": {
      useQuery: ({ queryKey }) => ({ data: queryKey[0] === "channels" ? channelData : queryKey[0] === "inbox-last" ? previews : empty }),
      useQueryClient: () => qc,
    },
    "sonner": { toast: { loading() {}, success() {}, error() {} } },
  };
  const originalLoad = Module._load;
  const memo = (factory, deps) => { const i = cursor++; if (!same(deps, depsBySlot[i])) { depsBySlot[i] = deps; state[i] = factory(); } return state[i]; };
  Module._load = function(name, ...rest) {
    if (name === "react") return { ...React,
      useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v; }]; },
      useRef(initial) { const i = cursor++; return refs[i] ??= { current: initial }; },
      useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
      useEffect(fn, deps) { const i = cursor++; if (!same(deps, depsBySlot[i])) effects.push(() => { state[i]?.(); depsBySlot[i] = deps; state[i] = fn(); }); },
    };
    if (name === "@/lib/inbox") return require("../lib/inbox.ts");
    if (name.startsWith("lucide-react")) return new Proxy({}, { get: (_, key) => String(key) });
    return substitutions[name] ?? originalLoad.call(this, name, ...rest);
  };
  const path = require.resolve("../components/inbox/inbox-client");
  const boardPath = require.resolve("../components/inbox/team-board");
  delete require.cache[path];
  delete require.cache[boardPath];
  const { InboxClient } = require(path);
  const { PanelSelector } = require(boardPath);
  let tree;
  function find(node, type) {
    if (!React.isValidElement(node)) return;
    if (node.type === type) return node;
    for (const child of React.Children.toArray(node.props.children)) {
      const match = find(child, type);
      if (match) return match;
    }
  }
  function render() { cursor = 0; effects = []; tree = InboxClient(); for (const effect of effects) effect(); }
  const flush = () => new Promise((r) => setImmediate(r));
  async function settle() { render(); await flush(); render(); await flush(); render(); }
  const props = (type) => find(tree, type)?.props;
  async function selectContact(patient) { props("ConversationList").onSelect(patient.id); await settle(); }
  async function selectBox(channel) { props(PanelSelector).onChange(channel.id); await settle(); }
  function cleanup() { for (const item of state) if (typeof item === "function") item(); Module._load = originalLoad; delete require.cache[path]; delete require.cache[boardPath]; }
  return { render, settle, props, selectContact, selectBox, PanelSelector, waitSend, waitSync, calls, cleanup, realtime: (event) => realtimeHandler(event) };
}

test("trocar de paciente preserva o rascunho apenas no destinatário original", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectContact(a);
    h.props("ChatComposer").setText("Texto só para A");
    h.render();
    await h.selectContact(b);
    assert.equal(h.props("ChatComposer").text, "");
    await h.selectContact(a);
    assert.equal(h.props("ChatComposer").text, "Texto só para A");
  } finally { h.cleanup(); }
});

test("sincronização manual antiga nunca substitui as mensagens do paciente selecionado depois", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectContact(a);
    const syncing = h.props("ChatHeader").onSync();
    await h.selectContact(b);
    h.waitSync.resolve({ data: { ok: true }, error: null });
    await syncing;
    h.render();
    assert.deepEqual(h.props("MessageThread").messages.map((m) => m.id), ["b-antiga"]);
  } finally { h.cleanup(); }
});

test("envio antigo não preenche histórico do segundo paciente quando chega atrasado", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectContact(a);
    h.props("ChatComposer").setText("texto para A");
    h.render();
    const sending = h.props("ChatComposer").onSend();
    await h.selectContact(b);
    h.waitSend.resolve({ data: { message: message(a, crc, "a-enviada", "outbound") }, error: null });
    await sending;
    h.render();
    assert.deepEqual(h.props("MessageThread").messages.map((m) => m.id), ["b-antiga"]);
    assert.equal(h.calls[0].body.patient_id, a.id);
  } finally { h.cleanup(); }
});

test("caixa Recepção usa o próprio histórico mesmo após mensagem posterior no CRC", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectBox(rec);
    await h.selectContact(a);
    assert.deepEqual(h.props("MessageThread").messages.map((m) => m.id), ["rec-antiga"]);
    assert.equal(h.props("ChatComposer").channelId, rec.id);
  } finally { h.cleanup(); }
});

test("prévia e contagem de cada caixa usam a última mensagem daquela caixa", async () => {
  const h = setup();
  try {
    await h.settle();
    const panels = h.props(h.PanelSelector).panels;
    assert.equal(panels.find((p) => p.id === rec.id).lastBy?.get(a.id)?.content, "rec-antiga");
    assert.equal(panels.find((p) => p.id === crc.id).lastBy?.get(a.id)?.content, "crc-atual");
    assert.equal(panels.find((p) => p.id === rec.id).awaiting, 2);
    assert.equal(panels.find((p) => p.id === crc.id).awaiting, 0);
    await h.selectBox(rec);
    assert.equal(h.props("ConversationList").lastBy.get(a.id)?.content, "rec-antiga");
  } finally { h.cleanup(); }
});

test("evento em tempo real da caixa CRC não aparece enquanto Recepção estiver aberta", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectBox(rec);
    await h.selectContact(a);
    h.realtime({ new: { ...message(a, crc, "crc-evento"), org_id: "org" }, eventType: "INSERT" });
    h.realtime({ new: { ...message(a, rec, "rec-evento"), org_id: "org" }, eventType: "INSERT" });
    h.render();
    assert.deepEqual(h.props("MessageThread").messages.map((m) => m.id), ["rec-antiga", "rec-evento"]);
  } finally { h.cleanup(); }
});

test("quando um envio falha após trocar de caixa, o rascunho volta apenas para aquela caixa", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectBox(rec);
    await h.selectContact(a);
    h.props("ChatComposer").setText("mensagem da Recepção");
    h.render();
    const sending = h.props("ChatComposer").onSend();
    await h.selectBox(crc);
    await h.selectContact(a);
    h.props("ChatComposer").setText("mensagem do CRC");
    h.render();
    h.waitSend.resolve({ data: null, error: { message: "falha simulada" } });
    await sending;
    h.render();
    assert.equal(h.calls[0].body.channel_id, rec.id);
    assert.equal(h.props("ChatComposer").text, "mensagem do CRC");
    await h.selectBox(rec);
    await h.selectContact(a);
    assert.equal(h.props("ChatComposer").text, "mensagem da Recepção");
  } finally { h.cleanup(); }
});

test("Todos mantém histórico consolidado, identifica as caixas e preserva a escolha explícita de envio", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectContact(a);
    assert.equal(h.props("MessageThread").showAllChannels, true);
    assert.equal(h.props("ChatHeader").inboxLabel, "Todos os canais");
    assert.deepEqual(h.props("MessageThread").messages.map((m) => m.id), ["rec-antiga", "crc-atual"]);
    h.props("ChatComposer").onChannel(rec.id);
    h.render();
    h.props("ChatComposer").setText("Só da Recepção");
    h.render();
    const sending = h.props("ChatComposer").onSend();
    assert.equal(h.calls[0].body.channel_id, rec.id);
    h.waitSend.resolve({ data: {}, error: null });
    await sending;
  } finally { h.cleanup(); }
});

test("falha na prévia por caixa não impede a lista Todos de abrir", async () => {
  const h = setup({ failPreviews: true });
  try {
    await h.settle();
    assert.deepEqual(h.props("ConversationList").items.map((patient) => patient.id), [a.id, b.id]);
    await h.selectBox(rec);
    assert.deepEqual(h.props("ConversationList").items, []);
    assert.equal(h.props("ConversationList").lastBy.size, 0);
  } finally { h.cleanup(); }
});

test("canal mais recente desconectado não causa envio silencioso por outra caixa", async () => {
  const h = setup({ disconnected: true });
  try {
    await h.settle();
    await h.selectContact(a);
    assert.equal(h.props("ChatComposer").maySend, false);
    await h.props("ChatComposer").onSend();
    assert.deepEqual(h.calls, []);
    await h.selectBox(crc);
    await h.selectContact(a);
    assert.equal(h.props("ChatComposer").channelId, crc.id);
    assert.equal(h.props("ChatComposer").maySend, false);
    h.props("ChatComposer").onChannel(rec.id);
    h.render();
    assert.equal(h.props("ChatComposer").channelId, crc.id);
  } finally { h.cleanup(); }
});

test("troca entre caixa e Todos não inicia segundo envio ao mesmo destino ainda pendente", async () => {
  const h = setup();
  try {
    await h.settle();
    await h.selectBox(rec);
    await h.selectContact(a);
    h.props("ChatComposer").setText("mensagem");
    h.render();
    const sending = h.props("ChatComposer").onSend();
    await h.selectBox({ id: "all" });
    await h.selectContact(a);
    h.props("ChatComposer").onChannel(rec.id);
    h.render();
    h.props("ChatComposer").setText("segunda");
    h.render();
    assert.equal(h.props("ChatComposer").sending, true);
    await h.props("ChatComposer").onSend();
    assert.equal(h.calls.length, 1);
    h.waitSend.resolve({ data: {}, error: null });
    await sending;
  } finally { h.cleanup(); }
});
