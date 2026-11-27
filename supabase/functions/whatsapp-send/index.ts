// Envio pelo WhatsApp (pontes Baileys conectadas na VPS + WhatsApp Cloud API da Meta).
// Suporta texto, templates aprovados da Meta, mídia (imagem/áudio/vídeo/documento) e botões interativos.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { localToWa } from '../_shared/wa.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-system-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
}
const GRAPH = 'https://graph.facebook.com/v25.0';
const TOKEN = Deno.env.get('WA_ACCESS_TOKEN') ?? '';
const ALLOWED_MEDIA_TYPES = new Set(['image', 'audio', 'video', 'document']);

type InteractiveButton = { id?: string; title: string };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: settingsRows } = await admin.from('platform_settings').select('key, value');
    const settings = Object.fromEntries((settingsRows ?? []).map((r: any) => [r.key, r.value]));
    const sysKey = req.headers.get('x-system-key') ?? '';
    const isSystem = Boolean(
      sysKey && ((settings.cadence_secret && sysKey === settings.cadence_secret) || sysKey === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
    );

    let userId: string | null = null;
    if (!isSystem) {
      const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
      const { data: { user } } = await admin.auth.getUser(jwt);
      if (!user) return json({ error: 'nao autenticado' }, 401);
      userId = user.id;
    }

    const reqBody = await req.json().catch(() => ({}));
    const {
      patient_id,
      text,
      channel_id,
      dry_run,
      template_name,
      template_language,
      template_components,
      media_url,
      media_type,
      media_filename,
      buttons,
    } = reqBody;

    const body = String(text ?? '').trim();
    const tplName = typeof template_name === 'string' ? template_name.trim() : '';
    const tplLang = typeof template_language === 'string' && template_language.trim() ? template_language.trim() : 'pt_BR';
    const mediaUrl = typeof media_url === 'string' ? media_url.trim() : '';
    const mediaType = typeof media_type === 'string' ? media_type.trim().toLowerCase() : '';
    const btnList: InteractiveButton[] = Array.isArray(buttons)
      ? buttons.filter((b: any) => b && String(b.title ?? '').trim()).slice(0, 3)
      : [];

    if (!patient_id || (!body && !tplName && !mediaUrl)) {
      return json({ error: 'parametros invalidos' }, 400);
    }
    if (body.length > 4096) return json({ error: 'mensagem acima de 4096 caracteres' }, 400);
    if (mediaUrl && !ALLOWED_MEDIA_TYPES.has(mediaType)) {
      return json({ error: 'media_type deve ser image, audio, video ou document' }, 400);
    }

    // Busca paciente (com fallback seguro caso first_response_at ainda não exista no banco)
    let patient: { id: string; org_id: string; phone: string | null; chat_session_id: string | null; first_response_at?: string | null } | null = null;
    const { data: pFull, error: pErr } = await admin
      .from('crm_patients')
      .select('id, org_id, phone, chat_session_id, first_response_at')
      .eq('id', patient_id)
      .maybeSingle();
    if (!pErr) {
      patient = pFull;
    } else {
      const { data: pBase } = await admin
        .from('crm_patients')
        .select('id, org_id, phone, chat_session_id')
        .eq('id', patient_id)
        .maybeSingle();
      patient = pBase;
    }

    if (!patient?.phone) return json({ error: 'paciente sem telefone' }, 404);

    if (!isSystem) {
      const { data: mem } = await admin
        .from('org_members')
        .select('org_id')
        .eq('user_id', userId)
        .eq('org_id', patient.org_id)
        .maybeSingle();
      if (!mem) return json({ error: 'sem acesso' }, 403);
    }

    // Buscar todos os canais da organização
    const { data: allChannels } = await admin
      .from('channels')
      .select('id, type, instance_name, display_name, status, phone_number_id, config')
      .eq('org_id', patient.org_id)
      .order('created_at', { ascending: true });

    const channels = allChannels ?? [];
    if (!channels.length) return json({ error: 'nenhum canal de WhatsApp cadastrado' }, 409);

    // 1. Canal explícito enviado pelo Inbox
    let channel = channel_id ? channels.find((c: any) => c.id === channel_id) : null;

    // 2. Se não informado, usa o último canal da conversa do paciente
    if (!channel) {
      const { data: lastMsg } = await admin
        .from('crm_messages')
        .select('channel_id')
        .eq('patient_id', patient.id)
        .not('channel_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (lastMsg?.channel_id) {
        channel = channels.find((c: any) => c.id === lastMsg.channel_id) ?? null;
      }
    }

    // 3. Fallback: primeiro canal conectado
    if (!channel) {
      channel = channels.find((c: any) => c.status === 'connected') ?? channels[0];
    }

    async function finalizePatientAndAudit(nowIso: string, msgType: string, msgStatus: string) {
      const upd: Record<string, unknown> = { last_message_at: nowIso };
      if (!patient!.first_response_at) upd.first_response_at = nowIso;
      const { error: updErr } = await admin.from('crm_patients').update(upd).eq('id', patient!.id);
      if (updErr && upd.first_response_at) {
        await admin.from('crm_patients').update({ last_message_at: nowIso }).eq('id', patient!.id);
      }

      try {
        await admin.from('crm_activity_logs').insert({
          org_id: patient!.org_id,
          patient_id: patient!.id,
          user_id: userId,
          action: 'message_sent',
          details: {
            channel_id: channel.id,
            channel_type: channel.type,
            message_type: msgType,
            status: msgStatus,
            template_name: tplName || null,
          },
        });
      } catch {
        // log não pode impedir retorno de mensagem enviada
      }
    }

    // --- Caso A: Canal conectado na VPS (Esquadrão Baileys: recepcao, layla, diana) ---
    if (channel.config?.provider === 'vps_esquadrao' || channel.type === 'whatsapp') {
      const vpsBridgeUrl = settings.vps_bridge_url || 'https://evolution.clinprime.shop/crm-bridge';
      const systemKey = settings.cadence_secret;

      let vpsText = body;
      if (!vpsText && tplName) vpsText = `[Template: ${tplName}]`;
      if (mediaUrl && !vpsText) vpsText = mediaUrl;
      else if (mediaUrl && vpsText) vpsText = `${vpsText}\n${mediaUrl}`;
      if (btnList.length > 0 && vpsText) {
        const opts = btnList.map((b, i) => `${i + 1}. ${b.title}`).join(' | ');
        vpsText = `${vpsText}\n\nOpções: ${opts}`;
      }

      if (dry_run) {
        return json({
          ok: true,
          dry_run: true,
          channel: { id: channel.id, instance_name: channel.instance_name, display_name: channel.display_name, status: channel.status },
          destination: { phone: localToWa(patient.phone), chat_id: patient.chat_session_id },
          preview: vpsText,
        });
      }

      let sentWamid: string | null = null;
      let status: 'sent' | 'queued' = 'queued';

      try {
        const r = await fetch(`${vpsBridgeUrl}/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-system-key': systemKey,
          },
          body: JSON.stringify({
            instance: channel.instance_name,
            phone: localToWa(patient.phone),
            chat_id: patient.chat_session_id,
            text: vpsText,
          }),
          signal: AbortSignal.timeout(7000),
        });
        const res = await r.json().catch(() => ({}));
        if (r.ok && res?.ok) {
          status = 'sent';
          sentWamid = res.messageId ? `${channel.instance_name}:${res.messageId}` : `${channel.instance_name}:crm-${crypto.randomUUID()}`;
        }
      } catch {
        // Se a chamada direta oscilar, fica como 'queued' e o crm_sync.py na VPS envia em até 2s!
        status = 'queued';
        sentWamid = `${channel.instance_name}:queued-${crypto.randomUUID()}`;
      }

      const now = new Date().toISOString();
      const msgType = mediaUrl ? mediaType : (tplName ? 'template' : 'text');
      const { data: inserted, error } = await admin
        .from('crm_messages')
        .insert({
          org_id: patient.org_id,
          patient_id: patient.id,
          channel_id: channel.id,
          direction: 'outbound',
          content: vpsText,
          message_type: msgType,
          status,
          whatsapp_message_id: sentWamid,
          media_url: mediaUrl || null,
          sent_by: userId,
          created_at: now,
        })
        .select('id,patient_id,channel_id,direction,content,status,created_at')
        .single();

      if (error) return json({ error: error.message }, 500);
      await finalizePatientAndAudit(now, msgType, status);
      return json({ message: inserted, channel: { id: channel.id, name: channel.display_name } });
    }

    // --- Caso B: WhatsApp Cloud API (Meta) ---
    if (!channel.phone_number_id) return json({ error: 'canal sem phone_number_id configurado' }, 409);
    const { data: secret } = await admin.from('channel_secrets').select('access_token').eq('channel_id', channel.id).maybeSingle();
    const token = secret?.access_token ?? TOKEN;
    if (!token) return json({ error: 'numero sem token de acesso' }, 500);

    const to = localToWa(patient.phone);
    let metaPayload: Record<string, unknown>;
    let storedContent = body;
    let storedType = 'text';

    if (tplName) {
      const tplObj: Record<string, unknown> = {
        name: tplName,
        language: { code: tplLang },
      };
      if (Array.isArray(template_components) && template_components.length > 0) {
        tplObj.components = template_components;
      }
      metaPayload = {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: tplObj,
      };
      storedContent = body || `[Template: ${tplName}]`;
      storedType = 'template';
    } else if (mediaUrl) {
      const mediaObj: Record<string, unknown> = { link: mediaUrl };
      if (body && mediaType !== 'audio') mediaObj.caption = body;
      if (media_filename && mediaType === 'document') mediaObj.filename = String(media_filename);
      metaPayload = {
        messaging_product: 'whatsapp',
        to,
        type: mediaType,
        [mediaType]: mediaObj,
      };
      storedContent = body || `[${mediaType}]`;
      storedType = mediaType;
    } else if (btnList.length > 0) {
      metaPayload = {
        messaging_product: 'whatsapp',
        to,
        type: 'interactive',
        interactive: {
          type: 'button',
          body: { text: body },
          action: {
            buttons: btnList.map((b, idx) => ({
              type: 'reply',
              reply: {
                id: String(b.id || `btn_${idx + 1}`).slice(0, 256),
                title: String(b.title).trim().slice(0, 20),
              },
            })),
          },
        },
      };
      storedContent = body;
      storedType = 'text';
    } else {
      metaPayload = {
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body },
      };
    }

    if (dry_run) {
      return json({
        ok: true,
        dry_run: true,
        channel: { id: channel.id, phone_number_id: channel.phone_number_id, display_name: channel.display_name, status: channel.status },
        destination: { phone: to },
        meta_payload: metaPayload,
      });
    }

    const r = await fetch(`${GRAPH}/${channel.phone_number_id}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(metaPayload),
    });
    const res = await r.json();
    if (!r.ok) {
      const code = res?.error?.code;
      const msg = code === 131047 ? 'Mais de 24h sem mensagem do paciente: só é possível enviar um template aprovado.' : res?.error?.message ?? 'falha no envio';
      return json({ error: msg, code }, 502);
    }

    const now = new Date().toISOString();
    const { data: inserted, error } = await admin.from('crm_messages').insert({
      org_id: patient.org_id,
      patient_id: patient.id,
      channel_id: channel.id,
      direction: 'outbound',
      content: storedContent,
      message_type: storedType,
      status: 'sent',
      whatsapp_message_id: res.messages?.[0]?.id,
      media_url: mediaUrl || null,
      sent_by: userId,
      created_at: now,
    }).select('id,patient_id,channel_id,direction,content,status,created_at').single();
    if (error) return json({ error: error.message }, 500);

    await finalizePatientAndAudit(now, storedType, 'sent');
    return json({ message: inserted, channel: { id: channel.id, name: channel.display_name } });
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
