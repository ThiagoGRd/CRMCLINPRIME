set local lock_timeout = '5s';

-- ============================================================================
-- Migration: waves_1_2_3_and_api
-- 100% aditiva e não-destrutiva.
-- NÃO altera platform_settings; NÃO aplica RLS em crm_estimates.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- a) Colunas aditivas em public.crm_patients
-- ----------------------------------------------------------------------------
ALTER TABLE public.crm_patients
  ADD COLUMN IF NOT EXISTS ctwa_clid text,
  ADD COLUMN IF NOT EXISTS ad_id text,
  ADD COLUMN IF NOT EXISTS ad_headline text,
  ADD COLUMN IF NOT EXISTS utm_source text,
  ADD COLUMN IF NOT EXISTS utm_medium text,
  ADD COLUMN IF NOT EXISTS utm_campaign text,
  ADD COLUMN IF NOT EXISTS fbc text,
  ADD COLUMN IF NOT EXISTS fbp text,
  ADD COLUMN IF NOT EXISTS gclid text,
  ADD COLUMN IF NOT EXISTS first_inbound_at timestamptz,
  ADD COLUMN IF NOT EXISTS first_response_at timestamptz,
  ADD COLUMN IF NOT EXISTS consent_status text DEFAULT 'pending'
    CHECK (consent_status IN ('pending','granted','revoked')),
  ADD COLUMN IF NOT EXISTS consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS marketing_opt_out boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS opt_out_at timestamptz,
  ADD COLUMN IF NOT EXISTS anonymized_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_crm_patients_org_ctwa_clid
  ON public.crm_patients (org_id, ctwa_clid)
  WHERE ctwa_clid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_patients_org_utm_campaign
  ON public.crm_patients (org_id, utm_campaign)
  WHERE utm_campaign IS NOT NULL;

-- ----------------------------------------------------------------------------
-- b) Atualizar public.patients VIEW (preservando ordem exata das 27 colunas)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.patients WITH (security_invoker = on) AS
SELECT
  id,
  name,
  phone,
  email,
  cpf,
  treatment_interest,
  treatment_value,
  source,
  assigned_dentist,
  notes,
  customer_id,
  created_at,
  updated_at,
  chat_session_id,
  org_id,
  assigned_to,
  tags,
  channel,
  last_message_at,
  clinicorp_status,
  clinicorp_amount,
  clinicorp_date,
  clinicorp_est_count,
  clinicorp_synced_at,
  front,
  care_status,
  care_closed_reason,
  ctwa_clid,
  ad_id,
  ad_headline,
  utm_source,
  utm_medium,
  utm_campaign,
  fbc,
  fbp,
  gclid,
  first_inbound_at,
  first_response_at,
  consent_status,
  consent_at,
  marketing_opt_out,
  opt_out_at,
  anonymized_at
FROM public.crm_patients;

-- ----------------------------------------------------------------------------
-- c) Colunas aditivas em public.crm_deals e view public.deals
-- ----------------------------------------------------------------------------
ALTER TABLE public.crm_deals
  ADD COLUMN IF NOT EXISTS lost_reason text,
  ADD COLUMN IF NOT EXISTS lost_at timestamptz;

CREATE OR REPLACE VIEW public.deals WITH (security_invoker = on) AS
SELECT
  id,
  patient_id,
  stage_id,
  "position",
  moved_at,
  created_at,
  org_id,
  lost_reason,
  lost_at
FROM public.crm_deals;

-- ----------------------------------------------------------------------------
-- d) Colunas aditivas em public.crm_cadence_enrollments
-- ----------------------------------------------------------------------------
ALTER TABLE public.crm_cadence_enrollments
  ADD COLUMN IF NOT EXISTS target_ref text,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX IF NOT EXISTS crm_cadence_enrollments_target_ref_idx
  ON public.crm_cadence_enrollments (org_id, cadence_key, target_ref)
  WHERE target_ref IS NOT NULL;

-- ----------------------------------------------------------------------------
-- e) Seed de novas cadências em public.crm_cadences (active = false)
-- ----------------------------------------------------------------------------
INSERT INTO public.crm_cadences (org_id, key, name, active, steps, business)
SELECT
  o.id,
  v.key,
  v.name,
  false,
  v.steps,
  '{"start": 9, "end": 18, "days": [1, 2, 3, 4, 5, 6], "tz": -3}'::jsonb
FROM public.organizations o
CROSS JOIN (
  VALUES
    (
      'resgate_orcamento',
      'Resgate de Orçamentos em Aberto',
      '[
        {"step": 1, "offset_hours": 48, "message": "Oi {nome}! Passando para saber se ficou alguma dúvida sobre o seu plano de tratamento no valor de {valor}. Se preferir, conseguimos facilitar em até 12x de {parcela_12x}. Posso te ajudar?"},
        {"step": 2, "offset_hours": 168, "message": "Olá {nome}, tudo bem? Seu orçamento de {valor} (ou 12x de {parcela_12x}) segue reservado com a nossa equipe. Quer que eu veja os melhores horários para iniciarmos?"},
        {"step": 3, "offset_hours": 360, "message": "Oi {nome}! Ainda dá tempo de aproveitar as condições do seu planejamento ({valor}, com opção em 12x de {parcela_12x}). Me avisa por aqui se quiser ajustar algum detalhe."},
        {"step": 4, "offset_hours": 720, "message": "{nome}, último lembrete do seu orçamento de {valor} (12x de {parcela_12x}) antes de encerrarmos a validade por aqui. Se quiser retomar agora ou mais pra frente, é só responder esta mensagem!"}
      ]'::jsonb
    ),
    (
      'review_gmn',
      'Pós-Consulta & Google Meu Negócio',
      '[
        {"step": 1, "offset_hours": 2, "message": "Oi {nome}! Tudo bem? Como foi seu atendimento hoje com a nossa equipe? De 1 a 5, qual nota você dá para a sua experiência?"},
        {"step": 2, "offset_hours": 48, "message": "Olá {nome}! Passando rapidinho para saber como você está se sentindo após sua consulta e pedir sua avaliação de 1 a 5 sobre o nosso atendimento. Sua opinião ajuda muito!"}
      ]'::jsonb
    ),
    (
      'recorrencia_clinica',
      'Retorno Preventivo & Recorrência',
      '[
        {"step": 1, "offset_hours": 0, "message": "Oi {nome}, tudo bem? Já está na época ideal para o seu retorno de {procedimento} e manter tudo em dia. Quer que eu veja as opções de horário desta semana?"},
        {"step": 2, "offset_hours": 168, "message": "Olá {nome}! Só lembrando sobre a revisão preventiva de {procedimento}. Se quiser garantir um horário na agenda com antecedência, posso reservar para você por aqui."}
      ]'::jsonb
    )
) AS v(key, name, steps)
ON CONFLICT (org_id, key) DO NOTHING;

-- ----------------------------------------------------------------------------
-- f) Novas tabelas multi-tenant com RLS
-- ----------------------------------------------------------------------------

-- 1. public.org_settings
CREATE TABLE IF NOT EXISTS public.org_settings (
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  key text NOT NULL,
  value text,
  is_secret boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, key)
);

ALTER TABLE public.org_settings ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'org_settings' AND policyname = 'org_settings_admin_non_secret'
  ) THEN
    CREATE POLICY org_settings_admin_non_secret ON public.org_settings
      FOR ALL
      USING (
        is_secret = false
        AND EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = org_settings.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      )
      WITH CHECK (
        is_secret = false
        AND EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = org_settings.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      );
  END IF;
END $$;

-- 2. public.crm_api_keys
CREATE TABLE IF NOT EXISTS public.crm_api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL,
  rate_limit_per_min integer NOT NULL DEFAULT 120,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_api_keys_org
  ON public.crm_api_keys (org_id, created_at DESC);

ALTER TABLE public.crm_api_keys ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_api_keys' AND policyname = 'crm_api_keys_admin'
  ) THEN
    CREATE POLICY crm_api_keys_admin ON public.crm_api_keys
      FOR ALL
      USING (
        EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = crm_api_keys.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = crm_api_keys.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      );
  END IF;
END $$;

-- 3. public.crm_webhooks e public.crm_webhook_deliveries
CREATE TABLE IF NOT EXISTS public.crm_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name text NOT NULL,
  target_url text NOT NULL,
  secret text NOT NULL,
  events text[] NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  last_triggered_at timestamptz,
  last_status integer,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_webhooks_org_active
  ON public.crm_webhooks (org_id, is_active);

ALTER TABLE public.crm_webhooks ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_webhooks' AND policyname = 'crm_webhooks_admin'
  ) THEN
    CREATE POLICY crm_webhooks_admin ON public.crm_webhooks
      FOR ALL
      USING (
        EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = crm_webhooks.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = crm_webhooks.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.crm_webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id uuid REFERENCES public.crm_webhooks(id) ON DELETE CASCADE,
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  response_status integer,
  ok boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_webhook_deliveries_webhook
  ON public.crm_webhook_deliveries (webhook_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_crm_webhook_deliveries_org
  ON public.crm_webhook_deliveries (org_id, created_at DESC);

ALTER TABLE public.crm_webhook_deliveries ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_webhook_deliveries' AND policyname = 'crm_webhook_deliveries_admin'
  ) THEN
    CREATE POLICY crm_webhook_deliveries_admin ON public.crm_webhook_deliveries
      FOR ALL
      USING (
        EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = crm_webhook_deliveries.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.org_members m
          WHERE m.org_id = crm_webhook_deliveries.org_id
            AND m.user_id = auth.uid()
            AND m.role = 'admin'
        )
      );
  END IF;
END $$;

-- 4. public.crm_capi_events
CREATE TABLE IF NOT EXISTS public.crm_capi_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  patient_id uuid REFERENCES public.crm_patients(id) ON DELETE SET NULL,
  event_id text NOT NULL UNIQUE,
  event_name text NOT NULL,
  action_source text NOT NULL,
  value numeric,
  currency text NOT NULL DEFAULT 'BRL',
  status text NOT NULL DEFAULT 'pending',
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_capi_events_org_created
  ON public.crm_capi_events (org_id, created_at DESC);

ALTER TABLE public.crm_capi_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_capi_events' AND policyname = 'crm_capi_events_member_select'
  ) THEN
    CREATE POLICY crm_capi_events_member_select ON public.crm_capi_events
      FOR SELECT
      USING (is_org_member(org_id));
  END IF;
END $$;

-- 5. public.crm_waitlist
CREATE TABLE IF NOT EXISTS public.crm_waitlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  patient_id uuid REFERENCES public.crm_patients(id) ON DELETE CASCADE,
  patient_name text NOT NULL,
  phone text NOT NULL,
  procedure_interest text,
  preferred_shift text NOT NULL DEFAULT 'any'
    CHECK (preferred_shift IN ('any','morning','afternoon')),
  priority integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting','offered','booked','cancelled')),
  offered_slot jsonb,
  offered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_waitlist_org_status_priority
  ON public.crm_waitlist (org_id, status, priority DESC, created_at ASC);

ALTER TABLE public.crm_waitlist ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_waitlist' AND policyname = 'crm_waitlist_member_all'
  ) THEN
    CREATE POLICY crm_waitlist_member_all ON public.crm_waitlist
      FOR ALL
      USING (is_org_member(org_id))
      WITH CHECK (
        is_org_member(org_id)
        AND (
          patient_id IS NULL
          OR EXISTS (
            SELECT 1 FROM public.crm_patients p
            WHERE p.id = crm_waitlist.patient_id AND p.org_id = crm_waitlist.org_id
          )
        )
      );
  END IF;
END $$;

-- 6. public.crm_pix_charges
CREATE TABLE IF NOT EXISTS public.crm_pix_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  patient_id uuid NOT NULL REFERENCES public.crm_patients(id) ON DELETE CASCADE,
  appointment_ref text,
  amount numeric(10,2) NOT NULL,
  description text,
  txid text NOT NULL UNIQUE,
  pix_payload text NOT NULL,
  provider text NOT NULL DEFAULT 'manual_pix',
  external_id text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','paid','expired','cancelled')),
  paid_at timestamptz,
  expires_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_crm_pix_charges_org_status
  ON public.crm_pix_charges (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_crm_pix_charges_patient
  ON public.crm_pix_charges (patient_id, created_at DESC);

ALTER TABLE public.crm_pix_charges ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'crm_pix_charges' AND policyname = 'crm_pix_charges_member_all'
  ) THEN
    CREATE POLICY crm_pix_charges_member_all ON public.crm_pix_charges
      FOR ALL
      USING (is_org_member(org_id))
      WITH CHECK (
        is_org_member(org_id)
        AND EXISTS (
          SELECT 1 FROM public.crm_patients p
          WHERE p.id = crm_pix_charges.patient_id AND p.org_id = crm_pix_charges.org_id
        )
      );
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- g) Funções e Triggers SQL
-- ----------------------------------------------------------------------------

-- 1. Atualizar public.get_source_funnel
CREATE OR REPLACE FUNCTION public.get_source_funnel(p_org uuid, p_from date, p_to date)
 RETURNS json
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v json;
BEGIN
  IF NOT is_org_member(p_org) THEN RAISE EXCEPTION 'sem acesso'; END IF;
  WITH leads AS MATERIALIZED (
    SELECT DISTINCT ON (coalesce(phone_canon(p.phone), p.id::text))
           coalesce(
             nullif(trim(p.utm_campaign), ''),
             nullif(initcap(trim(p.source)), ''),
             'Sem origem'
           ) AS src,
           phone_canon(p.phone) AS pc,
           p.created_at::date AS d0,
           (nullif(trim(p.ctwa_clid), '') IS NOT NULL) AS is_ctwa
    FROM crm_patients p
    WHERE p.org_id = p_org
      AND p.created_at >= p_from
      AND p.created_at < p_to
    ORDER BY
      coalesce(phone_canon(p.phone), p.id::text),
      (nullif(trim(p.ctwa_clid), '') IS NOT NULL) DESC,
      (nullif(trim(p.utm_campaign), '') IS NOT NULL) DESC,
      p.created_at ASC,
      p.id ASC
  ), att_agg AS MATERIALIZED (
    SELECT phone_canon(phone) AS pc,
           max(appt_date) AS max_appt_date,
           max(appt_date) FILTER (WHERE status = 'compareceu') AS max_comp_date
    FROM crm_attendances
    WHERE org_id = p_org
      AND in_funnel = true
      AND phone IS NOT NULL
      AND phone <> ''
    GROUP BY phone_canon(phone)
  ), est_agg AS MATERIALIZED (
    SELECT phone_canon AS pc,
           max(est_date) AS max_est_date
    FROM crm_estimates
    WHERE org_id = p_org
      AND phone_canon IS NOT NULL
    GROUP BY phone_canon
  ), est_app AS MATERIALIZED (
    SELECT phone_canon AS pc, est_date, amount
    FROM crm_estimates
    WHERE org_id = p_org
      AND phone_canon IS NOT NULL
      AND status = 'APPROVED'
  ), x AS (
    SELECT l.src,
      l.is_ctwa,
      (a.max_appt_date IS NOT NULL AND a.max_appt_date >= l.d0) AS agend,
      (a.max_comp_date IS NOT NULL AND a.max_comp_date >= l.d0) AS comp,
      (ea.max_est_date IS NOT NULL AND ea.max_est_date >= l.d0) AS orc,
      CASE WHEN l.pc IS NOT NULL THEN
        coalesce((SELECT sum(e.amount) FROM est_app e WHERE e.pc = l.pc AND e.est_date >= l.d0), 0)
      ELSE 0 END AS rec
    FROM leads l
    LEFT JOIN att_agg a ON a.pc = l.pc AND l.pc IS NOT NULL
    LEFT JOIN est_agg ea ON ea.pc = l.pc AND l.pc IS NOT NULL
  )
  SELECT coalesce(json_agg(r ORDER BY r.leads DESC), '[]'::json) INTO v FROM (
    SELECT src AS source,
      count(*) AS leads,
      count(*) FILTER (WHERE agend) AS agendados,
      count(*) FILTER (WHERE comp) AS compareceram,
      count(*) FILTER (WHERE orc) AS orcamentos,
      count(*) FILTER (WHERE rec > 0) AS aprovados,
      coalesce(sum(rec), 0) AS receita,
      count(*) FILTER (WHERE is_ctwa) AS ctwa_leads
    FROM x
    GROUP BY src
  ) r;
  RETURN v;
END;
$function$;

GRANT EXECUTE ON FUNCTION public.get_source_funnel(uuid, date, date) TO authenticated;

-- 2. Trigger trg_crm_deals_stage_activity em public.crm_deals
CREATE OR REPLACE FUNCTION public.log_deal_stage_activity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org uuid;
  v_from_stage text;
  v_to_stage text;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.stage_id IS NOT DISTINCT FROM NEW.stage_id THEN
    RETURN NEW;
  END IF;

  v_org := NEW.org_id;
  IF v_org IS NULL THEN
    SELECT p.org_id INTO v_org FROM public.crm_patients p WHERE p.id = NEW.patient_id;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.stage_id IS NOT NULL THEN
    SELECT s.name INTO v_from_stage FROM public.crm_pipeline_stages s WHERE s.id = OLD.stage_id;
  END IF;

  IF NEW.stage_id IS NOT NULL THEN
    SELECT s.name INTO v_to_stage FROM public.crm_pipeline_stages s WHERE s.id = NEW.stage_id;
  END IF;

  BEGIN
    INSERT INTO public.crm_activity_logs (org_id, patient_id, user_id, action, details)
    VALUES (
      v_org,
      NEW.patient_id,
      auth.uid(),
      'stage_moved',
      jsonb_build_object(
        'deal_id', NEW.id,
        'from_stage_id', CASE WHEN TG_OP = 'UPDATE' THEN OLD.stage_id ELSE NULL END,
        'to_stage_id', NEW.stage_id,
        'from_stage', v_from_stage,
        'to_stage', v_to_stage
      )
    );
  EXCEPTION WHEN OTHERS THEN
    NULL;
  END;

  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.log_deal_stage_activity() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_crm_deals_stage_activity' AND tgrelid = 'public.crm_deals'::regclass
  ) THEN
    CREATE TRIGGER trg_crm_deals_stage_activity
      AFTER INSERT OR UPDATE OF stage_id ON public.crm_deals
      FOR EACH ROW
      EXECUTE FUNCTION public.log_deal_stage_activity();
  END IF;
END $$;

-- 3. RPC public.anonymize_patient(p_org uuid, p_patient_id uuid)
CREATE OR REPLACE FUNCTION public.anonymize_patient(p_org uuid, p_patient_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_old_phone text;
  v_canon text;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    IF NOT is_org_member(p_org) THEN
      RAISE EXCEPTION 'sem acesso';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM public.org_members m
      WHERE m.org_id = p_org
        AND m.user_id = auth.uid()
        AND (m.role = 'admin' OR m.is_manager = true)
    ) THEN
      RAISE EXCEPTION 'apenas administradores ou gestores podem anonimizar pacientes';
    END IF;
  END IF;

  SELECT p.phone INTO v_old_phone
  FROM public.crm_patients p
  WHERE p.id = p_patient_id AND p.org_id = p_org
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'paciente_nao_encontrado';
  END IF;

  v_canon := public.phone_canon(v_old_phone);

  UPDATE public.crm_patients
  SET
    name = 'Paciente Anonimizado',
    phone = 'anon-' || p_patient_id::text,
    email = NULL,
    cpf = NULL,
    notes = NULL,
    ctwa_clid = NULL,
    fbc = NULL,
    fbp = NULL,
    gclid = NULL,
    marketing_opt_out = true,
    consent_status = 'revoked',
    opt_out_at = coalesce(opt_out_at, v_now),
    anonymized_at = v_now,
    care_status = 'encerrado',
    care_closed_reason = coalesce(care_closed_reason, 'LGPD: paciente anonimizado'),
    updated_at = v_now
  WHERE id = p_patient_id AND org_id = p_org;

  UPDATE public.crm_messages
  SET
    content = '[conteúdo removido - LGPD]',
    media_url = NULL,
    media_mime = NULL
  WHERE org_id = p_org AND patient_id = p_patient_id;

  UPDATE public.crm_tasks
  SET
    status = 'cancelada',
    outcome = coalesce(outcome, 'Anonimização LGPD'),
    done_by = coalesce(done_by, auth.uid()),
    done_at = coalesce(done_at, v_now)
  WHERE org_id = p_org
    AND patient_id = p_patient_id
    AND status = 'aberta';

  UPDATE public.crm_cadence_enrollments
  SET
    status = CASE WHEN status = 'active' THEN 'stopped' ELSE status END,
    next_send_at = CASE WHEN status = 'active' THEN NULL ELSE next_send_at END,
    patient_name = 'Paciente Anonimizado',
    phone = 'anon-' || p_patient_id::text
  WHERE org_id = p_org
    AND (
      target_ref = p_patient_id::text
      OR (v_canon IS NOT NULL AND public.phone_canon(phone) = v_canon)
    );

  INSERT INTO public.crm_activity_logs (org_id, patient_id, user_id, action, details)
  VALUES (
    p_org,
    p_patient_id,
    auth.uid(),
    'patient_anonymized',
    jsonb_build_object('anonymized_at', v_now)
  );

  RETURN jsonb_build_object('ok', true, 'patient_id', p_patient_id, 'anonymized_at', v_now);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.anonymize_patient(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.anonymize_patient(uuid, uuid) TO authenticated, service_role;
