import { createClient } from 'jsr:@supabase/supabase-js@2';
import { localToWa } from '../_shared/wa.ts';
import { evaluateAutomationConditions, parseReviewScore } from '../_shared/ondas.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-system-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const GRAPH = 'https://graph.facebook.com/v25.0';
const DEFAULT_ORG = '00000000-0000-0000-0000-000000000001';

function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
}

function firstName(full: unknown) {
  const t = String(full || '').trim().split(/\s+/)[0] || '';
  if (!t) return 'tudo bem';
  return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
}

function fmtBRL(n: unknown): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(Number(n) || 0);
}

function nextBusiness(ts: Date, biz: { tz?: number; start?: number; end?: number; days?: number[] }) {
  const tz = Number(biz?.tz ?? -3);
  const startH = Number(biz?.start ?? 9), endH = Number(biz?.end ?? 18);
  const days = biz?.days ?? [1, 2, 3, 4, 5, 6];
  const d = new Date(ts.getTime());
  for (let i = 0; i < 14 * 24; i++) {
    const local = new Date(d.getTime() + tz * 3600 * 1000);
    const dow = local.getUTCDay();
    const h = local.getUTCHours();
    if (days.includes(dow) && h >= startH && h < endH) return d;
    d.setTime(d.getTime() + 3600 * 1000);
  }
  return d;
}

function isBusinessNow(ts: Date, biz: { tz?: number; start?: number; end?: number; days?: number[] }) {
  const tz = Number(biz?.tz ?? -3);
  const startH = Number(biz?.start ?? 9), endH = Number(biz?.end ?? 18);
  const days = biz?.days ?? [1, 2, 3, 4, 5, 6];
  const local = new Date(ts.getTime() + tz * 3600 * 1000);
  return days.includes(local.getUTCDay()) && local.getUTCHours() >= startH && local.getUTCHours() < endH;
}

const RECURRENCE_RULES = [
  { key: 'botox', label: 'Botox', days: 105, re: /(botox|toxina)/i },
  { key: 'profilaxia', label: 'Profilaxia', days: 165, re: /(profilaxia|limpeza|periodont)/i },
  { key: 'bioestimulador', label: 'Bioestimulador', days: 270, re: /(bioestimulador|sculptra|radiesse)/i },
  { key: 'implante', label: 'Implante', days: 350, re: /(implante)/i },
];

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const body = await req.json().catch(() => ({}));
    const dryRun = !!body.dry_run;
    const requestedKey = typeof body.cadence_key === 'string' && body.cadence_key.trim() ? body.cadence_key.trim() : null;

    const { data: setRows } = await admin.from('platform_settings').select('key, value');
    const cfg = Object.fromEntries((setRows ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
    const sysKey = req.headers.get('x-system-key') ?? '';
    const isSystem = Boolean(
      sysKey && ((cfg.cadence_secret && sysKey === cfg.cadence_secret) || sysKey === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
    );

    let orgId = typeof body.org_id === 'string' && body.org_id ? body.org_id : DEFAULT_ORG;
    if (!isSystem) {
      const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
      const { data: { user } } = await admin.auth.getUser(jwt);
      if (!user) return json({ error: 'nao autorizado' }, 401);
      const { data: mem } = await admin.from('org_members').select('org_id').eq('user_id', user.id);
      const orgIds = (mem ?? []).map((m: any) => m.org_id);
      if (!orgIds.length) return json({ error: 'usuario sem organizacao' }, 403);
      orgId = body.org_id && orgIds.includes(body.org_id) ? body.org_id : orgIds[0];
    }

    // Carregar configurações da organização (org_settings > organizations.settings > platform_settings)
    const orgSettings: Record<string, string> = {};
    try {
      const { data: osRows } = await admin
        .from('org_settings')
        .select('key, value')
        .eq('org_id', orgId)
        .in('key', ['google_review_url', 'vps_bridge_url']);
      for (const r of osRows ?? []) {
        if (r.value != null) orgSettings[r.key] = r.value;
      }
    } catch { /* fallback silencioso */ }

    const { data: orgRow } = await admin.from('organizations').select('settings').eq('id', orgId).maybeSingle();
    const orgJson = (orgRow?.settings ?? {}) as Record<string, any>;
    const googleReviewUrl = String(orgSettings.google_review_url || orgJson.google_review_url || cfg.google_review_url || '').trim();
    const EVO = cfg.evolution_url, KEY = cfg.evolution_global_key;
    const VPS_BRIDGE = String(orgSettings.vps_bridge_url || orgJson.vps_bridge_url || cfg.vps_bridge_url || 'https://evolution.clinprime.shop/crm-bridge').replace(/\/+$/, '');

    // Canais WhatsApp + WhatsApp Cloud API da org
    const { data: chs } = await admin
      .from('channels')
      .select('*')
      .eq('org_id', orgId)
      .in('type', ['whatsapp', 'whatsapp_cloud']);
    const channels = chs ?? [];

    const cloudTokens = new Map<string, string>();
    const cloudIds = channels.filter((c: any) => c.type === 'whatsapp_cloud').map((c: any) => c.id);
    if (cloudIds.length > 0) {
      const { data: secs } = await admin.from('channel_secrets').select('channel_id, access_token').in('channel_id', cloudIds);
      for (const s of secs ?? []) {
        if (s.access_token) cloudTokens.set(s.channel_id, s.access_token);
      }
    }

    function pickChannel(preferredInstances: string[]) {
      for (const inst of preferredInstances) {
        const hit = channels.find((c: any) => c.instance_name === inst && c.status === 'connected');
        if (hit) return hit;
      }
      return (
        channels.find((c: any) => c.status === 'connected' && c.instance_name !== 'thiago') ??
        channels.find((c: any) => c.type === 'whatsapp_cloud' && c.phone_number_id) ??
        channels[0] ??
        null
      );
    }

    async function sendWhatsAppMessage(
      channel: any,
      phone: string,
      text: string,
      opts?: { templateName?: string; templateLanguage?: string },
    ): Promise<{ ok: boolean; status: number; wamid?: string }> {
      if (!channel) return { ok: false, status: 0 };
      const digits = String(phone || '').replace(/\D/g, '');
      const destWa = localToWa(digits);

      if (channel.type === 'whatsapp_cloud' && channel.phone_number_id) {
        const token = cloudTokens.get(channel.id) ?? Deno.env.get('WA_ACCESS_TOKEN') ?? '';
        if (!token) return { ok: false, status: 0 };
        const payload = opts?.templateName
          ? {
              messaging_product: 'whatsapp',
              to: destWa,
              type: 'template',
              template: { name: opts.templateName, language: { code: opts.templateLanguage || 'pt_BR' } },
            }
          : { messaging_product: 'whatsapp', to: destWa, type: 'text', text: { body: text } };
        const r = await fetch(`${GRAPH}/${channel.phone_number_id}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        });
        const rData = await r.json().catch(() => ({}));
        return { ok: r.ok, status: r.status, wamid: rData?.messages?.[0]?.id };
      }

      const isVpsBridge = channel.config?.provider === 'vps_esquadrao' || ['recepcao', 'layla', 'diana', 'thiago'].includes(channel.instance_name);
      if (isVpsBridge) {
        const r = await fetch(`${VPS_BRIDGE}/send`, {
          method: 'POST',
          headers: { 'x-system-key': cfg.cadence_secret, 'Content-Type': 'application/json' },
          body: JSON.stringify({ instance: channel.instance_name, phone: destWa, text }),
          signal: AbortSignal.timeout(8000),
        });
        const rData = await r.json().catch(() => ({}));
        const ok = r.ok && !!(rData?.ok || rData?.success);
        return { ok, status: r.status, wamid: rData?.messageId ? `${channel.instance_name}:${rData.messageId}` : undefined };
      }

      if (EVO && KEY) {
        const r = await fetch(`${EVO}/message/sendText/${encodeURIComponent(channel.instance_name)}`, {
          method: 'POST',
          headers: { apikey: KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ number: digits, text }),
          signal: AbortSignal.timeout(8000),
        });
        return { ok: r.ok, status: r.status };
      }

      return { ok: false, status: 0 };
    }

    // Buscar cadências configuradas para a org
    let cadQuery = admin.from('crm_cadences').select('*').eq('org_id', orgId);
    if (requestedKey) cadQuery = cadQuery.eq('key', requestedKey);
    const { data: cadRows } = await cadQuery;
    const cadences = cadRows ?? [];
    if (requestedKey && cadences.length === 0) {
      return json({ error: 'cadencia nao encontrada' }, 404);
    }

    // Cache auxiliar de pacientes para checar opt-out LGPD / anonimização
    async function findPatientByPhoneDigits(phoneDigits: string) {
      const last8 = phoneDigits.slice(-8);
      if (!last8) return null;
      const { data: pFull, error: pErr } = await admin
        .from('crm_patients')
        .select('id, name, phone, clinicorp_status, clinicorp_amount, marketing_opt_out, anonymized_at')
        .eq('org_id', orgId)
        .ilike('phone', `%${last8}`)
        .limit(1)
        .maybeSingle();
      if (!pErr) return pFull;
      const { data: pBase } = await admin
        .from('crm_patients')
        .select('id, name, phone, clinicorp_status, clinicorp_amount')
        .eq('org_id', orgId)
        .ilike('phone', `%${last8}`)
        .limit(1)
        .maybeSingle();
      return pBase;
    }

    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const allPlan: any[] = [];
    let totalEnrolled = 0;
    let totalDue = 0;
    let totalSent = 0;
    let totalStopped = 0;
    let anyEnabled = false;
    const byCadence: Record<string, any> = {};
    let primaryChannelName: string | null = null;

    for (const cad of cadences) {
      const enabled = !!cad.active;
      if (enabled) anyEnabled = true;
      if (!enabled && !dryRun) {
        byCadence[cad.key] = { enabled: false, enrolled: 0, due: 0, sent: 0, stopped: 0 };
        continue;
      }

      const steps = (cad.steps ?? []).slice().sort((a: { step: number }, b: { step: number }) => a.step - b.step);
      const biz = cad.business ?? { start: 9, end: 18, days: [1, 2, 3, 4, 5, 6], tz: -3 };
      const inWindow = isBusinessNow(now, biz);

      const pref = cad.key === 'resgate_orcamento'
        ? ['diana', 'layla', 'recepcao']
        : cad.key === 'review_gmn'
          ? ['recepcao', 'layla', 'diana']
          : ['layla', 'recepcao', 'diana'];
      const channel = pickChannel(pref);
      if (!primaryChannelName && channel) primaryChannelName = channel.instance_name || channel.display_name || 'whatsapp_cloud';

      // --- 1. Inscrição de novos elegíveis por tipo de cadência ---
      const newEnrollments: any[] = [];

      if (cad.key === 'resgate_falta') {
        const since = new Date(now.getTime() - 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
        const { data: faltas } = await admin
          .from('crm_attendances')
          .select('id, phone, patient_name, appt_date, status, in_funnel')
          .eq('org_id', orgId)
          .eq('status', 'faltou')
          .eq('in_funnel', true)
          .gte('appt_date', since);
        const { data: existing } = await admin
          .from('crm_cadence_enrollments')
          .select('attendance_id')
          .eq('org_id', orgId)
          .eq('cadence_key', 'resgate_falta');
        const enrolledIds = new Set((existing ?? []).map((e: any) => e.attendance_id));

        for (const f of faltas ?? []) {
          const ph = String(f.phone || '').replace(/\D/g, '');
          if (ph.length < 10 || enrolledIds.has(f.id)) continue;
          const pat = await findPatientByPhoneDigits(ph);
          if (pat?.marketing_opt_out || pat?.anonymized_at) continue;
          newEnrollments.push({
            org_id: orgId,
            cadence_key: 'resgate_falta',
            attendance_id: f.id,
            phone: ph,
            patient_name: f.patient_name,
            anchor_at: now.toISOString(),
            current_step: 0,
            next_send_at: nextBusiness(now, biz).toISOString(),
            status: 'active',
          });
        }
        if (!dryRun && newEnrollments.length) {
          await admin.from('crm_cadence_enrollments').upsert(newEnrollments, { onConflict: 'org_id,cadence_key,attendance_id' });
        }
      } else if (cad.key === 'resgate_orcamento') {
        let openBudgets: any[] = [];
        const { data: obFull, error: obErr } = await admin
          .from('crm_patients')
          .select('id, name, phone, clinicorp_status, clinicorp_amount, clinicorp_date, marketing_opt_out, anonymized_at')
          .eq('org_id', orgId)
          .in('clinicorp_status', ['OPEN', 'FOLLOWUP'])
          .limit(500);
        if (!obErr) {
          openBudgets = (obFull ?? []).filter((p: any) => !p.marketing_opt_out && !p.anonymized_at);
        } else {
          const { data: obBase } = await admin
            .from('crm_patients')
            .select('id, name, phone, clinicorp_status, clinicorp_amount, clinicorp_date')
            .eq('org_id', orgId)
            .in('clinicorp_status', ['OPEN', 'FOLLOWUP'])
            .limit(500);
          openBudgets = obBase ?? [];
        }

        const { data: existing } = await admin
          .from('crm_cadence_enrollments')
          .select('target_ref')
          .eq('org_id', orgId)
          .eq('cadence_key', 'resgate_orcamento');
        const existingRefs = new Set((existing ?? []).map((e: any) => e.target_ref).filter(Boolean));

        for (const p of openBudgets) {
          const ph = String(p.phone || '').replace(/\D/g, '');
          if (ph.length < 10 || existingRefs.has(p.id)) continue;
          const amount = Number(p.clinicorp_amount || 0);
          const firstOff = Number(steps[0]?.offset_hours ?? 48);
          const anchor = p.clinicorp_date ? new Date(`${p.clinicorp_date}T12:00:00Z`) : now;
          const sendAt = new Date(Math.max(now.getTime(), anchor.getTime() + firstOff * 3600 * 1000));
          newEnrollments.push({
            org_id: orgId,
            cadence_key: 'resgate_orcamento',
            target_ref: p.id,
            phone: ph,
            patient_name: p.name,
            anchor_at: anchor.toISOString(),
            current_step: 0,
            next_send_at: nextBusiness(sendAt, biz).toISOString(),
            status: 'active',
            metadata: { patient_id: p.id, valor: amount, clinicorp_status: p.clinicorp_status },
          });
        }
        if (!dryRun && newEnrollments.length) {
          await admin.from('crm_cadence_enrollments').upsert(newEnrollments, { onConflict: 'org_id,cadence_key,target_ref' });
        }
      } else if (cad.key === 'review_gmn') {
        const since48h = new Date(now.getTime() - 48 * 3600 * 1000).toISOString().slice(0, 10);
        const { data: attended } = await admin
          .from('crm_attendances')
          .select('id, phone, patient_name, appt_date, from_time, category')
          .eq('org_id', orgId)
          .eq('status', 'compareceu')
          .gte('appt_date', since48h)
          .lte('appt_date', today);

        const { data: existing } = await admin
          .from('crm_cadence_enrollments')
          .select('attendance_id, target_ref')
          .eq('org_id', orgId)
          .eq('cadence_key', 'review_gmn');
        const seenAtt = new Set((existing ?? []).map((e: any) => e.attendance_id).filter(Boolean));
        const seenRef = new Set((existing ?? []).map((e: any) => e.target_ref).filter(Boolean));

        for (const a of attended ?? []) {
          const ph = String(a.phone || '').replace(/\D/g, '');
          const ref = `review:${a.id}`;
          if (ph.length < 10 || seenAtt.has(a.id) || seenRef.has(ref)) continue;
          const pat = await findPatientByPhoneDigits(ph);
          if (pat?.marketing_opt_out || pat?.anonymized_at) continue;
          const off = Number(steps[0]?.offset_hours ?? 2);
          const sendAt = new Date(now.getTime() + off * 3600 * 1000);
          newEnrollments.push({
            org_id: orgId,
            cadence_key: 'review_gmn',
            attendance_id: a.id,
            target_ref: ref,
            phone: ph,
            patient_name: a.patient_name,
            anchor_at: now.toISOString(),
            current_step: 0,
            next_send_at: nextBusiness(sendAt, biz).toISOString(),
            status: 'active',
            metadata: { appt_date: a.appt_date, category: a.category || '' },
          });
        }
        if (!dryRun && newEnrollments.length) {
          await admin.from('crm_cadence_enrollments').upsert(newEnrollments, { onConflict: 'org_id,cadence_key,attendance_id' });
        }
      } else if (cad.key === 'recorrencia_clinica') {
        const minDate = new Date(now.getTime() - 390 * 24 * 3600 * 1000).toISOString().slice(0, 10);
        const { data: allAtt } = await admin
          .from('crm_attendances')
          .select('id, phone, patient_name, appt_date, category, status')
          .eq('org_id', orgId)
          .gte('appt_date', minDate);

        // Última visita por telefone para não disparar retorno para quem já voltou
        const latestByLast8 = new Map<string, string>();
        for (const a of allAtt ?? []) {
          const l8 = String(a.phone || '').replace(/\D/g, '').slice(-8);
          if (!l8 || !a.appt_date) continue;
          const cur = latestByLast8.get(l8);
          if (!cur || a.appt_date > cur) latestByLast8.set(l8, a.appt_date);
        }

        const { data: existing } = await admin
          .from('crm_cadence_enrollments')
          .select('target_ref')
          .eq('org_id', orgId)
          .eq('cadence_key', 'recorrencia_clinica');
        const seenRef = new Set((existing ?? []).map((e: any) => e.target_ref).filter(Boolean));

        for (const a of allAtt ?? []) {
          if (a.status !== 'compareceu' || !a.appt_date) continue;
          const ph = String(a.phone || '').replace(/\D/g, '');
          if (ph.length < 10) continue;
          const cat = String(a.category || '');
          const rule = RECURRENCE_RULES.find((r) => r.re.test(cat));
          if (!rule) continue;

          const ageDays = Math.floor((now.getTime() - new Date(`${a.appt_date}T12:00:00Z`).getTime()) / (24 * 3600 * 1000));
          if (ageDays < rule.days || ageDays > rule.days + 45) continue;

          const latest = latestByLast8.get(ph.slice(-8));
          if (latest && latest > a.appt_date) continue; // já teve atendimento mais recente

          const ref = `recorrencia:${a.id}:${rule.key}`;
          if (seenRef.has(ref)) continue;

          const pat = await findPatientByPhoneDigits(ph);
          if (pat?.marketing_opt_out || pat?.anonymized_at) continue;

          newEnrollments.push({
            org_id: orgId,
            cadence_key: 'recorrencia_clinica',
            attendance_id: a.id,
            target_ref: ref,
            phone: ph,
            patient_name: a.patient_name,
            anchor_at: now.toISOString(),
            current_step: 0,
            next_send_at: nextBusiness(now, biz).toISOString(),
            status: 'active',
            metadata: { procedimento: rule.label, return_days: rule.days, last_appt_date: a.appt_date },
          });
        }
        if (!dryRun && newEnrollments.length) {
          await admin.from('crm_cadence_enrollments').upsert(newEnrollments, { onConflict: 'org_id,cadence_key,target_ref' });
        }
      }

      // --- 2. Roteamento de respostas pendentes do review_gmn (nota 4-5 vs 1-3) ---
      if (cad.key === 'review_gmn') {
        const { data: reviewEnr } = await admin
          .from('crm_cadence_enrollments')
          .select('*')
          .eq('org_id', orgId)
          .eq('cadence_key', 'review_gmn')
          .in('status', ['active', 'responded'])
          .gt('current_step', 0);

        for (const re of reviewEnr ?? []) {
          if (re.metadata?.review_routed) continue;
          const phoneDigits = String(re.phone || '').replace(/\D/g, '');
          const patRow = await findPatientByPhoneDigits(phoneDigits);
          if (!patRow?.id || patRow.marketing_opt_out) continue;

          const sinceAt = re.last_sent_at || re.anchor_at;
          const { data: inboundMsgs } = await admin
            .from('crm_messages')
            .select('id, content, created_at')
            .eq('patient_id', patRow.id)
            .eq('direction', 'inbound')
            .gt('created_at', sinceAt)
            .order('created_at', { ascending: false })
            .limit(3);

          const latestInbound = inboundMsgs?.[0];
          if (!latestInbound) continue;

          const score = parseReviewScore(latestInbound.content);
          if (score == null) continue;

          if (dryRun) {
            allPlan.push({
              cadence_key: 'review_gmn',
              phone: re.phone,
              name: re.patient_name,
              action: score >= 4 ? 'would_route_google_review' : 'would_create_urgent_task',
              score,
            });
            continue;
          }

          if (score >= 4) {
            const replyText = googleReviewUrl
              ? `Que alegria saber disso, ${firstName(re.patient_name)}! 💚 Se puder deixar essa avaliação no nosso Google, ajuda muito outros pacientes: ${googleReviewUrl}`
              : `Que alegria saber disso, ${firstName(re.patient_name)}! 💚 Muito obrigado pela confiança na nossa equipe!`;
            const sendRes = await sendWhatsAppMessage(channel, re.phone, replyText);
            if (sendRes.ok) {
              await admin.from('crm_messages').insert({
                org_id: orgId,
                patient_id: patRow.id,
                channel_id: channel.id,
                direction: 'outbound',
                content: replyText,
                message_type: 'text',
                status: 'sent',
                whatsapp_message_id: sendRes.wamid ?? null,
              });
            }
            await admin.from('crm_cadence_enrollments').update({
              status: 'responded',
              next_send_at: null,
              metadata: { ...(re.metadata ?? {}), review_score: score, review_routed: true, routed_to: 'google_review' },
            }).eq('id', re.id);
          } else {
            await admin.from('crm_tasks').insert({
              org_id: orgId,
              patient_id: patRow.id,
              front: 'pos_venda',
              kind: 'demanda',
              title: `URGENTE: Avaliação pós-consulta nota ${score}/5 (${re.patient_name || patRow.name})`,
              due_at: now.toISOString(),
              origin: 'cadencia',
            });
            const recoveryText = `Obrigado pelo seu feedback sincero, ${firstName(re.patient_name)}. Queremos cuidar da sua experiência com atenção — nossa coordenação vai entrar em contato com você em breve.`;
            const sendRes = await sendWhatsAppMessage(channel, re.phone, recoveryText);
            if (sendRes.ok) {
              await admin.from('crm_messages').insert({
                org_id: orgId,
                patient_id: patRow.id,
                channel_id: channel.id,
                direction: 'outbound',
                content: recoveryText,
                message_type: 'text',
                status: 'sent',
                whatsapp_message_id: sendRes.wamid ?? null,
              });
            }
            await admin.from('crm_cadence_enrollments').update({
              status: 'responded',
              next_send_at: null,
              metadata: { ...(re.metadata ?? {}), review_score: score, review_routed: true, routed_to: 'urgent_task' },
            }).eq('id', re.id);
          }
        }
      }

      // --- 3. Processar envios vencidos (due) da cadência ---
      const { data: due } = await admin
        .from('crm_cadence_enrollments')
        .select('*')
        .eq('org_id', orgId)
        .eq('cadence_key', cad.key)
        .eq('status', 'active')
        .lte('next_send_at', now.toISOString());

      let cadSent = 0;
      let cadStopped = 0;

      for (const e of due ?? []) {
        const phoneDigits = String(e.phone || '').replace(/\D/g, '');
        const last8 = phoneDigits.slice(-8);

        const patRow = await findPatientByPhoneDigits(phoneDigits);
        if (patRow?.marketing_opt_out || patRow?.anonymized_at) {
          if (!dryRun) {
            await admin.from('crm_cadence_enrollments').update({ status: 'stopped', next_send_at: null }).eq('id', e.id);
          }
          cadStopped++;
          allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, action: 'stop', reason: 'opt_out_lgpd' });
          continue;
        }

        const { data: chat } = await admin.from('chats').select('ai_service, consulta_agendada').ilike('phone', `%${last8}`).limit(1).maybeSingle();
        if (String(chat?.ai_service ?? '').startsWith('pause')) {
          if (!dryRun) await admin.from('crm_cadence_enrollments').update({ status: 'paused_human' }).eq('id', e.id);
          cadStopped++;
          allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, action: 'stop', reason: 'humano assumiu (pause)' });
          continue;
        }

        // Checar resposta do paciente em chat_messages ou crm_messages
        const { data: repliesLegacy } = await admin.from('chat_messages')
          .select('id').ilike('phone', `%${last8}`).neq('user_message', '').gt('created_at', e.anchor_at).limit(1);

        let repliedCrm = false;
        if (patRow?.id) {
          const { data: repliesCrm } = await admin.from('crm_messages')
            .select('id').eq('patient_id', patRow.id).eq('direction', 'inbound').gt('created_at', e.anchor_at).limit(1);
          repliedCrm = !!(repliesCrm && repliesCrm.length > 0);
        }

        if ((repliesLegacy && repliesLegacy.length) || repliedCrm) {
          if (!dryRun) await admin.from('crm_cadence_enrollments').update({ status: 'responded', next_send_at: null }).eq('id', e.id);
          cadStopped++;
          allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, action: 'stop', reason: 'paciente respondeu' });
          continue;
        }

        // Condições de parada específicas por cadência
        if (cad.key === 'resgate_falta') {
          const { data: future } = await admin.from('crm_attendances')
            .select('id').eq('org_id', orgId).ilike('phone', `%${last8}`).gte('appt_date', today).neq('status', 'faltou').limit(1);
          if (future && future.length) {
            if (!dryRun) await admin.from('crm_cadence_enrollments').update({ status: 'rescheduled', next_send_at: null }).eq('id', e.id);
            cadStopped++;
            allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, action: 'stop', reason: 'reagendou' });
            continue;
          }
        } else if (cad.key === 'resgate_orcamento') {
          const st = String(patRow?.clinicorp_status || '').toUpperCase();
          if (patRow && !['OPEN', 'FOLLOWUP'].includes(st)) {
            if (!dryRun) await admin.from('crm_cadence_enrollments').update({ status: 'completed', next_send_at: null }).eq('id', e.id);
            cadStopped++;
            allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, action: 'stop', reason: `orcamento_${st || 'encerrado'}` });
            continue;
          }
        } else if (cad.key === 'recorrencia_clinica') {
          const lastAppt = String(e.metadata?.last_appt_date || '');
          const { data: newer } = await admin.from('crm_attendances')
            .select('id').eq('org_id', orgId).ilike('phone', `%${last8}`).gt('appt_date', lastAppt || '1900-01-01').limit(1);
          if (newer && newer.length) {
            if (!dryRun) await admin.from('crm_cadence_enrollments').update({ status: 'rescheduled', next_send_at: null }).eq('id', e.id);
            cadStopped++;
            allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, action: 'stop', reason: 'ja_agendou_retorno' });
            continue;
          }
        }

        const stepDef = steps[e.current_step];
        if (!stepDef) {
          if (!dryRun) await admin.from('crm_cadence_enrollments').update({ status: 'completed', next_send_at: null }).eq('id', e.id);
          continue;
        }

        const amount = Number(patRow?.clinicorp_amount ?? e.metadata?.valor ?? 0);
        const procName = String(e.metadata?.procedimento || 'acompanhamento preventivo');
        const msg = String(stepDef.message)
          .replace(/\{nome\}/g, firstName(e.patient_name))
          .replace(/\{valor\}/g, fmtBRL(amount))
          .replace(/\{parcela_12x\}/g, fmtBRL(amount / 12))
          .replace(/\{procedimento\}/g, procName);

        if (!inWindow) {
          allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, step: stepDef.step, action: 'defer', reason: 'fora do horario comercial' });
          continue;
        }

        if (dryRun) {
          allPlan.push({
            cadence_key: cad.key,
            phone: e.phone,
            name: e.patient_name,
            step: stepDef.step,
            channel: channel?.instance_name ?? channel?.display_name ?? null,
            action: 'would_send',
            message: msg,
          });
          continue;
        }

        if (!channel) {
          allPlan.push({ cadence_key: cad.key, phone: e.phone, action: 'error', reason: 'sem canal WhatsApp' });
          continue;
        }

        const sendRes = await sendWhatsAppMessage(channel, e.phone, msg, {
          templateName: stepDef.template_name,
          templateLanguage: stepDef.template_language,
        });
        if (!sendRes.ok) {
          allPlan.push({ cadence_key: cad.key, phone: e.phone, action: 'error', reason: 'falha no envio WhatsApp', status: sendRes.status });
          continue;
        }

        await admin.from('chat_messages').insert({
          phone: e.phone, user_message: '', bot_message: msg, user_name: e.patient_name || '',
          conversation_id: e.phone, message_type: 'text', app: 'cadence', active: true,
        });
        if (patRow?.id) {
          await admin.from('crm_messages').insert({
            org_id: orgId, patient_id: patRow.id, channel_id: channel.id,
            direction: 'outbound', content: msg, message_type: 'text', status: 'sent',
            whatsapp_message_id: sendRes.wamid ?? null,
          });
        }

        const nextStep = e.current_step + 1;
        const upd: Record<string, unknown> = { current_step: nextStep, last_sent_at: now.toISOString() };
        if (nextStep >= steps.length) {
          upd.status = 'completed';
          upd.next_send_at = null;
        } else {
          const off = Number(steps[nextStep].offset_hours || 0);
          upd.next_send_at = nextBusiness(new Date(new Date(e.anchor_at).getTime() + off * 3600 * 1000), biz).toISOString();
        }
        await admin.from('crm_cadence_enrollments').update(upd).eq('id', e.id);
        cadSent++;
        allPlan.push({ cadence_key: cad.key, phone: e.phone, name: e.patient_name, step: stepDef.step, channel: channel.instance_name ?? channel.display_name, action: 'sent' });
      }

      const enrolledCount = newEnrollments.length;
      const dueCount = (due ?? []).length;
      totalEnrolled += enrolledCount;
      totalDue += dueCount;
      totalSent += cadSent;
      totalStopped += cadStopped;
      byCadence[cad.key] = { enabled: true, enrolled: enrolledCount, due: dueCount, sent: cadSent, stopped: cadStopped };
    }

    // --- 4. Regras de inatividade (`automations` com trigger_type = 'inactivity') ---
    let inactivityRuns = 0;
    if (!requestedKey) {
      const { data: inactRules } = await admin
        .from('automations')
        .select('id, name, conditions, actions, runs_count')
        .eq('org_id', orgId)
        .eq('is_active', true)
        .eq('trigger_type', 'inactivity');

      if (inactRules?.length) {
        const cutoff24h = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
        const cutoff14d = new Date(now.getTime() - 14 * 24 * 3600 * 1000).toISOString();
        const { data: inactivePatients } = await admin
          .from('crm_patients')
          .select('id, name, phone, source, treatment_interest, clinicorp_status, clinicorp_amount, tags, last_message_at, marketing_opt_out, care_status')
          .eq('org_id', orgId)
          .eq('care_status', 'ativo')
          .lte('last_message_at', cutoff24h)
          .gte('last_message_at', cutoff14d)
          .limit(100);

        const defaultCh = pickChannel(['layla', 'recepcao', 'diana']);
        for (const rule of inactRules) {
          let fired = 0;
          for (const pat of inactivePatients ?? []) {
            if (pat.marketing_opt_out || !pat.phone) continue;
            const ctx = {
              source: pat.source ?? '',
              treatment_interest: pat.treatment_interest ?? '',
              clinicorp_status: pat.clinicorp_status ?? '',
              clinicorp_amount: pat.clinicorp_amount ?? 0,
              tags: Array.isArray(pat.tags) ? pat.tags : [],
              last_message_at: pat.last_message_at,
            };
            if (!evaluateAutomationConditions(rule.conditions, ctx)) continue;

            // Evita re-executar a mesma regra para o mesmo paciente desde a última mensagem
            const { data: prevLog } = await admin
              .from('crm_activity_logs')
              .select('id')
              .eq('org_id', orgId)
              .eq('patient_id', pat.id)
              .eq('action', 'automation_inactivity')
              .gte('created_at', pat.last_message_at)
              .limit(1);
            if (prevLog && prevLog.length > 0) continue;

            if (dryRun) {
              allPlan.push({ cadence_key: `automation:${rule.name}`, phone: pat.phone, name: pat.name, action: 'would_run_inactivity' });
              continue;
            }

            for (const act of rule.actions ?? []) {
              const type = String(act?.type ?? '');
              const val = String(act?.value ?? '').trim();
              if (type === 'send_message' && val && defaultCh) {
                const msg = val.replace(/\{nome\}/gi, firstName(pat.name));
                const sr = await sendWhatsAppMessage(defaultCh, pat.phone, msg);
                if (sr.ok) {
                  await admin.from('crm_messages').insert({
                    org_id: orgId,
                    patient_id: pat.id,
                    channel_id: defaultCh.id,
                    direction: 'outbound',
                    content: msg,
                    message_type: 'text',
                    status: 'sent',
                    whatsapp_message_id: sr.wamid ?? null,
                  });
                }
              } else if (type === 'add_tag' && val) {
                const tags = Array.isArray(pat.tags) ? pat.tags : [];
                if (!tags.includes(val)) {
                  await admin.from('crm_patients').update({ tags: [...tags, val] }).eq('id', pat.id);
                }
              } else if (type === 'create_task' || type === 'notify_team') {
                await admin.from('crm_tasks').insert({
                  org_id: orgId,
                  patient_id: pat.id,
                  front: 'crc_leads',
                  kind: 'demanda',
                  title: val || `Inatividade 24h+: ${pat.name}`,
                  due_at: now.toISOString(),
                  origin: 'sistema',
                });
              } else if (type === 'webhook' && /^https?:\/\//i.test(val)) {
                await fetch(val, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ event: 'inactivity', rule_id: rule.id, org_id: orgId, patient_id: pat.id }),
                  signal: AbortSignal.timeout(5000),
                }).catch(() => null);
              }
            }

            await admin.from('crm_activity_logs').insert({
              org_id: orgId,
              patient_id: pat.id,
              action: 'automation_inactivity',
              details: { rule_id: rule.id, rule_name: rule.name },
            });
            fired++;
            inactivityRuns++;
          }
          if (!dryRun && fired > 0) {
            await admin.from('automations').update({ runs_count: Number(rule.runs_count || 0) + fired }).eq('id', rule.id);
          }
        }
      }
    }

    return json({
      ok: true,
      dry_run: dryRun,
      enabled: anyEnabled,
      channel: primaryChannelName,
      enrolled: totalEnrolled,
      due: totalDue,
      sent: totalSent,
      stopped: totalStopped,
      inactivity_runs: inactivityRuns,
      by_cadence: byCadence,
      plan: allPlan,
    });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
