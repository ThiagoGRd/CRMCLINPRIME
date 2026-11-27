import { createClient } from 'jsr:@supabase/supabase-js@2';
import { localToWa } from '../_shared/wa.ts';
import { buildMetaCapiPayload } from '../_shared/ondas.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-system-key',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const GRAPH = 'https://graph.facebook.com/v25.0';

function json(b: unknown, s = 200) {
  return new Response(JSON.stringify(b), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
}

function addMin(hhmm: string, mins: number) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = h * 60 + m + mins;
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

function firstName(full: unknown): string {
  const t = String(full || '').trim().split(/\s+/)[0] || '';
  return t ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : 'tudo bem';
}

function phoneCanon(p: unknown) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('55') && d.length >= 12) d = d.slice(2);
  if (d.length < 10) return null;
  return d.slice(0, 2) + d.slice(-8);
}

function parseIdSet(val: unknown, fallback: string[]): Set<string> {
  if (Array.isArray(val) && val.length > 0) {
    return new Set(val.map((x) => String(x).trim()).filter(Boolean));
  }
  if (typeof val === 'string' && val.trim()) {
    return new Set(val.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean));
  }
  return new Set(fallback);
}

const DEFAULT_COMPARECEU_IDS = ['5042370073067520', '5859874752167936', '5989519816392704', '4998570332127232'];
const DEFAULT_FALTOU_IDS = ['6239752731230208'];

function generateDaySlots(): string[] {
  const slots: string[] = [];
  for (let h = 8; h < 18; h++) {
    if (h === 12) continue; // intervalo de almoço padrão
    slots.push(`${String(h).padStart(2, '0')}:00`);
    slots.push(`${String(h).padStart(2, '0')}:30`);
  }
  return slots;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: rows } = await admin.from('platform_settings').select('key, value');
    const cfg = Object.fromEntries((rows ?? []).map((r: any) => [r.key, r.value]));
    const sysKey = req.headers.get('x-system-key') ?? '';
    const isSystem = Boolean(
      sysKey && ((cfg.cadence_secret && sysKey === cfg.cadence_secret) || sysKey === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')),
    );

    const body = await req.json().catch(() => ({}));
    const { from, to, org_id, action } = body;
    let oid = org_id || '00000000-0000-0000-0000-000000000001';

    if (!isSystem) {
      const jwt = (req.headers.get('Authorization') ?? '').replace('Bearer ', '');
      const { data: { user } } = await admin.auth.getUser(jwt);
      if (!user) return json({ error: 'nao autenticado' }, 401);
      const { data: mem } = await admin.from('org_members').select('org_id').eq('user_id', user.id);
      const orgIds = (mem ?? []).map((m: any) => m.org_id);
      oid = org_id && orgIds.includes(org_id) ? org_id : orgIds[0];
      if (!oid) return json({ error: 'usuario sem organizacao' }, 403);
    }

    // Carregar org_settings e organizations.settings
    const orgSettings: Record<string, string> = {};
    try {
      const { data: osRows } = await admin.from('org_settings').select('key, value').eq('org_id', oid);
      for (const r of osRows ?? []) {
        if (r.value != null) orgSettings[r.key] = r.value;
      }
    } catch { /* fallback silencioso */ }

    const { data: org } = await admin.from('organizations').select('settings').eq('id', oid).maybeSingle();
    const orgJson = (org?.settings ?? {}) as Record<string, any>;

    const ST_COMPARECEU = parseIdSet(orgSettings.compareceu_ids || orgJson.compareceu_ids, DEFAULT_COMPARECEU_IDS);
    const ST_FALTOU = parseIdSet(orgSettings.faltou_ids || orgJson.faltou_ids, DEFAULT_FALTOU_IDS);
    function mapStatus(statusId: unknown) {
      const s = String(statusId ?? '');
      if (ST_COMPARECEU.has(s)) return 'compareceu';
      if (ST_FALTOU.has(s)) return 'faltou';
      return 'agendado';
    }

    if (action === 'mark') {
      const { attendance_id, status } = body;
      if (!attendance_id || !['agendado', 'compareceu', 'faltou'].includes(status)) {
        return json({ error: 'parametros invalidos' }, 400);
      }
      const { error } = await admin.from('crm_attendances').update({ status }).eq('id', attendance_id).eq('org_id', oid);
      if (error) return json({ error: error.message }, 500);
      return json({ ok: true });
    }

    const profId = String(orgSettings.clinicorp_professional_id || orgJson.clinicorp_professional_id || '');
    const ff = orgJson.funnel_filter ?? null;
    function inFunnel(a: any) {
      if (!ff) return true;
      const uid = String(a.CreateUserId ?? '');
      const creatorOk = (ff.creator_ids ?? []).includes(uid) || (ff.include_api && String(a.CreatedBy ?? '') === 'API');
      const cats = ff.categories ?? [];
      const catOk = !cats.length || cats.includes(String(a.CategoryDescription ?? ''));
      return !!(creatorOk && catOk);
    }

    const URL = String(orgSettings.clinicorp_url || orgJson.clinicorp_url || cfg.clinicorp_url || '').trim();
    const SUB = String(orgSettings.clinicorp_subscriber || orgJson.clinicorp_subscriber || cfg.clinicorp_subscriber || '').trim();
    const AUTH = String(orgSettings.clinicorp_auth || orgJson.clinicorp_auth || cfg.clinicorp_auth || '').trim();
    const CODE = String(orgSettings.clinicorp_code_link || orgJson.clinicorp_code_link || cfg.clinicorp_code_link || '').trim();
    const BIZ = String(orgSettings.clinicorp_business_id || orgJson.clinicorp_business_id || cfg.clinicorp_business_id || '').trim();

    const isStandalone = Boolean(
      orgJson.standalone_agenda === true ||
      orgSettings.standalone_agenda === 'true' ||
      !URL ||
      !SUB ||
      !AUTH,
    );

    async function offerWaitlistForSlot(apptDate: string, fromTime: string, category: string, apptId: string): Promise<number> {
      const todayIso = new Date().toISOString().slice(0, 10);
      if (!apptDate || apptDate < todayIso) return 0;

      try {
        const { data: waitingRows } = await admin
          .from('crm_waitlist')
          .select('*')
          .eq('org_id', oid)
          .eq('status', 'waiting')
          .order('priority', { ascending: false })
          .order('created_at', { ascending: true })
          .limit(5);

        if (!waitingRows?.length) return 0;

        const { data: orgChans } = await admin
          .from('channels')
          .select('id, type, instance_name, status, phone_number_id, config')
          .eq('org_id', oid)
          .in('type', ['whatsapp', 'whatsapp_cloud']);

        const cloudCh = (orgChans ?? []).find((c: any) => c.type === 'whatsapp_cloud' && c.status === 'connected' && c.phone_number_id);
        const vpsCh = (orgChans ?? []).find((c: any) => c.type === 'whatsapp' && c.status === 'connected' && c.instance_name !== 'thiago')
          ?? (orgChans ?? []).find((c: any) => c.type === 'whatsapp');

        let cloudToken = '';
        if (cloudCh?.id) {
          const { data: sec } = await admin.from('channel_secrets').select('access_token').eq('channel_id', cloudCh.id).maybeSingle();
          cloudToken = sec?.access_token ?? Deno.env.get('WA_ACCESS_TOKEN') ?? '';
        }

        const vpsBridge = String(orgSettings.vps_bridge_url || orgJson.vps_bridge_url || cfg.vps_bridge_url || 'https://evolution.clinprime.shop/crm-bridge').replace(/\/+$/, '');
        const dateBR = apptDate.split('-').reverse().join('/');
        const timeStr = fromTime || 'horário comercial';
        const nowIso = new Date().toISOString();
        let offered = 0;

        for (const w of waitingRows) {
          const slotObj = { date: apptDate, time: fromTime, category: category || 'Consulta', appointment_id: apptId };
          await admin.from('crm_waitlist').update({
            status: 'offered',
            offered_slot: slotObj,
            offered_at: nowIso,
          }).eq('id', w.id);

          const text = `Olá ${firstName(w.patient_name)}! Surgiu uma vaga na nossa agenda para ${dateBR} às ${timeStr}. Tem interesse? Responda SIM_VAGA ou "Quero este horário" para garantir!`;
          let sent = false;

          if (cloudCh && cloudToken) {
            const r = await fetch(`${GRAPH}/${cloudCh.phone_number_id}/messages`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${cloudToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                messaging_product: 'whatsapp',
                to: localToWa(w.phone),
                type: 'interactive',
                interactive: {
                  type: 'button',
                  body: { text },
                  action: {
                    buttons: [{ type: 'reply', reply: { id: 'SIM_VAGA', title: 'Quero este horário' } }],
                  },
                },
              }),
              signal: AbortSignal.timeout(7000),
            }).catch(() => null);
            sent = Boolean(r?.ok);
          }

          if (!sent && vpsCh && cfg.cadence_secret) {
            const r = await fetch(`${vpsBridge}/send`, {
              method: 'POST',
              headers: { 'x-system-key': cfg.cadence_secret, 'Content-Type': 'application/json' },
              body: JSON.stringify({ instance: vpsCh.instance_name, phone: localToWa(w.phone), text }),
              signal: AbortSignal.timeout(7000),
            }).catch(() => null);
            sent = Boolean(r?.ok);
          }

          if (w.patient_id) {
            await admin.from('crm_messages').insert({
              org_id: oid,
              patient_id: w.patient_id,
              channel_id: (cloudCh?.id ?? vpsCh?.id) || null,
              direction: 'outbound',
              content: text,
              message_type: 'text',
              status: sent ? 'sent' : 'queued',
            });
          }
          offered++;
        }
        return offered;
      } catch {
        return 0;
      }
    }

    // --- Cancelamento (suporta Standalone e Clinicorp + oferta Waitlist ASAP) ---
    if (action === 'cancel') {
      const id = body.appointment_id;
      if (!id) return json({ error: 'appointment_id obrigatorio' }, 400);

      const { data: existingAtt } = await admin
        .from('crm_attendances')
        .select('id, clinicorp_id, appt_date, from_time, category')
        .eq('org_id', oid)
        .or(`clinicorp_id.eq.${String(id)},id.eq.${String(id)}`)
        .limit(1)
        .maybeSingle();

      if (!isStandalone && !String(id).startsWith('standalone-')) {
        const H = { 'Authorization': AUTH, 'Content-Type': 'application/json' };
        const r = await fetch(`${URL}/appointment/cancel_appointment`, {
          method: 'POST',
          headers: H,
          body: JSON.stringify({ subscriber_id: SUB, id: String(id) }),
        });
        const txt = await r.text();
        if (!r.ok) return json({ error: 'falha ao cancelar', detail: txt.slice(0, 200) }, 502);
      }

      if (existingAtt?.id) {
        await admin.from('crm_attendances').delete().eq('id', existingAtt.id).eq('org_id', oid);
      }

      const apptDate = existingAtt?.appt_date || String(body.date || '');
      const fromTime = existingAtt?.from_time || String(body.time || '');
      const category = existingAtt?.category || String(body.category || '');
      const waitlistOffered = await offerWaitlistForSlot(apptDate, fromTime, category, String(id));

      return json({ ok: true, standalone: isStandalone, waitlist_offered: waitlistOffered });
    }

    // --- Modo Standalone completo (sem Clinicorp) ---
    if (isStandalone) {
      if (action === 'available_times') {
        const { date } = body;
        if (!date) return json({ error: 'date obrigatorio' }, 400);
        const { data: booked } = await admin
          .from('crm_attendances')
          .select('from_time')
          .eq('org_id', oid)
          .eq('appt_date', date);
        const busySet = new Set((booked ?? []).map((b: any) => String(b.from_time || '').slice(0, 5)));
        const times = generateDaySlots().filter((t) => !busySet.has(t));
        return json({ times, standalone: true });
      }

      if (action === 'create') {
        const { name, phone, date, time, category } = body;
        if (!name || !date || !time) return json({ error: 'name, date e time obrigatorios' }, 400);
        const cleanPhone = String(phone || '').replace(/\D/g, '').replace(/^55/, '');
        const clinicorpId = `standalone-${crypto.randomUUID()}`;
        const { data: created, error } = await admin
          .from('crm_attendances')
          .insert({
            clinicorp_id: clinicorpId,
            org_id: oid,
            appt_date: date,
            from_time: time,
            phone: cleanPhone,
            patient_name: String(name).trim(),
            professional_id: profId || 'standalone',
            category: String(category || 'Consulta').trim(),
            status: 'agendado',
            create_user_id: 'standalone',
            created_by: 'CRM',
            in_funnel: true,
            synced_at: new Date().toISOString(),
          })
          .select('id, clinicorp_id')
          .single();
        if (error) return json({ error: 'falha ao criar agendamento', detail: error.message }, 500);
        return json({ ok: true, standalone: true, attendance_id: created.id, clinicorp_id: created.clinicorp_id });
      }

      if (action === 'sync_month') {
        return json({ ok: true, standalone: true, agendamentos: 0, vendas: 0 });
      }

      if (action === 'push_lead') {
        return json({ ok: true, standalone: true });
      }

      // Ação padrão: list
      if (!from || !to) return json({ error: 'from e to obrigatorios' }, 400);
      const { data: rowsAtt, error: listErr } = await admin
        .from('crm_attendances')
        .select('id, clinicorp_id, appt_date, from_time, patient_name, phone, category, status, in_funnel, created_by')
        .eq('org_id', oid)
        .gte('appt_date', from)
        .lte('appt_date', to)
        .order('appt_date', { ascending: true })
        .order('from_time', { ascending: true });

      if (listErr) return json({ error: listErr.message }, 500);

      const appointments = (rowsAtt ?? []).map((a: any) => ({
        clinicorp_id: a.clinicorp_id || a.id,
        date: a.appt_date,
        from: a.from_time || '09:00',
        to: a.from_time ? addMin(a.from_time, 30) : '09:30',
        patient: a.patient_name || 'Sem nome',
        phone: a.phone || '',
        category: a.category || 'Consulta',
        color: '#6366f1',
        notes: '',
        clinicorp_status: a.status || 'agendado',
        in_funnel: a.in_funnel ?? true,
        created_by_name: a.created_by || 'CRM',
        confirmed: false,
        attendance_id: a.id,
        status: a.status || 'agendado',
      }));

      return json({
        professional: orgJson.clinicorp_professional_name ?? 'Agenda Própria',
        standalone: true,
        count: appointments.length,
        appointments,
      });
    }

    // --- Modo Clinicorp ---
    const H = { 'Authorization': AUTH, 'Content-Type': 'application/json' };

    if (action === 'push_lead') {
      const { name, phone, email, notes, board } = body;
      if (!name || !phone) return json({ error: 'name e phone obrigatorios' }, 400);
      const r = await fetch(`${URL}/crm/add_leads`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({
          subscriber_id: SUB, Name: name, Email: email || 'sememail@clinprime.com', Phone: String(phone),
          BoardName: board || 'Leads CRM', Notes: notes || 'Lead capturado pelo CRM ClinPrime',
        }),
      });
      const txt = await r.text();
      if (!r.ok) return json({ error: 'falha ao enviar lead', detail: txt.slice(0, 200) }, 502);
      return json({ ok: true });
    }

    if (action === 'available_times') {
      const { date } = body;
      if (!date) return json({ error: 'date obrigatorio' }, 400);
      const r = await fetch(`${URL}/appointment/get_avaliable_times_calendar?` + new URLSearchParams({ subscriber_id: SUB, code_link: CODE, date }), { headers: H });
      const data = await r.json().catch(() => []);
      let times = [];
      for (const p of (Array.isArray(data) ? data : [data])) { if (!profId || String(p?.professional?.id) === profId) times = p?.times ?? []; }
      return json({ times });
    }

    if (action === 'create') {
      const { name, phone, date, time, duration } = body;
      if (!name || !date || !time) return json({ error: 'name, date e time obrigatorios' }, 400);
      const cleanPhone = String(phone || '').replace(/\D/g, '').replace(/^55/, '');
      let patientId = null;
      if (cleanPhone) {
        const pg = await fetch(`${URL}/patient/get?` + new URLSearchParams({ subscriber_id: SUB, code_link: CODE, Phone: cleanPhone }), { headers: H });
        const pgd = await pg.json().catch(() => null); const cand = Array.isArray(pgd) ? pgd[0] : pgd;
        patientId = cand?.PatientId ?? cand?.Patient_PersonId ?? cand?.id ?? null;
      }
      if (!patientId) {
        const pc = await fetch(`${URL}/patient/create?` + new URLSearchParams({ subscriber_id: SUB, Name: name, Email: body.email || '', MobilePhone: cleanPhone, IgnoreSameName: 'X', IgnoreSameDoc: 'X' }), { method: 'POST', headers: H });
        const pcd = await pc.json().catch(() => null); const cand = Array.isArray(pcd) ? pcd[0] : pcd;
        patientId = cand?.PatientId ?? cand?.Patient_PersonId ?? cand?.id ?? null;
      }
      if (!patientId) return json({ error: 'nao consegui resolver o paciente' }, 502);
      const payload = { PatientName: name, MobilePhone: cleanPhone, fromTime: time, toTime: addMin(time, duration || 30), date: `${date}T03:00:00.000Z`, Clinic_BusinessId: Number(BIZ), Patient_PersonId: Number(patientId), Dentist_PersonId: Number(profId) };
      const r = await fetch(`${URL}/appointment/create_appointment_by_api?subscriber_id=${SUB}`, { method: 'POST', headers: H, body: JSON.stringify(payload) });
      const txt = await r.text();
      if (!r.ok) return json({ error: 'falha ao criar', detail: txt.slice(0, 300) }, 502);
      return json({ ok: true });
    }

    function apptRow(a: any) {
      return {
        clinicorp_id: String(a.id), org_id: oid, appt_date: (a.date || '').slice(0, 10), from_time: a.fromTime, phone: a.MobilePhone || '',
        patient_name: a.PatientName || a.Name || 'Sem nome', professional_id: profId, category: a.CategoryDescription || '',
        status: mapStatus(a.StatusId), create_user_id: String(a.CreateUserId ?? ''), created_by: String(a.CreatedBy ?? ''),
        in_funnel: inFunnel(a), synced_at: new Date().toISOString(),
      };
    }

    async function syncAttendances(f: string, t: string) {
      const resp = await fetch(`${URL}/appointment/list?` + new URLSearchParams({ subscriber_id: SUB, from: f, to: t }), { headers: H });
      if (!resp.ok) return { synced: 0 };
      const data = await resp.json(); const items = Array.isArray(data) ? data : (data.appointments ?? []);
      const rws = items.filter((a: any) => !a.Deleted && (!profId || String(a.Dentist_PersonId) === profId)).map(apptRow);
      if (rws.length) {
        const { error } = await admin.from('crm_attendances').upsert(rws, { onConflict: 'clinicorp_id' });
        if (error) throw new Error(`upsert crm_attendances falhou: ${error.message}`);
      }

      const currentIds = rws.map((r: any) => r.clinicorp_id);
      let del = admin.from('crm_attendances').delete().eq('org_id', oid).eq('status', 'agendado').gte('appt_date', f).lte('appt_date', t);
      if (currentIds.length) del = del.not('clinicorp_id', 'in', `(${currentIds.join(',')})`);
      const { data: removedRows, error: delErr } = await del.select('clinicorp_id');
      if (delErr) throw new Error(`reconciliacao crm_attendances falhou: ${delErr.message}`);

      return { synced: rws.length, funil: rws.filter((r: any) => r.in_funnel).length, removidos_orfaos: removedRows?.length ?? 0 };
    }

    async function fireCapiPurchaseForNewSales(newSales: Array<{ clinicorp_id: string; amount: number; phone: string }>) {
      if (!newSales.length) return 0;
      const pixelId = String(orgSettings.meta_pixel_id || orgJson.meta_pixel_id || cfg.meta_pixel_id || '').trim();
      const capiToken = String(orgSettings.meta_capi_token || orgJson.meta_capi_token || cfg.meta_capi_token || '').trim();
      if (!pixelId || !capiToken) return 0;

      let sent = 0;
      for (const sale of newSales) {
        if (!(sale.amount > 0)) continue;
        const eventId = `purchase:${sale.clinicorp_id}`;
        try {
          const { data: existingEvt } = await admin.from('crm_capi_events').select('id, status').eq('event_id', eventId).maybeSingle();
          if (existingEvt?.status === 'sent') continue;

          const canon = phoneCanon(sale.phone);
          let patient: Record<string, any> | null = null;
          if (canon) {
            const { data: patId } = await admin.rpc('find_patient_by_phone', { p_org: oid, p_canon: canon });
            if (patId) {
              const { data: patRow } = await admin
                .from('crm_patients')
                .select('id, phone, email, ctwa_clid, fbc, fbp, first_inbound_at, created_at')
                .eq('id', patId)
                .maybeSingle();
              patient = patRow;
            }
          }

          const payload = await buildMetaCapiPayload({
            eventName: 'Purchase',
            eventId,
            ctwaClid: patient?.ctwa_clid ?? null,
            ctwaTimestamp: patient?.first_inbound_at ?? patient?.created_at ?? null,
            fbc: patient?.fbc ?? null,
            fbp: patient?.fbp ?? null,
            phone: patient?.phone ?? sale.phone ?? null,
            email: patient?.email ?? null,
            externalId: patient?.id ?? null,
            value: sale.amount,
            currency: 'BRL',
            customData: { order_id: sale.clinicorp_id },
          });

          const firstEv = (payload.data as Record<string, any>[])[0];
          const resp = await fetch(`${GRAPH}/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(capiToken)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(8000),
          });
          const resBody = await resp.json().catch(() => ({ raw_status: resp.status }));

          await admin.from('crm_capi_events').upsert({
            org_id: oid,
            patient_id: patient?.id ?? null,
            event_id: eventId,
            event_name: 'Purchase',
            action_source: String(firstEv.action_source),
            value: sale.amount,
            currency: 'BRL',
            status: resp.ok ? 'sent' : 'failed',
            response: resBody,
          }, { onConflict: 'event_id' });

          if (resp.ok) sent++;
        } catch {
          // CAPI nunca deve quebrar o syncSales do Clinicorp
        }
      }
      return sent;
    }

    async function syncSales(f: string, t: string) {
      const resp = await fetch(`${URL}/estimates/list?` + new URLSearchParams({ subscriber_id: SUB, from: f, to: t }), { headers: H });
      if (!resp.ok) return { synced: 0 };
      const data = await resp.json(); const items = Array.isArray(data) ? data : (data.estimates ?? data.data ?? []);
      const net = (e: any) => Math.round(Number(e.Amount || 0) * (1 - Number(e.DiscountPercentage || 0) / 100) * 100) / 100;
      const allEst = items.map((e: any) => ({
        clinicorp_id: String(e.id), org_id: oid, phone: e.PatientMobilePhone || '', phone_canon: phoneCanon(e.PatientMobilePhone),
        patient_name: e.PatientName || null, status: String(e.Status || '').toUpperCase(), amount: net(e),
        est_date: (e.Date || '').slice(0, 10) || null, professional_id: String(e.ProfessionalId || ''),
        professional_name: e.ProfessionalName || null, synced_at: new Date().toISOString(),
      }));
      if (allEst.length) {
        const { error } = await admin.from('crm_estimates').upsert(allEst, { onConflict: 'clinicorp_id' });
        if (error) throw new Error(`upsert crm_estimates falhou: ${error.message}`);
      }

      const approvedItems = items.filter((e: any) => String(e.Status).toUpperCase() === 'APPROVED');
      const rws = approvedItems.map((e: any) => ({
        org_id: oid, clinicorp_id: String(e.id), sale_date: (e.Date || '').slice(0, 10), amount: net(e),
        professional_id: String(e.ProfessionalId || ''), patient_name: e.PatientName || e.Patient || null, status: 'aprovado', synced_at: new Date().toISOString(),
      }));

      // Detectar novas vendas aprovadas antes do upsert para disparar Purchase CAPI
      let existingSaleIds = new Set<string>();
      if (rws.length) {
        const { data: prevSales } = await admin
          .from('crm_sales')
          .select('clinicorp_id')
          .eq('org_id', oid)
          .in('clinicorp_id', rws.map((r: any) => r.clinicorp_id));
        existingSaleIds = new Set((prevSales ?? []).map((s: any) => String(s.clinicorp_id)));

        const { error } = await admin.from('crm_sales').upsert(rws, { onConflict: 'clinicorp_id' });
        if (error) throw new Error(`upsert crm_sales falhou: ${error.message}`);
      }

      const newSalesForCapi = approvedItems
        .filter((e: any) => !existingSaleIds.has(String(e.id)))
        .map((e: any) => ({
          clinicorp_id: String(e.id),
          amount: net(e),
          phone: String(e.PatientMobilePhone || ''),
        }));
      const capiSent = await fireCapiPurchaseForNewSales(newSalesForCapi);

      const currentIds = rws.map((r: any) => r.clinicorp_id);
      let del = admin.from('crm_sales').delete().eq('org_id', oid).gte('sale_date', f).lte('sale_date', t);
      if (currentIds.length) del = del.not('clinicorp_id', 'in', `(${currentIds.join(',')})`);
      const { data: removedRows, error: delErr } = await del.select('clinicorp_id');
      if (delErr) throw new Error(`reconciliacao crm_sales falhou: ${delErr.message}`);

      return { synced: rws.length, estimates: allEst.length, removidas_orfas: removedRows?.length ?? 0, capi_purchase_sent: capiSent };
    }

    async function syncFinance(f: string, t: string) {
      const resp = await fetch(`${URL}/financial/list_cash_flow?` + new URLSearchParams({ subscriber_id: SUB, from: f, to: t, business_id: BIZ }), { headers: H });
      if (!resp.ok) return null;
      const data = await resp.json().catch(() => []);
      const arr = Array.isArray(data) ? data : (data.values ?? [data]);
      let credit = 0, debit = 0;
      for (const v of arr) { credit += Math.abs(Number(v.in ?? 0)); debit += Math.abs(Number(v.out ?? 0)); }
      await admin.from('crm_finance').upsert({ org_id: oid, month_start: f, credit, debit, net: credit - debit, synced_at: new Date().toISOString() }, { onConflict: 'org_id,month_start' });
      return { credit, debit, net: credit - debit };
    }

    if (action === 'sync_month') {
      if (!from || !to) return json({ error: 'from e to obrigatorios' }, 400);
      const a = await syncAttendances(from, to);
      const s = await syncSales(from, to);
      let fin = null; try { fin = await syncFinance(from, to); } catch { /* opcional */ }
      let leadsUpd = null; try { const rf = await admin.rpc('refresh_patient_clinicorp', { p_org: oid }); leadsUpd = rf.data; } catch { /* opcional */ }
      return json({
        ok: true, agendamentos: a.synced, funil: a.funil, agendamentos_removidos_orfaos: a.removidos_orfaos,
        vendas: s.synced, estimates: s.estimates, vendas_removidas_orfas: s.removidas_orfas,
        capi_purchase_sent: s.capi_purchase_sent ?? 0,
        leads_atualizados: leadsUpd, financeiro: fin,
      });
    }

    if (!from || !to) return json({ error: 'from e to obrigatorios' }, 400);
    const resp = await fetch(`${URL}/appointment/list?` + new URLSearchParams({ subscriber_id: SUB, from, to }), { headers: H });
    if (!resp.ok) return json({ error: 'falha no Clinicorp', status: resp.status }, 502);
    const data = await resp.json(); const items = Array.isArray(data) ? data : (data.appointments ?? []);
    const raw = items.filter((a: any) => !a.Deleted && (!profId || String(a.Dentist_PersonId) === profId));
    const appts = raw.map((a: any) => ({
      clinicorp_id: String(a.id), date: (a.date || '').slice(0, 10), from: a.fromTime, to: a.toTime,
      patient: a.PatientName || a.Name || 'Sem nome', phone: a.MobilePhone || '', category: a.CategoryDescription || '',
      color: a.CategoryColor || '#6366f1', notes: a.Notes || '', clinicorp_status: mapStatus(a.StatusId),
      in_funnel: inFunnel(a), created_by_name: a.CreateUserName || '',
      confirmed: a.AlertInfo?.ConfirmSchedule && a.AlertInfo.ConfirmSchedule !== 'none',
    })).sort((x: any, y: any) => (x.date + x.from).localeCompare(y.date + y.from));
    if (raw.length) {
      const { error } = await admin.from('crm_attendances').upsert(raw.map(apptRow), { onConflict: 'clinicorp_id' });
      if (error) return json({ error: 'falha ao gravar agenda', detail: error.message }, 500);
    }
    const { data: att } = await admin.from('crm_attendances').select('id, clinicorp_id, status').eq('org_id', oid).gte('appt_date', from).lte('appt_date', to);
    const map = new Map((att ?? []).map((r: any) => [r.clinicorp_id, r]));
    for (const a of appts) { const r = map.get(a.clinicorp_id); a.attendance_id = r?.id ?? null; a.status = r?.status ?? 'agendado'; }
    return json({ professional: orgJson.clinicorp_professional_name ?? 'Profissional', count: appts.length, appointments: appts });
  } catch (e) { return json({ error: String(e) }, 500); }
});
