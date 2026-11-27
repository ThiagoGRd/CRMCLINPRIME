// Webhook da WhatsApp Cloud API (Meta). Público (verify_jwt = false): a autenticidade
// vem da assinatura X-Hub-Signature-256 (HMAC do corpo com o App Secret).
// Captura atribuição CTWA/UTM, detecta opt-out LGPD, trata Waitlist ASAP, executa automações e dispara crm_webhooks.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { waIdToLocal, localToWa, phoneCanon, parseMessage } from '../_shared/wa.ts';
import { extractAttribution, isOptOutMessage, evaluateAutomationConditions, signHmacSha256 } from '../_shared/ondas.ts';

const VERIFY_TOKEN = Deno.env.get('WA_VERIFY_TOKEN') ?? '';
const APP_SECRET = Deno.env.get('WA_APP_SECRET') ?? '';
const GRAPH = 'https://graph.facebook.com/v25.0';

async function validSignature(raw: string, header: string | null) {
  if (!APP_SECRET || !header?.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(APP_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const hex = Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
  const got = header.slice(7);
  if (got.length !== hex.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

function firstName(full: unknown): string {
  const t = String(full || '').trim().split(/\s+/)[0] || '';
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : 'tudo bem';
}

function isWaitlistAccept(m: any, content: string): boolean {
  const btnId = String(m?.interactive?.button_reply?.id ?? m?.button?.payload ?? '').trim().toUpperCase();
  if (btnId === 'SIM_VAGA') return true;
  const norm = content
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  return norm === 'sim_vaga' || norm === 'sim vaga' || norm.includes('quero este horario');
}

async function sendCloudText(admin: any, channel: { id: string; phone_number_id?: string | null }, phone: string, text: string) {
  if (!channel.phone_number_id) return null;
  const { data: secret } = await admin.from('channel_secrets').select('access_token').eq('channel_id', channel.id).maybeSingle();
  const token = secret?.access_token ?? Deno.env.get('WA_ACCESS_TOKEN') ?? '';
  if (!token) return null;
  const r = await fetch(`${GRAPH}/${channel.phone_number_id}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: localToWa(phone), type: 'text', text: { body: text } }),
    signal: AbortSignal.timeout(8000),
  });
  const res = await r.json().catch(() => ({}));
  return r.ok ? (res?.messages?.[0]?.id ?? null) : null;
}

async function dispatchWebhooks(admin: any, orgId: string, eventType: string, payloadData: Record<string, unknown>) {
  try {
    const { data: hooks, error } = await admin
      .from('crm_webhooks')
      .select('id, target_url, secret, events')
      .eq('org_id', orgId)
      .eq('is_active', true);
    if (error || !hooks?.length) return;

    const matching = hooks.filter((h: any) => Array.isArray(h.events) && (h.events.includes(eventType) || h.events.includes('*')));
    const now = new Date().toISOString();

    for (const wh of matching) {
      const envelope = { event: eventType, org_id: orgId, timestamp: now, data: payloadData };
      const rawBody = JSON.stringify(envelope);
      let status = 0;
      let ok = false;
      try {
        const sig = wh.secret ? await signHmacSha256(String(wh.secret), rawBody) : '';
        const resp = await fetch(String(wh.target_url), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Webhook-Event': eventType,
            ...(sig ? { 'X-Webhook-Signature': `sha256=${sig}` } : {}),
          },
          body: rawBody,
          signal: AbortSignal.timeout(5000),
        });
        status = resp.status;
        ok = resp.ok;
      } catch {
        status = 0;
        ok = false;
      }
      await admin.from('crm_webhook_deliveries').insert({
        webhook_id: wh.id,
        org_id: orgId,
        event_type: eventType,
        payload: envelope,
        response_status: status || null,
        ok,
      });
      await admin.from('crm_webhooks').update({ last_triggered_at: now, last_status: status || null }).eq('id', wh.id);
    }
  } catch {
    // tabela pode não existir antes da migration
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  if (req.method === 'GET') {
    const ok = VERIFY_TOKEN && url.searchParams.get('hub.mode') === 'subscribe' && url.searchParams.get('hub.verify_token') === VERIFY_TOKEN;
    return ok ? new Response(url.searchParams.get('hub.challenge') ?? '', { status: 200 }) : new Response('forbidden', { status: 403 });
  }
  if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });

  const raw = await req.text();
  if (!(await validSignature(raw, req.headers.get('x-hub-signature-256')))) return new Response('invalid signature', { status: 401 });

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  let body: any;
  try { body = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }

  for (const entry of body.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const v = change.value ?? {};
      const pnid = v.metadata?.phone_number_id;
      if (!pnid) continue;
      const { data: channel } = await admin.from('channels').select('id, org_id, phone_number_id').eq('phone_number_id', pnid).maybeSingle();
      if (!channel) { console.warn('phone_number_id sem canal cadastrado', pnid); continue; }

      try {
        if (change.field === 'messages') {
          const names = Object.fromEntries((v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
          for (const m of v.messages ?? []) await saveMessage(admin, channel, m.from, names[m.from], m, 'inbound');
          for (const s of v.statuses ?? []) {
            await admin.from('crm_messages').update({ status: s.status }).eq('whatsapp_message_id', s.id);
          }
        } else if (change.field === 'smb_message_echoes') {
          for (const m of v.message_echoes ?? []) await saveMessage(admin, channel, m.to, null, m, 'outbound');
        }
      } catch (e) {
        console.error('erro processando evento', change.field, e);
      }
    }
  }
  return new Response('ok', { status: 200 });
});

async function saveMessage(
  admin: any,
  channel: { id: string; org_id: string; phone_number_id?: string | null },
  waId: string,
  name: string | null,
  m: any,
  direction: 'inbound' | 'outbound',
) {
  const p = parseMessage(m);
  const ts = m.timestamp ? new Date(Number(m.timestamp) * 1000).toISOString() : new Date().toISOString();
  const attr = direction === 'inbound' ? extractAttribution({ referral: m.referral, text: p.content }) : null;

  // Verifica idempotência antes para não re-disparar automações/webhooks em reenvios da Meta
  let alreadyExists = false;
  if (m.id) {
    const { data: dup } = await admin.from('crm_messages').select('id').eq('whatsapp_message_id', m.id).maybeSingle();
    alreadyExists = Boolean(dup?.id);
  }

  const { patient, isNew } = await findOrCreatePatient(admin, channel.org_id, waId, name, direction, ts, attr);
  const patientId = patient.id as string;

  const { error } = await admin.from('crm_messages').upsert({
    org_id: channel.org_id,
    patient_id: patientId,
    channel_id: channel.id,
    direction,
    content: p.content,
    message_type: p.type,
    status: direction === 'inbound' ? 'received' : 'sent',
    whatsapp_message_id: m.id,
    created_at: ts,
    media_url: p.mediaId ? `wa-media:${p.mediaId}` : null,
    media_mime: p.mime,
  }, { onConflict: 'whatsapp_message_id', ignoreDuplicates: true });
  if (error) throw error;

  const patUpdates: Record<string, unknown> = { last_message_at: ts };
  if (direction === 'outbound' && !patient.first_response_at) patUpdates.first_response_at = ts;
  const { error: patUpdErr } = await admin.from('crm_patients').update(patUpdates).eq('id', patientId);
  if (patUpdErr && patUpdates.first_response_at) {
    await admin.from('crm_patients').update({ last_message_at: ts }).eq('id', patientId);
  }

  if (alreadyExists) return;

  if (isNew) {
    await dispatchWebhooks(admin, channel.org_id, 'patient.created', {
      patient_id: patientId,
      name: patient.name,
      phone: patient.phone,
      source: patient.source,
      ctwa_clid: attr?.ctwa_clid ?? null,
      utm_campaign: attr?.utm_campaign ?? null,
    });
  }

  if (direction !== 'inbound') return;

  // 1) Opt-out LGPD automático
  if (isOptOutMessage(p.content)) {
    const nowIso = new Date().toISOString();
    const { error: optErr } = await admin
      .from('crm_patients')
      .update({ marketing_opt_out: true, opt_out_at: nowIso, consent_status: 'revoked' })
      .eq('id', patientId);
    if (!optErr) {
      patient.marketing_opt_out = true;
    }
    try {
      const canon = phoneCanon(patient.phone);
      await admin
        .from('crm_cadence_enrollments')
        .update({ status: 'stopped', next_send_at: null })
        .eq('org_id', channel.org_id)
        .eq('status', 'active')
        .or(`target_ref.eq.${patientId},phone.ilike.%${String(patient.phone).slice(-8)}`);
      if (canon) {
        await admin.from('crm_activity_logs').insert({
          org_id: channel.org_id,
          patient_id: patientId,
          action: 'patient_opt_out',
          details: { source: 'whatsapp_webhook', message: p.content },
        });
      }
    } catch {
      // ignora se colunas/tabelas ainda não existem
    }
  }

  // 2) Waitlist ASAP (SIM_VAGA / "Quero este horário")
  if (isWaitlistAccept(m, p.content)) {
    await handleWaitlistAcceptance(admin, channel, patient);
  }

  // 3) Regras ativas de automations (new_contact / new_message)
  await runInboundAutomations(admin, channel, patient, p.content, isNew);

  // 4) Webhook message.received
  await dispatchWebhooks(admin, channel.org_id, 'message.received', {
    patient_id: patientId,
    channel_id: channel.id,
    message_id: m.id,
    content: p.content,
    message_type: p.type,
    timestamp: ts,
  });
}

async function handleWaitlistAcceptance(
  admin: any,
  channel: { id: string; org_id: string; phone_number_id?: string | null },
  patient: Record<string, any>,
) {
  try {
    const last8 = String(patient.phone || '').replace(/\D/g, '').slice(-8);
    const { data: offeredRows } = await admin
      .from('crm_waitlist')
      .select('*')
      .eq('org_id', channel.org_id)
      .eq('status', 'offered')
      .or(`patient_id.eq.${patient.id},phone.ilike.%${last8}`)
      .order('offered_at', { ascending: false })
      .limit(1);

    const row = offeredRows?.[0];
    if (!row) return;

    // Verifica se outra pessoa já reservou o mesmo slot
    const slotKey = row.offered_slot?.appointment_id || `${row.offered_slot?.date || ''}:${row.offered_slot?.time || ''}`;
    if (slotKey && slotKey !== ':') {
      const { data: alreadyBooked } = await admin
        .from('crm_waitlist')
        .select('id, offered_slot')
        .eq('org_id', channel.org_id)
        .eq('status', 'booked')
        .limit(20);
      const conflict = (alreadyBooked ?? []).some((b: any) => {
        const k = b.offered_slot?.appointment_id || `${b.offered_slot?.date || ''}:${b.offered_slot?.time || ''}`;
        return k === slotKey;
      });
      if (conflict) {
        await admin.from('crm_waitlist').update({ status: 'waiting', offered_slot: null }).eq('id', row.id);
        await sendCloudText(
          admin,
          channel,
          patient.phone,
          `Olá ${firstName(patient.name)}, essa vaga acabou de ser preenchida por outro paciente, mas você continua como prioridade na nossa lista de espera!`,
        );
        return;
      }
    }

    const { data: booked } = await admin
      .from('crm_waitlist')
      .update({ status: 'booked' })
      .eq('id', row.id)
      .eq('status', 'offered')
      .select('id')
      .maybeSingle();

    if (!booked) return;

    const slot = row.offered_slot ?? {};
    const slotLabel = [slot.date, slot.time].filter(Boolean).join(' às ') || 'vaga liberada';
    await admin.from('crm_tasks').insert({
      org_id: channel.org_id,
      patient_id: patient.id,
      front: 'recepcao',
      kind: 'demanda',
      title: `Confirmar encaixe ASAP (${slotLabel}): ${patient.name}`,
      due_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      origin: 'sistema',
    });

    await sendCloudText(
      admin,
      channel,
      patient.phone,
      `Perfeito, ${firstName(patient.name)}! Reservamos sua solicitação para ${slotLabel}. Nossa recepção vai confirmar os detalhes com você em instantes.`,
    );
  } catch {
    // tabela crm_waitlist pode não existir antes da migration
  }
}

async function runInboundAutomations(
  admin: any,
  channel: { id: string; org_id: string; phone_number_id?: string | null },
  patient: Record<string, any>,
  content: string,
  isNew: boolean,
) {
  try {
    const triggers = isNew ? ['new_contact', 'new_message'] : ['new_message'];
    const { data: rules } = await admin
      .from('automations')
      .select('id, name, trigger_type, conditions, actions, runs_count')
      .eq('org_id', channel.org_id)
      .eq('is_active', true)
      .in('trigger_type', triggers);

    if (!rules?.length) return;

    const context = {
      source: patient.source ?? '',
      utm_campaign: patient.utm_campaign ?? '',
      treatment_interest: patient.treatment_interest ?? '',
      clinicorp_status: patient.clinicorp_status ?? '',
      clinicorp_amount: patient.clinicorp_amount ?? 0,
      tags: Array.isArray(patient.tags) ? patient.tags : [],
      channel: 'whatsapp_cloud',
      text: content,
      message: content,
    };

    for (const rule of rules) {
      if (!evaluateAutomationConditions(rule.conditions, context)) continue;

      for (const action of rule.actions ?? []) {
        const type = String(action?.type ?? '');
        const val = String(action?.value ?? '').trim();
        if (!type) continue;

        if (type === 'send_message' && val && !patient.marketing_opt_out) {
          const msg = val.replace(/\{nome\}/gi, firstName(patient.name));
          const wamid = await sendCloudText(admin, channel, patient.phone, msg);
          if (wamid) {
            await admin.from('crm_messages').insert({
              org_id: channel.org_id,
              patient_id: patient.id,
              channel_id: channel.id,
              direction: 'outbound',
              content: msg,
              message_type: 'text',
              status: 'sent',
              whatsapp_message_id: wamid,
            });
          }
        } else if (type === 'add_tag' && val) {
          const curTags = Array.isArray(patient.tags) ? patient.tags : [];
          if (!curTags.includes(val)) {
            const nextTags = [...curTags, val];
            await admin.from('crm_patients').update({ tags: nextTags }).eq('id', patient.id);
            patient.tags = nextTags;
          }
        } else if (type === 'move_stage' && val) {
          const { data: stage } = await admin
            .from('crm_pipeline_stages')
            .select('id')
            .eq('org_id', channel.org_id)
            .ilike('name', val)
            .limit(1)
            .maybeSingle();
          if (stage?.id) {
            await admin.from('crm_deals').update({ stage_id: stage.id, moved_at: new Date().toISOString() }).eq('patient_id', patient.id).eq('org_id', channel.org_id);
          }
        } else if ((type === 'create_task' || type === 'notify_team')) {
          await admin.from('crm_tasks').insert({
            org_id: channel.org_id,
            patient_id: patient.id,
            front: 'crc_leads',
            kind: 'demanda',
            title: val || `Automação: ${rule.name}`,
            due_at: new Date(Date.now() + 3600 * 1000).toISOString(),
            origin: 'sistema',
          });
        } else if (type === 'webhook' && /^https?:\/\//i.test(val)) {
          await fetch(val, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ event: rule.trigger_type, rule_id: rule.id, org_id: channel.org_id, patient_id: patient.id, message: content }),
            signal: AbortSignal.timeout(5000),
          }).catch(() => null);
        }
      }

      await admin.from('automations').update({ runs_count: Number(rule.runs_count || 0) + 1 }).eq('id', rule.id);
    }
  } catch (e) {
    console.error('runInboundAutomations erro', e);
  }
}

async function findOrCreatePatient(
  admin: any,
  orgId: string,
  waId: string,
  name: string | null,
  direction: 'inbound' | 'outbound',
  ts: string,
  attr: ReturnType<typeof extractAttribution> | null,
): Promise<{ patient: Record<string, any>; isNew: boolean }> {
  const phone = waIdToLocal(waId);
  const canon = phoneCanon(phone);
  const { data: found } = await admin.rpc('find_patient_by_phone', { p_org: orgId, p_canon: canon });

  if (found) {
    let existing: Record<string, any> | null = null;
    const { data: pFull, error: pErr } = await admin
      .from('crm_patients')
      .select('id, org_id, name, phone, source, treatment_interest, clinicorp_status, clinicorp_amount, tags, ctwa_clid, ad_id, ad_headline, utm_campaign, first_inbound_at, first_response_at, marketing_opt_out')
      .eq('id', found)
      .single();
    if (!pErr && pFull) {
      existing = pFull;
    } else {
      const { data: pBase } = await admin
        .from('crm_patients')
        .select('id, org_id, name, phone, source, treatment_interest, clinicorp_status, clinicorp_amount, tags')
        .eq('id', found)
        .single();
      existing = pBase;
    }

    if (existing && direction === 'inbound') {
      const patch: Record<string, unknown> = {};
      if (!existing.first_inbound_at) patch.first_inbound_at = ts;
      if (attr?.ctwa_clid && !existing.ctwa_clid) patch.ctwa_clid = attr.ctwa_clid;
      if (attr?.ad_id && !existing.ad_id) patch.ad_id = attr.ad_id;
      if (attr?.ad_headline && !existing.ad_headline) patch.ad_headline = attr.ad_headline;
      if (attr?.utm_campaign && !existing.utm_campaign) patch.utm_campaign = attr.utm_campaign;
      if (Object.keys(patch).length > 0) {
        const { error: uErr } = await admin.from('crm_patients').update(patch).eq('id', existing.id);
        if (!uErr) Object.assign(existing, patch);
      }
    }

    return { patient: existing ?? { id: found, org_id: orgId, name: name || phone, phone, source: 'Whatsapp' }, isNew: false };
  }

  const baseInsert = { org_id: orgId, name: name || phone, phone, source: 'Whatsapp', channel: 'whatsapp' };
  const richInsert = {
    ...baseInsert,
    ...(attr?.ctwa_clid ? { ctwa_clid: attr.ctwa_clid } : {}),
    ...(attr?.ad_id ? { ad_id: attr.ad_id } : {}),
    ...(attr?.ad_headline ? { ad_headline: attr.ad_headline } : {}),
    ...(attr?.utm_source ? { utm_source: attr.utm_source } : {}),
    ...(attr?.utm_medium ? { utm_medium: attr.utm_medium } : {}),
    ...(attr?.utm_campaign ? { utm_campaign: attr.utm_campaign } : {}),
    ...(attr?.gclid ? { gclid: attr.gclid } : {}),
    ...(direction === 'inbound' ? { first_inbound_at: ts } : {}),
  };

  let created: Record<string, any> | null = null;
  let createErr: any = null;
  ({ data: created, error: createErr } = await admin.from('crm_patients').insert(richInsert).select('id, org_id, name, phone, source, tags').single());

  if (createErr) {
    // Fallback seguro caso colunas novas ainda não existam no banco
    ({ data: created, error: createErr } = await admin.from('crm_patients').insert(baseInsert).select('id, org_id, name, phone, source, tags').single());
  }

  if (createErr) {
    const { data: again } = await admin.rpc('find_patient_by_phone', { p_org: orgId, p_canon: canon });
    if (again) {
      const { data: pBase } = await admin.from('crm_patients').select('id, org_id, name, phone, source, tags').eq('id', again).single();
      return { patient: pBase ?? { id: again, org_id: orgId, name: name || phone, phone, source: 'Whatsapp' }, isNew: false };
    }
    throw createErr;
  }

  const { data: stage } = await admin.from('crm_pipeline_stages').select('id').eq('org_id', orgId).order('position').limit(1).maybeSingle();
  if (stage) await admin.from('crm_deals').insert({ org_id: orgId, patient_id: created!.id, stage_id: stage.id });
  return { patient: created!, isNew: true };
}
