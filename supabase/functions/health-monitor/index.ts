import { createClient } from 'jsr:@supabase/supabase-js@2';
import { localToWa } from '../_shared/wa.ts';

function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } });
}

type Check = { org_id: string; check: string; ok: boolean; detail: string };
const DEFAULT_ORG = '00000000-0000-0000-0000-000000000001';
const GRAPH = 'https://graph.facebook.com/v25.0';

async function sendAlertMessage(
  admin: any,
  orgChannels: any[],
  alertPhone: string,
  text: string,
  vpsBridge: string,
  systemKey: string,
): Promise<{ sent: boolean; via?: string; error?: string }> {
  const dest = localToWa(alertPhone);
  if (!dest || dest.length < 12) return { sent: false, error: 'alert_phone_invalido' };

  // 1) Tenta primeiro via canal VPS conectado (que não esteja caído)
  const vpsCh = orgChannels.find((c) => c.type === 'whatsapp' && c.status === 'connected' && c.instance_name !== 'thiago')
    ?? orgChannels.find((c) => c.type === 'whatsapp' && c.instance_name === 'recepcao');

  if (vpsCh && vpsBridge && systemKey) {
    try {
      const r = await fetch(`${vpsBridge}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-system-key': systemKey },
        body: JSON.stringify({ instance: vpsCh.instance_name, phone: dest, text }),
        signal: AbortSignal.timeout(7000),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok && res?.ok) return { sent: true, via: `vps:${vpsCh.instance_name}` };
    } catch {
      // fallback para Cloud API se VPS estiver fora do ar
    }
  }

  // 2) Fallback: WhatsApp Cloud API (Meta) da organização ou token global
  const cloudCh = orgChannels.find((c) => c.type === 'whatsapp_cloud' && c.phone_number_id);
  if (cloudCh?.phone_number_id) {
    const { data: sec } = await admin.from('channel_secrets').select('access_token').eq('channel_id', cloudCh.id).maybeSingle();
    const token = sec?.access_token ?? Deno.env.get('WA_ACCESS_TOKEN') ?? '';
    if (token) {
      try {
        const r = await fetch(`${GRAPH}/${cloudCh.phone_number_id}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', to: dest, type: 'text', text: { body: text } }),
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) return { sent: true, via: `cloud:${cloudCh.phone_number_id}` };
      } catch {
        // segue
      }
    }
  }

  // 3) Último fallback: ponte principal na VPS mesmo se outro canal caiu
  if (vpsBridge && systemKey && !vpsCh) {
    try {
      const r = await fetch(`${vpsBridge}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-system-key': systemKey },
        body: JSON.stringify({ instance: 'recepcao', phone: dest, text }),
        signal: AbortSignal.timeout(7000),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok && res?.ok) return { sent: true, via: 'vps:recepcao-fallback' };
    } catch {
      // ignora
    }
  }

  return { sent: false, error: 'nenhum_canal_disponivel' };
}

Deno.serve(async (req) => {
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: rows } = await admin.from('platform_settings').select('key, value');
    const cfg = Object.fromEntries((rows ?? []).map((r: any) => [r.key, r.value]));
    const sysKey = req.headers.get('x-system-key') ?? '';
    if (!cfg.cadence_secret || sysKey !== cfg.cadence_secret) return json({ error: 'nao autorizado' }, 401);

    const [{ data: orgs }, { data: allChans }] = await Promise.all([
      admin.from('organizations').select('id, name, settings'),
      admin.from('channels').select('id, org_id, type, instance_name, display_name, status, updated_at, phone_number_id, config').in('type', ['whatsapp', 'whatsapp_cloud']),
    ]);

    // org_settings pode ainda não existir se migration não foi aplicada no remoto
    const orgSettingsMap = new Map<string, Record<string, string>>();
    try {
      const { data: osRows } = await admin.from('org_settings').select('org_id, key, value').in('key', ['alert_phone', 'vps_bridge_url']);
      for (const r of osRows ?? []) {
        const cur = orgSettingsMap.get(r.org_id) ?? {};
        if (r.value != null) cur[r.key] = r.value;
        orgSettingsMap.set(r.org_id, cur);
      }
    } catch {
      // fallback silencioso para organizations.settings / platform_settings
    }

    const orgList = (orgs ?? []).length > 0
      ? (orgs as Array<{ id: string; name: string | null; settings: Record<string, any> | null }>)
      : [{ id: DEFAULT_ORG, name: 'ClinPrime', settings: null }];

    const results: Check[] = [];
    const orgAlertsMap = new Map<string, { orgName: string; alerts: string[]; alertPhone: string; channels: any[]; vpsBridge: string }>();

    for (const org of orgList) {
      const orgChans = (allChans ?? []).filter((c: any) => c.org_id === org.id);
      const os = orgSettingsMap.get(org.id) ?? {};
      const prefix = org.id === DEFAULT_ORG && orgList.length === 1 ? '' : `[${org.name || org.id.slice(0, 8)}] `;

      // 1) Canais WhatsApp (VPS + Cloud API) da organização
      for (const ch of orgChans) {
        if (ch.type === 'whatsapp') {
          if (ch.instance_name === 'thiago') continue; // ponte pessoal opcional
          const ageMin = ch.updated_at ? (Date.now() - new Date(ch.updated_at).getTime()) / 60000 : 9999;
          const isOk = ch.status === 'connected' && ageMin < 15;
          results.push({
            org_id: org.id,
            check: `${prefix}whatsapp: ${ch.display_name || ch.instance_name}`,
            ok: isOk,
            detail: `${ch.status} (sync há ${ageMin.toFixed(1)} min)`,
          });
        } else if (ch.type === 'whatsapp_cloud') {
          const isOk = ch.status === 'connected';
          results.push({
            org_id: org.id,
            check: `${prefix}whatsapp_cloud: ${ch.display_name || ch.phone_number_id || ch.id}`,
            ok: isOk,
            detail: `status=${ch.status}`,
          });
        }
      }

      // 2) Frescor do sync Clinicorp por organização (ignora org em modo standalone ou sem Clinicorp)
      const standalone = org.settings?.standalone_agenda === true;
      const { data: s } = await admin
        .from('crm_sales')
        .select('synced_at')
        .eq('org_id', org.id)
        .order('synced_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!standalone && (s?.synced_at || org.id === DEFAULT_ORG)) {
        const ageH = s?.synced_at ? (Date.now() - new Date(s.synced_at).getTime()) / 3600000 : 9999;
        results.push({
          org_id: org.id,
          check: `${prefix}sync clinicorp`,
          ok: ageH < 36,
          detail: `ultimo sync ha ${ageH.toFixed(1)}h`,
        });
      }

      const alertPhone = String(os.alert_phone || org.settings?.alert_phone || cfg.alert_phone || '').trim();
      const vpsBridge = String(os.vps_bridge_url || org.settings?.vps_bridge_url || cfg.vps_bridge_url || 'https://evolution.clinprime.shop/crm-bridge').replace(/\/+$/, '');
      orgAlertsMap.set(org.id, {
        orgName: org.name || 'ClinPrime',
        alerts: [],
        alertPhone,
        channels: orgChans,
        vpsBridge,
      });
    }

    const now = new Date().toISOString();
    const { data: prevRows } = await admin.from('health_status').select('*');
    const prev = new Map((prevRows ?? []).map((r: any) => [r.check_name, r]));
    const alerts: string[] = [];

    for (const r of results) {
      const p = prev.get(r.check);
      const wasOk = p ? p.status === 'ok' : true;
      const hoursSinceAlert = p?.last_alert_at ? (Date.now() - new Date(p.last_alert_at).getTime()) / 3600000 : 9999;
      let last_alert_at = p?.last_alert_at ?? null;
      let line: string | null = null;
      if (!r.ok && (wasOk || hoursSinceAlert >= 6)) {
        line = `\u{1F534} ${r.check}: ${r.detail}`;
        last_alert_at = now;
      } else if (r.ok && p && !wasOk) {
        line = `\u{1F7E2} ${r.check} normalizou (${r.detail})`;
      }
      if (line) {
        alerts.push(line);
        orgAlertsMap.get(r.org_id)?.alerts.push(line);
      }

      await admin.from('health_status').upsert({
        check_name: r.check,
        status: r.ok ? 'ok' : 'falha',
        detail: r.detail,
        last_ok_at: r.ok ? now : (p?.last_ok_at ?? null),
        last_alert_at,
        updated_at: now,
      }, { onConflict: 'check_name' });
    }

    const notifications_sent: Array<{ org_id: string; alert_phone: string; sent: boolean; via?: string; error?: string }> = [];
    for (const [oid, info] of orgAlertsMap.entries()) {
      if (!info.alerts.length || !info.alertPhone) continue;
      const msg = `⚠️ *Health Monitor — ${info.orgName}*\n${info.alerts.join('\n')}`;
      const delivery = await sendAlertMessage(admin, info.channels, info.alertPhone, msg, info.vpsBridge, cfg.cadence_secret);
      notifications_sent.push({ org_id: oid, alert_phone: info.alertPhone, ...delivery });
    }

    return json({ ok: true, results, alerts, notifications_sent });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
