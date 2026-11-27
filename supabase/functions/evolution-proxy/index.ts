import { createClient } from 'jsr:@supabase/supabase-js@2';
import { waIdToLocal, localToWa, phoneCanon } from '../_shared/wa.ts';
import { extractAttribution, isOptOutMessage, evaluateAutomationConditions, signHmacSha256 } from '../_shared/ondas.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-system-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json' },
  });
}

const SOURCE_BY_INSTANCE: Record<string, string> = {
  recepcao: 'WhatsApp Recepção',
  layla: 'WhatsApp CRC (Layla)',
  diana: 'WhatsApp Comercial (Diana)',
  thiago: 'WhatsApp Diretoria',
};

function firstName(full: unknown): string {
  const t = String(full || '').trim().split(/\s+/)[0] || '';
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : 'tudo bem';
}

function isWaitlistAccept(text: string): boolean {
  const norm = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  return norm === 'sim_vaga' || norm === 'sim vaga' || norm.includes('quero este horario');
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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    );

    const { data: settingsRows } = await supabaseAdmin.from('platform_settings').select('key, value');
    const settings = Object.fromEntries((settingsRows ?? []).map((r: any) => [r.key, r.value]));
    const EVO = settings.evolution_url;
    const KEY = settings.evolution_global_key;
    const VPS_BRIDGE = settings.vps_bridge_url || 'https://evolution.clinprime.shop/crm-bridge';
    const SYSTEM_KEY = settings.cadence_secret;

    const body = await req.json().catch(() => ({}));
    const { action, payload = {} } = body;

    // --- Rota de sistema (chamada pelo daemon vps-crm-sync.py na VPS) ---
    const reqSystemKey = req.headers.get('x-system-key');
    if (reqSystemKey && SYSTEM_KEY && reqSystemKey === SYSTEM_KEY) {
      const orgId = payload.org_id || '00000000-0000-0000-0000-000000000001';

      if (action === 'vps_sync') {
        const now = new Date().toISOString();
        const { data: channels } = await supabaseAdmin
          .from('channels')
          .select('id, instance_name, status, config')
          .eq('org_id', orgId);

        const chByInstance = new Map<string, any>();
        for (const ch of channels ?? []) {
          if (ch.instance_name) chByInstance.set(ch.instance_name, ch);
        }

        // 1. Atualizar status das pontes da VPS
        const statuses = (payload.statuses ?? {}) as Record<string, string>;
        for (const [inst, st] of Object.entries(statuses)) {
          const ch = chByInstance.get(inst);
          if (ch) {
            const normStatus = st === 'connected' ? 'connected' : 'disconnected';
            await supabaseAdmin
              .from('channels')
              .update({ status: normStatus, updated_at: now })
              .eq('id', ch.id);
          }
        }

        const { data: firstStage } = await supabaseAdmin
          .from('crm_pipeline_stages')
          .select('id')
          .eq('org_id', orgId)
          .order('position', { ascending: true })
          .limit(1)
          .maybeSingle();

        type CachedPat = {
          id: string;
          name: string;
          phone?: string;
          source?: string;
          treatment_interest?: string | null;
          clinicorp_status?: string | null;
          clinicorp_amount?: number | null;
          tags?: string[] | null;
          last_message_at: string | null;
          chat_session_id: string | null;
          first_inbound_at?: string | null;
          ctwa_clid?: string | null;
          ad_id?: string | null;
          ad_headline?: string | null;
          utm_campaign?: string | null;
          marketing_opt_out?: boolean;
        };

        const patientCache = new Map<string, CachedPat>();
        const patientUpdates = new Map<string, Record<string, unknown>>();
        const newPatientEvents: Array<{ patient: CachedPat; attr: ReturnType<typeof extractAttribution> }> = [];

        async function resolvePatient(
          rawPhone: string,
          contactName: string | null,
          instanceName: string,
          chatId: string | null,
          msgIso: string,
          fromOwner: boolean,
          attr: ReturnType<typeof extractAttribution>,
        ): Promise<{ patient: CachedPat; isNew: boolean } | null> {
          const localPhone = waIdToLocal(rawPhone);
          const canon = phoneCanon(localPhone);
          if (!canon) return null;

          let pat = patientCache.get(canon);
          if (!pat) {
            const { data: foundId } = await supabaseAdmin.rpc('find_patient_by_phone', {
              p_org: orgId,
              p_canon: canon,
            });
            if (foundId) {
              const { data: exFull, error: exErr } = await supabaseAdmin
                .from('crm_patients')
                .select('id, name, phone, source, treatment_interest, clinicorp_status, clinicorp_amount, tags, last_message_at, chat_session_id, first_inbound_at, ctwa_clid, ad_id, ad_headline, utm_campaign, marketing_opt_out')
                .eq('id', foundId)
                .maybeSingle();
              if (!exErr && exFull) {
                pat = exFull;
              } else {
                const { data: exBase } = await supabaseAdmin
                  .from('crm_patients')
                  .select('id, name, phone, source, treatment_interest, clinicorp_status, clinicorp_amount, tags, last_message_at, chat_session_id')
                  .eq('id', foundId)
                  .maybeSingle();
                if (exBase) pat = exBase;
              }
              if (pat) patientCache.set(canon, pat);
            }
          }

          const cleanContactName = contactName && !/^\+?\d+$/.test(contactName.replace(/\s+/g, '')) ? contactName.trim() : null;

          if (pat) {
            const u = patientUpdates.get(pat.id) ?? {};
            if (!pat.last_message_at || msgIso > pat.last_message_at) {
              u.last_message_at = msgIso;
              pat.last_message_at = msgIso;
            }
            if (cleanContactName && (/^\+?\d+$/.test((pat.name || '').replace(/\D/g, '')) || pat.name === localPhone)) {
              u.name = cleanContactName;
              pat.name = cleanContactName;
            }
            if (chatId && chatId !== pat.chat_session_id) {
              u.chat_session_id = chatId;
              pat.chat_session_id = chatId;
            }
            if (!fromOwner) {
              if (!pat.first_inbound_at) {
                u.first_inbound_at = msgIso;
                pat.first_inbound_at = msgIso;
              }
              if (attr.ctwa_clid && !pat.ctwa_clid) { u.ctwa_clid = attr.ctwa_clid; pat.ctwa_clid = attr.ctwa_clid; }
              if (attr.ad_id && !pat.ad_id) { u.ad_id = attr.ad_id; pat.ad_id = attr.ad_id; }
              if (attr.ad_headline && !pat.ad_headline) { u.ad_headline = attr.ad_headline; pat.ad_headline = attr.ad_headline; }
              if (attr.utm_campaign && !pat.utm_campaign) { u.utm_campaign = attr.utm_campaign; pat.utm_campaign = attr.utm_campaign; }
            }
            if (Object.keys(u).length > 0) patientUpdates.set(pat.id, u);
            return { patient: pat, isNew: false };
          }

          const sourceLabel = SOURCE_BY_INSTANCE[instanceName] || 'Whatsapp';
          const baseRow = {
            org_id: orgId,
            name: cleanContactName || localPhone,
            phone: localPhone,
            source: sourceLabel,
            channel: 'whatsapp',
            chat_session_id: chatId,
            last_message_at: msgIso,
          };
          const richRow = {
            ...baseRow,
            ...(attr.ctwa_clid ? { ctwa_clid: attr.ctwa_clid } : {}),
            ...(attr.ad_id ? { ad_id: attr.ad_id } : {}),
            ...(attr.ad_headline ? { ad_headline: attr.ad_headline } : {}),
            ...(attr.utm_source ? { utm_source: attr.utm_source } : {}),
            ...(attr.utm_medium ? { utm_medium: attr.utm_medium } : {}),
            ...(attr.utm_campaign ? { utm_campaign: attr.utm_campaign } : {}),
            ...(attr.gclid ? { gclid: attr.gclid } : {}),
            ...(!fromOwner ? { first_inbound_at: msgIso } : {}),
          };

          let created: CachedPat | null = null;
          let createErr: any = null;
          ({ data: created, error: createErr } = await supabaseAdmin
            .from('crm_patients')
            .insert(richRow)
            .select('id, name, phone, source, last_message_at, chat_session_id')
            .single());

          if (createErr) {
            // Fallback seguro caso colunas novas ainda não existam
            ({ data: created, error: createErr } = await supabaseAdmin
              .from('crm_patients')
              .insert(baseRow)
              .select('id, name, phone, source, last_message_at, chat_session_id')
              .single());
          }

          if (createErr || !created) {
            const { data: retryId } = await supabaseAdmin.rpc('find_patient_by_phone', { p_org: orgId, p_canon: canon });
            if (!retryId) return null;
            const retryPat: CachedPat = { id: retryId, name: cleanContactName || localPhone, phone: localPhone, source: sourceLabel, last_message_at: msgIso, chat_session_id: chatId };
            return { patient: retryPat, isNew: false };
          }

          patientCache.set(canon, created);
          if (firstStage?.id) {
            await supabaseAdmin.from('crm_deals').insert({
              org_id: orgId,
              patient_id: created.id,
              stage_id: firstStage.id,
            });
          }
          newPatientEvents.push({ patient: created, attr });
          return { patient: created, isNew: true };
        }

        // 2. Processar lote de mensagens sincronizadas da VPS (bulk upsert)
        const incomingMsgs = Array.isArray(payload.messages) ? payload.messages : [];
        const msgByWamid = new Map<string, Record<string, unknown>>();
        const realtimeInboundEvents: Array<{
          wamid: string;
          patient: CachedPat;
          channel: any;
          content: string;
          msgType: string;
          msgIso: string;
          isNew: boolean;
        }> = [];

        for (const item of incomingMsgs) {
          const instanceName = String(item.instance || '');
          const ch = chByInstance.get(instanceName);
          if (!ch || !item.phone || !item.wamid) continue;

          const msgIso = item.timestamp
            ? new Date(Number(item.timestamp) * 1000).toISOString()
            : now;
          const content = String(item.content || '[mensagem]');
          const fromOwner = Boolean(item.from_owner);

          const attr = extractAttribution({
            referral: item.referral ?? {
              ctwa_clid: item.ctwa_clid,
              ad_id: item.ad_id,
              headline: item.ad_title,
            },
            text: content,
          });
          if (item.ctwa_clid && !attr.ctwa_clid) attr.ctwa_clid = String(item.ctwa_clid).trim();
          if (item.ad_id && !attr.ad_id) attr.ad_id = String(item.ad_id).trim();
          if (item.ad_title && !attr.ad_headline) attr.ad_headline = String(item.ad_title).trim();

          const resolved = await resolvePatient(
            String(item.phone),
            item.sender_name || item.chat_label || null,
            instanceName,
            item.chat_id || null,
            msgIso,
            fromOwner,
            attr,
          );
          if (!resolved) continue;

          const wamid = String(item.wamid);
          const msgType = String(item.message_type || 'text');
          msgByWamid.set(wamid, {
            org_id: orgId,
            patient_id: resolved.patient.id,
            channel_id: ch.id,
            direction: fromOwner ? 'outbound' : 'inbound',
            content,
            message_type: msgType,
            status: fromOwner ? 'sent' : 'received',
            whatsapp_message_id: wamid,
            created_at: msgIso,
          });

          const isRecent = Math.abs(Date.now() - new Date(msgIso).getTime()) < 30 * 60 * 1000;
          if (!fromOwner && isRecent) {
            realtimeInboundEvents.push({
              wamid,
              patient: resolved.patient,
              channel: ch,
              content,
              msgType,
              msgIso,
              isNew: resolved.isNew,
            });
          }
        }

        // Identifica mensagens que ainda não existiam no banco antes do upsert (evita re-disparo em áudio re-sincronizado)
        const existingWamids = new Set<string>();
        const wamidsToCheck = realtimeInboundEvents.map((e) => e.wamid);
        if (wamidsToCheck.length > 0) {
          const { data: existingRows } = await supabaseAdmin
            .from('crm_messages')
            .select('whatsapp_message_id')
            .in('whatsapp_message_id', wamidsToCheck);
          for (const er of existingRows ?? []) {
            if (er.whatsapp_message_id) existingWamids.add(er.whatsapp_message_id);
          }
        }

        const msgRows = Array.from(msgByWamid.values());
        let synced = 0;
        if (msgRows.length > 0) {
          const { error: msgErr } = await supabaseAdmin
            .from('crm_messages')
            .upsert(msgRows, { onConflict: 'whatsapp_message_id' });
          if (!msgErr) synced = msgRows.length;
        }

        const updateEntries = Array.from(patientUpdates.entries());
        for (let i = 0; i < updateEntries.length; i += 25) {
          const chunk = updateEntries.slice(i, i + 25);
          await Promise.all(
            chunk.map(async ([patId, u]) => {
              const { error: uErr } = await supabaseAdmin.from('crm_patients').update(u).eq('id', patId);
              if (uErr) {
                // Fallback seguro caso colunas novas ainda não existam
                const safeU: Record<string, unknown> = {};
                if (u.last_message_at !== undefined) safeU.last_message_at = u.last_message_at;
                if (u.name !== undefined) safeU.name = u.name;
                if (u.chat_session_id !== undefined) safeU.chat_session_id = u.chat_session_id;
                if (Object.keys(safeU).length > 0) {
                  await supabaseAdmin.from('crm_patients').update(safeU).eq('id', patId);
                }
              }
            }),
          );
        }

        // Webhooks patient.created
        for (const np of newPatientEvents) {
          await dispatchWebhooks(supabaseAdmin, orgId, 'patient.created', {
            patient_id: np.patient.id,
            name: np.patient.name,
            phone: np.patient.phone,
            source: np.patient.source,
            ctwa_clid: np.attr.ctwa_clid,
            utm_campaign: np.attr.utm_campaign,
          });
        }

        // Processar eventos inbound novos em tempo real (opt-out LGPD, Waitlist ASAP, automations, webhooks)
        const freshInbound = realtimeInboundEvents.filter((e) => !existingWamids.has(e.wamid));
        if (freshInbound.length > 0) {
          const { data: activeRules } = await supabaseAdmin
            .from('automations')
            .select('id, name, trigger_type, conditions, actions, runs_count')
            .eq('org_id', orgId)
            .eq('is_active', true)
            .in('trigger_type', ['new_contact', 'new_message']);

          for (const ev of freshInbound) {
            const pat = ev.patient;

            // a) Opt-out LGPD automático
            if (isOptOutMessage(ev.content)) {
              const { error: optErr } = await supabaseAdmin
                .from('crm_patients')
                .update({ marketing_opt_out: true, opt_out_at: now, consent_status: 'revoked' })
                .eq('id', pat.id);
              if (!optErr) pat.marketing_opt_out = true;
              try {
                await supabaseAdmin
                  .from('crm_cadence_enrollments')
                  .update({ status: 'stopped', next_send_at: null })
                  .eq('org_id', orgId)
                  .eq('status', 'active')
                  .or(`target_ref.eq.${pat.id},phone.ilike.%${String(pat.phone || '').slice(-8)}`);
                await supabaseAdmin.from('crm_activity_logs').insert({
                  org_id: orgId,
                  patient_id: pat.id,
                  action: 'patient_opt_out',
                  details: { source: 'evolution_proxy', message: ev.content },
                });
              } catch { /* ignora */ }
            }

            // b) Waitlist ASAP
            if (isWaitlistAccept(ev.content)) {
              try {
                const last8 = String(pat.phone || '').replace(/\D/g, '').slice(-8);
                const { data: offeredRows } = await supabaseAdmin
                  .from('crm_waitlist')
                  .select('*')
                  .eq('org_id', orgId)
                  .eq('status', 'offered')
                  .or(`patient_id.eq.${pat.id},phone.ilike.%${last8}`)
                  .order('offered_at', { ascending: false })
                  .limit(1);
                const wl = offeredRows?.[0];
                if (wl) {
                  const { data: booked } = await supabaseAdmin
                    .from('crm_waitlist')
                    .update({ status: 'booked' })
                    .eq('id', wl.id)
                    .eq('status', 'offered')
                    .select('id')
                    .maybeSingle();
                  if (booked) {
                    const slot = wl.offered_slot ?? {};
                    const slotLabel = [slot.date, slot.time].filter(Boolean).join(' às ') || 'vaga liberada';
                    await supabaseAdmin.from('crm_tasks').insert({
                      org_id: orgId,
                      patient_id: pat.id,
                      front: 'recepcao',
                      kind: 'demanda',
                      title: `Confirmar encaixe ASAP (${slotLabel}): ${pat.name}`,
                      due_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
                      origin: 'sistema',
                    });
                    await supabaseAdmin.from('crm_messages').insert({
                      org_id: orgId,
                      patient_id: pat.id,
                      channel_id: ev.channel.id,
                      direction: 'outbound',
                      content: `Perfeito, ${firstName(pat.name)}! Reservamos sua solicitação para ${slotLabel}. Nossa recepção vai confirmar com você em instantes.`,
                      message_type: 'text',
                      status: 'queued',
                      whatsapp_message_id: `${ev.channel.instance_name}:wl-${crypto.randomUUID()}`,
                    });
                  }
                }
              } catch { /* ignora se crm_waitlist ainda não existe */ }
            }

            // c) Automações (new_contact / new_message)
            if (activeRules?.length) {
              const ctx = {
                source: pat.source ?? '',
                utm_campaign: pat.utm_campaign ?? '',
                treatment_interest: pat.treatment_interest ?? '',
                clinicorp_status: pat.clinicorp_status ?? '',
                clinicorp_amount: pat.clinicorp_amount ?? 0,
                tags: Array.isArray(pat.tags) ? pat.tags : [],
                channel: 'whatsapp',
                text: ev.content,
                message: ev.content,
              };
              const eligibleTriggers = ev.isNew ? new Set(['new_contact', 'new_message']) : new Set(['new_message']);

              for (const rule of activeRules) {
                if (!eligibleTriggers.has(String(rule.trigger_type))) continue;
                if (!evaluateAutomationConditions(rule.conditions, ctx)) continue;
                for (const act of rule.actions ?? []) {
                  const type = String(act?.type ?? '');
                  const val = String(act?.value ?? '').trim();
                  if (type === 'send_message' && val && !pat.marketing_opt_out) {
                    const msg = val.replace(/\{nome\}/gi, firstName(pat.name));
                    await supabaseAdmin.from('crm_messages').insert({
                      org_id: orgId,
                      patient_id: pat.id,
                      channel_id: ev.channel.id,
                      direction: 'outbound',
                      content: msg,
                      message_type: 'text',
                      status: 'queued',
                      whatsapp_message_id: `${ev.channel.instance_name}:auto-${crypto.randomUUID()}`,
                    });
                  } else if (type === 'add_tag' && val) {
                    const curTags = Array.isArray(pat.tags) ? pat.tags : [];
                    if (!curTags.includes(val)) {
                      const nextTags = [...curTags, val];
                      await supabaseAdmin.from('crm_patients').update({ tags: nextTags }).eq('id', pat.id);
                      pat.tags = nextTags;
                    }
                  } else if (type === 'move_stage' && val) {
                    const { data: st } = await supabaseAdmin
                      .from('crm_pipeline_stages')
                      .select('id')
                      .eq('org_id', orgId)
                      .ilike('name', val)
                      .limit(1)
                      .maybeSingle();
                    if (st?.id) {
                      await supabaseAdmin.from('crm_deals').update({ stage_id: st.id, moved_at: now }).eq('patient_id', pat.id).eq('org_id', orgId);
                    }
                  } else if (type === 'create_task' || type === 'notify_team') {
                    await supabaseAdmin.from('crm_tasks').insert({
                      org_id: orgId,
                      patient_id: pat.id,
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
                      body: JSON.stringify({ event: rule.trigger_type, rule_id: rule.id, org_id: orgId, patient_id: pat.id, message: ev.content }),
                      signal: AbortSignal.timeout(5000),
                    }).catch(() => null);
                  }
                }
                await supabaseAdmin.from('automations').update({ runs_count: Number(rule.runs_count || 0) + 1 }).eq('id', rule.id);
              }
            }

            // d) Webhook message.received
            await dispatchWebhooks(supabaseAdmin, orgId, 'message.received', {
              patient_id: pat.id,
              channel_id: ev.channel.id,
              message_id: ev.wamid,
              content: ev.content,
              message_type: ev.msgType,
              timestamp: ev.msgIso,
            });
          }
        }

        // 3. Buscar mensagens outbound em fila ('queued') para envio pela VPS
        const { data: queuedRows } = await supabaseAdmin
          .from('crm_messages')
          .select('id, patient_id, channel_id, content, created_at')
          .eq('org_id', orgId)
          .eq('direction', 'outbound')
          .eq('status', 'queued')
          .order('created_at', { ascending: true })
          .limit(20);

        const queuedOutbound = [];
        for (const q of queuedRows ?? []) {
          const { data: pat } = await supabaseAdmin
            .from('crm_patients')
            .select('phone, chat_session_id')
            .eq('id', q.patient_id)
            .maybeSingle();
          const ch = (channels ?? []).find((c: any) => c.id === q.channel_id) ?? chByInstance.get('recepcao');
          if (pat?.phone && ch?.instance_name) {
            queuedOutbound.push({
              id: q.id,
              instance: ch.instance_name,
              phone: localToWa(pat.phone),
              chat_id: pat.chat_session_id,
              text: q.content,
            });
          }
        }

        return json({ ok: true, synced, queued_outbound: queuedOutbound });
      }

      if (action === 'vps_ack_outbound') {
        const { message_id, ok, wamid } = payload;
        if (!message_id) return json({ error: 'message_id obrigatório' }, 400);
        const updates: Record<string, unknown> = {
          status: ok ? 'sent' : 'failed',
        };
        if (wamid) updates.whatsapp_message_id = wamid;
        await supabaseAdmin.from('crm_messages').update(updates).eq('id', message_id);
        return json({ ok: true });
      }
    }

    // --- Rotas autenticadas por usuário logado no CRM (ou x-system-key) ---
    let orgIds: string[] = [];
    if (reqSystemKey && SYSTEM_KEY && reqSystemKey === SYSTEM_KEY) {
      orgIds = ['00000000-0000-0000-0000-000000000001'];
    } else {
      const authHeader = req.headers.get('Authorization') ?? '';
      const jwt = authHeader.replace('Bearer ', '');
      const { data: { user } } = await supabaseAdmin.auth.getUser(jwt);
      if (!user) return json({ error: 'não autenticado' }, 401);

      const { data: memberships } = await supabaseAdmin.from('org_members').select('org_id, role').eq('user_id', user.id);
      orgIds = (memberships ?? []).map((m: any) => m.org_id);
      if (!orgIds.length) return json({ error: 'usuário sem organização' }, 403);
    }
    const orgId = payload.org_id && orgIds.includes(payload.org_id) ? payload.org_id : orgIds[0];

    const evoFetch = async (path: string, init: RequestInit = {}) => {
      const res = await fetch(`${EVO}${path}`, {
        ...init,
        headers: { apikey: KEY, 'Content-Type': 'application/json', ...(init.headers || {}) },
      });
      const text = await res.text();
      try { return { ok: res.ok, status: res.status, data: JSON.parse(text) }; }
      catch { return { ok: res.ok, status: res.status, data: text }; }
    };

    const getChannel = async (id: string) => {
      const { data } = await supabaseAdmin.from('channels').select('*').eq('id', id).single();
      if (!data || !orgIds.includes(data.org_id)) return null;
      return data;
    };

    switch (action) {
      case 'status': {
        const ch = await getChannel(payload.channel_id);
        if (!ch) return json({ error: 'canal não encontrado' }, 404);

        if (ch.config?.provider === 'vps_esquadrao') {
          try {
            const r = await fetch(`${VPS_BRIDGE}/status?instance=${encodeURIComponent(ch.instance_name)}`, {
              headers: { 'x-system-key': SYSTEM_KEY },
              signal: AbortSignal.timeout(4000),
            });
            if (r.ok) {
              const d = await r.json();
              const instState = d?.instances?.[ch.instance_name]?.status ?? ch.status;
              const status = instState === 'connected' ? 'connected' : 'disconnected';
              await supabaseAdmin.from('channels').update({ status, updated_at: new Date().toISOString() }).eq('id', ch.id);
              return json({ status, state: status === 'connected' ? 'open' : 'closed' });
            }
          } catch {
            // Fallback para o status atualizado pelo daemon crm_sync da VPS
          }
          return json({ status: ch.status, state: ch.status === 'connected' ? 'open' : 'closed' });
        }

        const r = await evoFetch(`/instance/connectionState/${encodeURIComponent(ch.instance_name)}`);
        const state = r.data?.instance?.state ?? 'unknown';
        const status = state === 'open' ? 'connected' : (state === 'connecting' ? 'connecting' : 'disconnected');
        await supabaseAdmin.from('channels').update({ status, updated_at: new Date().toISOString() }).eq('id', ch.id);
        return json({ status, state });
      }
      case 'get_qr': {
        const ch = await getChannel(payload.channel_id);
        if (!ch) return json({ error: 'canal não encontrado' }, 404);
        if (ch.config?.provider === 'vps_esquadrao') {
          return json({
            qr: null,
            code: null,
            message: ch.status === 'connected'
              ? 'Instância já conectada na VPS.'
              : 'Para parear este número na VPS, execute: ./whatsapp/conectar.sh ' + ch.instance_name,
          });
        }
        const r = await evoFetch(`/instance/connect/${encodeURIComponent(ch.instance_name)}`);
        return json({ qr: r.data?.base64 ?? null, code: r.data?.pairingCode ?? null });
      }
      case 'create_instance': {
        const display = (payload.display_name || 'WhatsApp').toString();
        const instanceName = `${display.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)}-${crypto.randomUUID().slice(0, 6)}`;
        const created = await evoFetch('/instance/create', {
          method: 'POST',
          body: JSON.stringify({ instanceName, qrcode: true, integration: 'WHATSAPP-BAILEYS' }),
        });
        if (!created.ok) return json({ error: 'falha ao criar instância', detail: created.data }, 502);
        const { data: channel } = await supabaseAdmin.from('channels')
          .insert({ org_id: orgId, type: 'whatsapp', instance_name: instanceName, display_name: display, status: 'connecting' })
          .select().single();
        const qr = created.data?.qrcode?.base64 ?? null;
        return json({ channel, qr });
      }
      case 'disconnect': {
        const ch = await getChannel(payload.channel_id);
        if (!ch) return json({ error: 'canal não encontrado' }, 404);
        if (ch.config?.provider === 'vps_esquadrao') {
          return json({ error: 'As pontes principais da VPS são gerenciadas pelo serviço Esquadrão na VPS.' }, 400);
        }
        const r = await evoFetch(`/instance/logout/${encodeURIComponent(ch.instance_name)}`, { method: 'DELETE' });
        await supabaseAdmin.from('channels').update({ status: 'disconnected' }).eq('id', ch.id);
        return json({ ok: r.ok });
      }
      case 'delete_instance': {
        const ch = await getChannel(payload.channel_id);
        if (!ch) return json({ error: 'canal não encontrado' }, 404);
        if (ch.config?.provider === 'vps_esquadrao') {
          return json({ error: 'Canal fixo da VPS não pode ser removido pela interface.' }, 400);
        }
        await evoFetch(`/instance/logout/${encodeURIComponent(ch.instance_name)}`, { method: 'DELETE' });
        await evoFetch(`/instance/delete/${encodeURIComponent(ch.instance_name)}`, { method: 'DELETE' });
        await supabaseAdmin.from('channels').delete().eq('id', ch.id);
        return json({ ok: true });
      }
      case 'send_text': {
        const { phone, text, channel_id } = payload;
        if (!phone || !text) return json({ error: 'phone e text são obrigatórios' }, 400);
        const { data: chs } = await supabaseAdmin.from('channels').select('*').eq('org_id', orgId).eq('type', 'whatsapp');
        const ch = (channel_id ? (chs ?? []).find((c: any) => c.id === channel_id) : null)
          ?? (chs ?? []).find((c: any) => c.status === 'connected')
          ?? (chs ?? [])[0];
        if (!ch) return json({ error: 'nenhum canal WhatsApp conectado nesta organização' }, 400);

        if (ch.config?.provider === 'vps_esquadrao') {
          const r = await fetch(`${VPS_BRIDGE}/send`, {
            method: 'POST',
            headers: { 'x-system-key': SYSTEM_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ instance: ch.instance_name, phone: String(phone).replace(/\D/g, ''), text }),
            signal: AbortSignal.timeout(8000),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || !d.ok) return json({ error: d.error || 'falha no envio via VPS', detail: d }, 502);
          return json({ ok: true, result: d });
        }

        const r = await evoFetch(`/message/sendText/${encodeURIComponent(ch.instance_name)}`, {
          method: 'POST',
          body: JSON.stringify({ number: String(phone).replace(/\D/g, ''), text }),
        });
        if (!r.ok) return json({ error: 'falha no envio', detail: r.data }, 502);
        return json({ ok: true, result: r.data });
      }
      case 'sync_history': {
        let phone = String(payload.phone || '').replace(/\D/g, '');
        if (!phone && payload.patient_id) {
          const { data: pat } = await supabaseAdmin
            .from('crm_patients')
            .select('phone')
            .eq('id', payload.patient_id)
            .maybeSingle();
          phone = String(pat?.phone || '').replace(/\D/g, '');
        }
        if (!phone) return json({ error: 'Paciente sem telefone para sincronizar histórico' }, 400);

        try {
          const r = await fetch(`${VPS_BRIDGE}/history`, {
            method: 'POST',
            headers: { 'x-system-key': SYSTEM_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone }),
            signal: AbortSignal.timeout(20000),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok || !d.ok) {
            return json({ error: d.error || 'Falha ao buscar histórico na VPS', detail: d }, 502);
          }
          return json({ ok: true, found: d.found ?? 0, synced: d.synced ?? 0 });
        } catch (err) {
          return json({ error: `Erro ao consultar histórico na VPS: ${String(err)}` }, 502);
        }
      }
      default:
        return json({ error: `ação desconhecida: ${action}` }, 400);
    }
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
