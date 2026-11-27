import { createClient } from 'jsr:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-system-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

type ProxyMode = 'copilot' | 'inbox_suggest' | 'inbox_summary' | 'after_hours_triage';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
}

function fmtBRL(n: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(n) || 0);
}

function firstName(full: unknown): string {
  const t = String(full || '').trim().split(/\s+/)[0] || '';
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : 'tudo bem';
}

type PatientContext = {
  patient: Record<string, any> | null;
  messages: Array<{ direction: string; content: string; message_type: string; created_at: string }>;
};

async function loadPatientContext(admin: any, orgId: string, patientId: string): Promise<PatientContext> {
  const { data: patient } = await admin
    .from('crm_patients')
    .select('id, name, phone, source, treatment_interest, treatment_value, clinicorp_status, clinicorp_amount, clinicorp_date, care_status, front, tags')
    .eq('id', patientId)
    .eq('org_id', orgId)
    .maybeSingle();

  if (!patient) return { patient: null, messages: [] };

  const { data: msgs } = await admin
    .from('crm_messages')
    .select('direction, content, message_type, created_at')
    .eq('org_id', orgId)
    .eq('patient_id', patientId)
    .order('created_at', { ascending: false })
    .limit(15);

  const ordered = (msgs ?? []).slice().reverse();
  return { patient, messages: ordered };
}

function buildContextPrompt(mode: ProxyMode, query: string, ctx: PatientContext): string {
  if (!ctx.patient) return query;

  const p = ctx.patient;
  const budgetLine = p.clinicorp_amount
    ? `Orçamento Clinicorp: ${fmtBRL(p.clinicorp_amount)} (status: ${p.clinicorp_status || '—'})`
    : 'Orçamento: não registrado';
  const historyLines = ctx.messages
    .map((m) => `[${m.direction === 'inbound' ? 'Paciente' : 'Clínica'}] ${m.content}`)
    .join('\n');

  const header =
    `Paciente: ${p.name} | Origem: ${p.source || '—'} | Interesse: ${p.treatment_interest || '—'} | ${budgetLine}\n` +
    `Histórico recente:\n${historyLines || '(sem mensagens recentes)'}`;

  if (mode === 'inbox_suggest') {
    return (
      `Tarefa: Sugira uma resposta curta, empática e objetiva em português (pronta para enviar no WhatsApp) para a recepção/comercial responder ao paciente.\n` +
      `${query ? `Instrução adicional: ${query}\n` : ''}${header}`
    );
  }
  if (mode === 'inbox_summary') {
    return (
      `Tarefa: Resuma em tópicos objetivos a situação deste paciente (interesse principal, estágio/orçamento e próximo passo recomendado).\n` +
      `${query ? `Foco: ${query}\n` : ''}${header}`
    );
  }
  if (mode === 'after_hours_triage') {
    return (
      `Tarefa: Gere uma resposta cordial de triagem fora do horário comercial informando que a equipe retornará no próximo expediente e coletando preferência de horário ou urgência.\n` +
      `${query ? `Última mensagem do paciente: ${query}\n` : ''}${header}`
    );
  }
  return `${query}\n\n[Contexto do paciente]\n${header}`;
}

async function builtInSofiaAnswer(
  admin: any,
  orgId: string,
  mode: ProxyMode,
  query: string,
  ctx: PatientContext,
): Promise<string> {
  if (mode === 'inbox_suggest' && ctx.patient) {
    const nome = firstName(ctx.patient.name);
    const lastInbound = [...ctx.messages].reverse().find((m) => m.direction === 'inbound')?.content ?? '';
    const lower = lastInbound.toLowerCase();
    const hasOpenBudget = ['OPEN', 'FOLLOWUP'].includes(String(ctx.patient.clinicorp_status || '').toUpperCase()) && Number(ctx.patient.clinicorp_amount || 0) > 0;

    if (lower.includes('valor') || lower.includes('preço') || lower.includes('preco') || lower.includes('quanto')) {
      if (hasOpenBudget) {
        const val = fmtBRL(ctx.patient.clinicorp_amount);
        const parc = fmtBRL(Number(ctx.patient.clinicorp_amount) / 12);
        return `Oi ${nome}! Seu planejamento ficou em ${val}, e conseguimos facilitar em até 12x de ${parc}. Quer que eu veja os melhores horários para conversarmos e tirar suas dúvidas?`;
      }
      return `Oi ${nome}! Para passarmos o valor certinho de acordo com a sua necessidade, fazemos uma avaliação rápida com nossa equipe. Prefere atendimento pela manhã ou à tarde?`;
    }
    if (lower.includes('horário') || lower.includes('horario') || lower.includes('agendar') || lower.includes('vaga')) {
      return `Oi ${nome}! Vamos verificar os horários disponíveis para você. Você prefere algum dia da semana específico ou período (manhã/tarde)?`;
    }
    if (hasOpenBudget) {
      return `Oi ${nome}! Tudo bem? Passando para saber se ficou alguma dúvida sobre o seu plano de tratamento (${fmtBRL(ctx.patient.clinicorp_amount)}). Posso te ajudar a encontrar o melhor horário para darmos início?`;
    }
    if (ctx.patient.treatment_interest) {
      return `Oi ${nome}! Vi aqui seu interesse em ${ctx.patient.treatment_interest}. Posso te passar mais detalhes ou já verificar um horário de avaliação para esta semana?`;
    }
    return `Oi ${nome}! Tudo bem? Recebemos sua mensagem por aqui. Como posso te ajudar hoje?`;
  }

  if (mode === 'inbox_summary' && ctx.patient) {
    const p = ctx.patient;
    const inboundCount = ctx.messages.filter((m) => m.direction === 'inbound').length;
    const outboundCount = ctx.messages.filter((m) => m.direction === 'outbound').length;
    const lastMsg = ctx.messages[ctx.messages.length - 1];
    const budgetText = p.clinicorp_amount
      ? `${fmtBRL(p.clinicorp_amount)} (${p.clinicorp_status || 'sem status'})`
      : 'Sem orçamento cadastrado';
    const nextStep = ['OPEN', 'FOLLOWUP'].includes(String(p.clinicorp_status || '').toUpperCase())
      ? 'Retomar fechamento do orçamento e oferecer opções de parcelamento/horário.'
      : lastMsg?.direction === 'inbound'
        ? 'Responder à última mensagem recebida do paciente.'
        : 'Acompanhar retorno do paciente e propor agendamento.';
    return (
      `Resumo do atendimento — ${p.name}:\n` +
      `• Origem: ${p.source || 'Não informada'} | Frente: ${p.front || 'crc_leads'}\n` +
      `• Interesse: ${p.treatment_interest || 'Não especificado'}\n` +
      `• Orçamento Clinicorp: ${budgetText}\n` +
      `• Mensagens recentes: ${inboundCount} recebida(s), ${outboundCount} enviada(s)\n` +
      `• Última interação: ${lastMsg ? `[${lastMsg.direction === 'inbound' ? 'Paciente' : 'Clínica'}] ${lastMsg.content.slice(0, 120)}` : 'Nenhuma'}\n` +
      `• Próximo passo sugerido: ${nextStep}`
    );
  }

  if (mode === 'after_hours_triage') {
    const nome = ctx.patient ? firstName(ctx.patient.name) : 'tudo bem';
    const textLower = `${query} ${ctx.messages[ctx.messages.length - 1]?.content ?? ''}`.toLowerCase();
    const isUrgent = /\b(dor|urgente|emerg[êe]ncia|incha[çc]o|sangra|quebrou)\b/.test(textLower);
    if (isUrgent) {
      return `Olá ${nome}! Recebemos sua mensagem fora do nosso horário comercial, mas sinalizamos prioridade para o seu caso. Se puder, nos informe qual é o sintoma principal para agilizar seu encaixe logo no início do expediente.`;
    }
    return `Olá ${nome}! Nosso atendimento está fora do horário comercial no momento, mas já registramos sua mensagem. Nossa equipe retornará no próximo dia útil pela manhã. Se quiser adiantar, me diga se prefere horário de manhã ou à tarde!`;
  }

  // Modo copilot padrão
  const q = query.toLowerCase().trim();
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const startMonth = `${year}-${String(month).padStart(2, '0')}-01`;
  const nextMonth = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  const today = now.toISOString().slice(0, 10);

  if (ctx.patient && (q.includes('resum') || q.includes('paciente') || q.includes('orçamento') || q.includes('orcamento'))) {
    return builtInSofiaAnswer(admin, orgId, 'inbox_summary', query, ctx);
  }

  const [
    { count: leadsMonth },
    { data: salesRows },
    { data: attendRows },
    { data: openBudgets },
    { data: channels },
    { data: todayAppts },
  ] = await Promise.all([
    admin.from('crm_patients').select('id', { count: 'exact', head: true }).eq('org_id', orgId).gte('created_at', startMonth).lt('created_at', nextMonth),
    admin.from('crm_sales').select('amount, professional_id, patient_name, sale_date').eq('org_id', orgId).gte('sale_date', startMonth).lt('sale_date', nextMonth),
    admin.from('crm_attendances').select('status, in_funnel').eq('org_id', orgId).gte('appt_date', startMonth).lt('appt_date', nextMonth),
    admin.from('crm_patients').select('name, phone, clinicorp_status, clinicorp_amount').eq('org_id', orgId).in('clinicorp_status', ['OPEN', 'FOLLOWUP']).order('clinicorp_amount', { ascending: false, nullsFirst: false }).limit(8),
    admin.from('channels').select('instance_name, display_name, status').eq('org_id', orgId).order('created_at', { ascending: true }),
    admin.from('crm_attendances').select('from_time, patient_name, category, status').eq('org_id', orgId).eq('appt_date', today).order('from_time', { ascending: true }).limit(15),
  ]);

  const faturamentoMes = (salesRows ?? []).reduce((a: number, r: any) => a + Number(r.amount || 0), 0);
  const vendasMes = (salesRows ?? []).length;
  const agendFunil = (attendRows ?? []).filter((a: any) => a.in_funnel).length;
  const compFunil = (attendRows ?? []).filter((a: any) => a.in_funnel && a.status === 'compareceu').length;
  const faltasFunil = (attendRows ?? []).filter((a: any) => a.in_funnel && a.status === 'faltou').length;

  if (q.includes('whatsapp') || q.includes('conex') || q.includes('canal') || q.includes('ponte')) {
    const chLines = (channels ?? []).map((c: any) => `• ${c.display_name} (${c.instance_name || 'cloud'}): ${c.status === 'connected' ? '🟢 Conectado' : '⚪ Desconectado'}`).join('\n');
    return `Status atual dos canais WhatsApp:\n${chLines}`;
  }

  if (q.includes('orçamento') || q.includes('orcamento') || q.includes('follow') || q.includes('aberto')) {
    const list = (openBudgets ?? []).slice(0, 5).map((b: any) => `• ${b.name} — ${fmtBRL(b.clinicorp_amount)} (${b.clinicorp_status})`).join('\n');
    return `Principais orçamentos em aberto para follow-up:\n${list || 'Nenhum orçamento em aberto no momento.'}`;
  }

  if (q.includes('agenda') || q.includes('hoje') || q.includes('consulta')) {
    if ((todayAppts ?? []).length > 0) {
      const list = (todayAppts ?? []).map((a: any) => `• ${a.from_time} — ${a.patient_name} (${a.category || 'Consulta'}) [${a.status}]`).join('\n');
      return `Consultas de hoje (${today.split('-').reverse().join('/')}):\n${list}`;
    }
    return `No mês atual (${String(month).padStart(2, '0')}/${year}) temos ${agendFunil} agendamentos no funil (${compFunil} comparecimentos e ${faltasFunil} faltas).`;
  }

  const words = q.replace(/[?!.,]/g, '').split(/\s+/).filter((w) => w.length >= 4 && !['como', 'qual', 'quais', 'estao', 'está', 'esta', 'online', 'sofia', 'responda', 'apenas', 'frase', 'curta', 'confirmando', 'resumo', 'faturamento', 'vendas', 'metas'].includes(w));
  if (q.includes('paciente') && words.length > 0) {
    const term = words[words.length - 1];
    const { data: pats } = await admin.from('crm_patients').select('name, phone, source, clinicorp_status, clinicorp_amount').eq('org_id', orgId).ilike('name', `%${term}%`).limit(5);
    if (pats && pats.length > 0) {
      return `Pacientes encontrados para "${term}":\n` + pats.map((p: any) => `• ${p.name} (${p.phone || 'sem tel'}) — Origem: ${p.source || '—'}${p.clinicorp_amount ? ` · Orçamento: ${fmtBRL(p.clinicorp_amount)} (${p.clinicorp_status})` : ''}`).join('\n');
    }
  }

  const connectedCount = (channels ?? []).filter((c: any) => c.status === 'connected').length;
  return (
    `Estou online! Aqui está o resumo atualizado de ${String(month).padStart(2, '0')}/${year}:\n` +
    `• Faturamento do mês: ${fmtBRL(faturamentoMes)} (${vendasMes} orçamentos aprovados)\n` +
    `• Novos leads no mês: ${leadsMonth ?? 0}\n` +
    `• Funil de agenda: ${agendFunil} agendados · ${compFunil} comparecimentos · ${faltasFunil} faltas\n` +
    `• Canais WhatsApp conectados: ${connectedCount}`
  );
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: rows } = await admin.from('platform_settings').select('key, value');
    const cfg = Object.fromEntries((rows ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
    const sysKey = req.headers.get('x-system-key') ?? '';
    const isSystem = Boolean(
      sysKey && ((cfg.cadence_secret && sysKey === cfg.cadence_secret) || sysKey === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
    );

    const reqBody = await req.json().catch(() => ({}));
    const rawMode = String(reqBody.mode || 'copilot').trim();
    const mode: ProxyMode = (['copilot', 'inbox_suggest', 'inbox_summary', 'after_hours_triage'] as const).includes(rawMode as ProxyMode)
      ? (rawMode as ProxyMode)
      : 'copilot';
    const patientId = typeof reqBody.patient_id === 'string' && reqBody.patient_id ? reqBody.patient_id : null;
    const conversationId = typeof reqBody.conversation_id === 'string' ? reqBody.conversation_id : '';
    const rawQuery = String(reqBody.query ?? '').trim();

    let userId = 'system';
    let orgId = typeof reqBody.org_id === 'string' && reqBody.org_id ? reqBody.org_id : '00000000-0000-0000-0000-000000000001';
    if (!isSystem) {
      const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
      const { data: { user } } = await admin.auth.getUser(jwt);
      if (!user) return json({ error: 'não autenticado' }, 401);
      userId = user.id;
      const { data: mem } = await admin.from('org_members').select('org_id').eq('user_id', user.id);
      const orgIds = (mem ?? []).map((m: any) => m.org_id);
      if (!orgIds.length) return json({ error: 'usuário sem organização' }, 403);
      orgId = reqBody.org_id && orgIds.includes(reqBody.org_id) ? reqBody.org_id : orgIds[0];
    }

    if (mode === 'copilot' && !rawQuery) return json({ error: 'query vazia' }, 400);
    if (mode !== 'copilot' && !rawQuery && !patientId) return json({ error: 'query ou patient_id obrigatório' }, 400);

    const ctx: PatientContext = patientId
      ? await loadPatientContext(admin, orgId, patientId)
      : { patient: null, messages: [] };

    const DIFY_URL = cfg.dify_url;
    const DIFY_KEY = cfg.dify_key;

    if (DIFY_URL && DIFY_KEY) {
      try {
        const promptQuery = buildContextPrompt(mode, rawQuery, ctx);
        const resp = await fetch(`${DIFY_URL}/chat-messages`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${DIFY_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            inputs: {
              mode,
              org_id: orgId,
              patient_id: patientId ?? '',
              patient_name: ctx.patient?.name ?? '',
            },
            query: promptQuery,
            response_mode: 'streaming',
            user: `crm-copilot-${userId}`,
            conversation_id: conversationId || '',
          }),
          signal: AbortSignal.timeout(15_000),
        });

        if (resp.ok && resp.body) {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let answer = '';
          let convId = conversationId || '';

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
              const t = line.trim();
              if (!t.startsWith('data:')) continue;
              const payload = t.slice(5).trim();
              if (!payload || payload === '[DONE]') continue;
              try {
                const ev = JSON.parse(payload);
                if (ev.conversation_id) convId = ev.conversation_id;
                if ((ev.event === 'agent_message' || ev.event === 'message') && ev.answer) {
                  answer += ev.answer;
                }
              } catch { /* linha parcial, ignora */ }
            }
          }
          if (answer.trim()) {
            return json({ answer: answer.trim(), conversation_id: convId, mode, source: 'dify' });
          }
        }
      } catch {
        // Fallback para inteligência interna conectada ao banco do CRM
      }
    }

    const fallbackAnswer = await builtInSofiaAnswer(admin, orgId, mode, rawQuery, ctx);
    return json({ answer: fallbackAnswer, conversation_id: conversationId || 'sofia-local', mode, source: 'fallback' });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
