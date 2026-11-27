import { createClient } from 'jsr:@supabase/supabase-js@2';
import { buildMetaCapiPayload } from '../_shared/ondas.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-system-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
}

const GRAPH = 'https://graph.facebook.com/v25.0';
const DEFAULT_ORG = '00000000-0000-0000-0000-000000000001';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return json({ error: 'método não permitido' }, 405);

  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: platRows } = await admin.from('platform_settings').select('key, value');
    const plat = Object.fromEntries((platRows ?? []).map((r: any) => [r.key, r.value]));

    const sysKey = req.headers.get('x-system-key') ?? '';
    const isSystem = Boolean(
      sysKey && (sysKey === plat.cadence_secret || sysKey === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
    );

    const body = await req.json().catch(() => ({}));
    let orgId = typeof body.org_id === 'string' ? body.org_id.trim() : '';

    if (!isSystem) {
      const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
      const { data: { user } } = await admin.auth.getUser(jwt);
      if (!user) return json({ error: 'não autenticado' }, 401);
      const { data: mem } = await admin.from('org_members').select('org_id').eq('user_id', user.id);
      const orgIds = (mem ?? []).map((m: any) => m.org_id);
      if (!orgIds.length) return json({ error: 'usuário sem organização' }, 403);
      orgId = orgId && orgIds.includes(orgId) ? orgId : orgIds[0];
    } else if (!orgId) {
      orgId = DEFAULT_ORG;
    }

    const eventName = String(body.event_name ?? '').trim();
    if (!eventName) return json({ error: 'event_name obrigatório' }, 400);

    const patientId = typeof body.patient_id === 'string' && body.patient_id ? body.patient_id : null;
    const eventId = String(body.event_id ?? `${eventName}:${patientId ?? 'org'}:${crypto.randomUUID()}`).trim();

    // Deduplicação via crm_capi_events(event_id)
    const { data: existing } = await admin
      .from('crm_capi_events')
      .select('id, status, action_source, event_id')
      .eq('event_id', eventId)
      .maybeSingle();

    if (existing?.status === 'sent') {
      return json({ ok: true, deduplicated: true, event_id: eventId, action_source: existing.action_source });
    }

    // Buscar dados do paciente (com fallback se colunas de atribuição não existirem)
    let patient: Record<string, any> | null = null;
    if (patientId) {
      const { data: pFull, error: pErr } = await admin
        .from('crm_patients')
        .select('id, org_id, phone, email, ctwa_clid, fbc, fbp, first_inbound_at, created_at')
        .eq('id', patientId)
        .eq('org_id', orgId)
        .maybeSingle();

      if (!pErr) {
        patient = pFull;
      } else {
        const { data: pBase } = await admin
          .from('crm_patients')
          .select('id, org_id, phone, email, created_at')
          .eq('id', patientId)
          .eq('org_id', orgId)
          .maybeSingle();
        patient = pBase;
      }
    }

    // Ler meta_pixel_id e meta_capi_token de org_settings > organizations.settings > platform_settings
    const orgSettings: Record<string, string> = {};
    try {
      const { data: osRows } = await admin
        .from('org_settings')
        .select('key, value')
        .eq('org_id', orgId)
        .in('key', ['meta_pixel_id', 'meta_capi_token', 'meta_test_event_code', 'meta_page_id']);
      for (const r of osRows ?? []) {
        if (r.value != null) orgSettings[r.key] = r.value;
      }
    } catch {
      // ignora se org_settings ainda não existir
    }

    const { data: orgRow } = await admin.from('organizations').select('settings').eq('id', orgId).maybeSingle();
    const orgJson = (orgRow?.settings ?? {}) as Record<string, any>;

    const pixelId = String(
      orgSettings.meta_pixel_id || orgJson.meta_pixel_id || plat.meta_pixel_id || Deno.env.get('META_PIXEL_ID') || '',
    ).trim();
    const capiToken = String(
      orgSettings.meta_capi_token || orgJson.meta_capi_token || plat.meta_capi_token || Deno.env.get('META_CAPI_TOKEN') || '',
    ).trim();
    const testEventCode = String(
      body.test_event_code || orgSettings.meta_test_event_code || orgJson.meta_test_event_code || '',
    ).trim() || null;
    const pageId = String(orgSettings.meta_page_id || orgJson.meta_page_id || '').trim() || null;

    const valueNum = body.value != null && Number.isFinite(Number(body.value)) ? Number(body.value) : null;
    const currency = String(body.currency || 'BRL').trim().toUpperCase();

    const payload = await buildMetaCapiPayload({
      eventName,
      eventId,
      eventTime: body.event_time != null ? Number(body.event_time) : undefined,
      ctwaClid: body.ctwa_clid ?? patient?.ctwa_clid ?? null,
      ctwaTimestamp: body.ctwa_timestamp ?? patient?.first_inbound_at ?? patient?.created_at ?? null,
      fbc: body.fbc ?? patient?.fbc ?? null,
      fbp: body.fbp ?? patient?.fbp ?? null,
      phone: body.phone ?? patient?.phone ?? null,
      email: body.email ?? patient?.email ?? null,
      externalId: patient?.id ?? body.external_id ?? null,
      pageId,
      value: valueNum,
      currency,
      eventSourceUrl: body.event_source_url ?? null,
      customData: body.custom_data ?? null,
      testEventCode,
    });

    const firstEvent = (payload.data as Record<string, any>[])[0];
    const actionSource = String(firstEvent.action_source);

    if (!pixelId || !capiToken) {
      await admin.from('crm_capi_events').upsert({
        org_id: orgId,
        patient_id: patient?.id ?? null,
        event_id: eventId,
        event_name: eventName,
        action_source: actionSource,
        value: valueNum,
        currency,
        status: 'skipped',
        response: { error: 'meta_pixel_id ou meta_capi_token não configurado' },
      }, { onConflict: 'event_id' });
      return json({ ok: false, skipped: true, event_id: eventId, error: 'Meta Pixel ID ou CAPI Token não configurado' }, 409);
    }

    const resp = await fetch(`${GRAPH}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(capiToken)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000),
    });

    const resBody = await resp.json().catch(() => ({ raw_status: resp.status }));
    const status = resp.ok ? 'sent' : 'failed';

    await admin.from('crm_capi_events').upsert({
      org_id: orgId,
      patient_id: patient?.id ?? null,
      event_id: eventId,
      event_name: eventName,
      action_source: actionSource,
      value: valueNum,
      currency,
      status,
      response: resBody,
    }, { onConflict: 'event_id' });

    if (!resp.ok) {
      return json({ ok: false, event_id: eventId, action_source: actionSource, status, response: resBody }, 502);
    }
    return json({ ok: true, event_id: eventId, action_source: actionSource, status, response: resBody });
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
