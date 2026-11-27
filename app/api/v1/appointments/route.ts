import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
} from "@/lib/server/api-auth";
import { getSupabaseUrl, isMissingRelationError } from "@/lib/server/supabase-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function defaultMonthRange(): { from: string; to: string } {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    from: `${y}-${pad(m)}-01`,
    to: `${y}-${pad(m)}-${pad(lastDay)}`,
  };
}

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "appointments:read");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const sp = req.nextUrl.searchParams;
  const defaults = defaultMonthRange();
  const from = sp.get("from")?.trim() || defaults.from;
  const to = sp.get("to")?.trim() || defaults.to;

  const [attRes, apptRes] = await Promise.all([
    ctx.admin
      .from("crm_attendances")
      .select("id, clinicorp_id, org_id, appt_date, from_time, phone, patient_name, category, status, in_funnel, synced_at")
      .eq("org_id", ctx.orgId)
      .gte("appt_date", from)
      .lte("appt_date", to)
      .order("appt_date", { ascending: true })
      .order("from_time", { ascending: true }),
    ctx.admin
      .from("crm_appointments")
      .select("*")
      .eq("org_id", ctx.orgId)
      .gte("appt_date", from)
      .lte("appt_date", to)
      .order("appt_date", { ascending: true }),
  ]);

  if (attRes.error) {
    return apiError("query_failed", attRes.error.message, 500);
  }

  const standalone =
    apptRes.error && isMissingRelationError(apptRes.error) ? [] : apptRes.data ?? [];

  return apiOk({
    from,
    to,
    attendances: attRes.data ?? [],
    appointments: standalone,
  });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "appointments:write");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const patientId = typeof body.patient_id === "string" ? body.patient_id.trim() : "";
  let name =
    typeof body.name === "string"
      ? body.name.trim()
      : typeof body.patient_name === "string"
        ? body.patient_name.trim()
        : "";
  let phone = typeof body.phone === "string" ? body.phone.trim() : "";
  let email = typeof body.email === "string" ? body.email.trim() : "";
  const date = typeof body.date === "string" ? body.date.trim() : "";
  const time = typeof body.time === "string" ? body.time.trim() : "";
  const duration = typeof body.duration === "number" && Number.isFinite(body.duration) ? body.duration : 30;
  const category = typeof body.category === "string" ? body.category.trim() : "Consulta API";
  const notes = typeof body.notes === "string" ? body.notes.trim() : null;
  const mode = typeof body.mode === "string" ? body.mode : "auto";

  if (patientId && (!name || !phone)) {
    const { data: pat } = await ctx.admin
      .from("crm_patients")
      .select("name, phone, email")
      .eq("id", patientId)
      .eq("org_id", ctx.orgId)
      .maybeSingle();
    if (!pat) {
      return apiError("not_found", "Paciente não encontrado nesta organização.", 404);
    }
    name = name || (pat.name as string) || "";
    phone = phone || (pat.phone as string) || "";
    email = email || (pat.email as string) || "";
  }

  if (!name || !date || !time) {
    return apiError("validation_error", "Campos 'name', 'date' e 'time' são obrigatórios.", 400);
  }

  // Try Clinicorp integration unless standalone mode is explicitly requested.
  const supabaseUrl = getSupabaseUrl();
  if (mode !== "standalone" && supabaseUrl) {
    const { data: settingsRows } = await ctx.admin
      .from("platform_settings")
      .select("key, value")
      .in("key", ["cadence_secret", "clinicorp_url"]);
    const cfg = Object.fromEntries(
      (settingsRows ?? []).map((r) => [r.key as string, r.value as string])
    );

    if (cfg.cadence_secret && cfg.clinicorp_url) {
      try {
        const res = await fetch(`${supabaseUrl}/functions/v1/clinicorp-agenda`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-system-key": cfg.cadence_secret,
          },
          body: JSON.stringify({
            action: "create",
            org_id: ctx.orgId,
            name,
            phone,
            email,
            date,
            time,
            duration,
          }),
          signal: AbortSignal.timeout(9000),
        });
        const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (res.ok && data?.ok) {
          return apiOk(
            {
              created: true,
              provider: "clinicorp",
              appointment: { org_id: ctx.orgId, patient_id: patientId || null, name, phone, date, time, duration, category },
            },
            undefined,
            201
          );
        }
        if (mode === "clinicorp") {
          return apiError("clinicorp_error", String(data?.error ?? "Falha ao criar no Clinicorp."), 502);
        }
      } catch (err) {
        if (mode === "clinicorp") {
          return apiError("clinicorp_error", err instanceof Error ? err.message : "Erro ao chamar Clinicorp.", 502);
        }
      }
    } else if (mode === "clinicorp") {
      return apiError("clinicorp_not_configured", "Integração Clinicorp não configurada.", 503);
    }
  }

  // Standalone fallback: try crm_appointments first, then crm_attendances.
  const standaloneAttempt = await ctx.admin
    .from("crm_appointments")
    .insert({
      org_id: ctx.orgId,
      patient_id: patientId || null,
      patient_name: name,
      phone,
      appt_date: date,
      from_time: time,
      duration_min: duration,
      category,
      notes,
      status: "agendado",
    })
    .select("*")
    .maybeSingle();

  if (!standaloneAttempt.error && standaloneAttempt.data) {
    return apiOk(
      { created: true, provider: "crm_appointments", appointment: standaloneAttempt.data },
      undefined,
      201
    );
  }

  if (standaloneAttempt.error && !isMissingRelationError(standaloneAttempt.error)) {
    return apiError("insert_failed", standaloneAttempt.error.message, 500);
  }

  const { data: att, error: attErr } = await ctx.admin
    .from("crm_attendances")
    .insert({
      clinicorp_id: `api-${randomUUID()}`,
      org_id: ctx.orgId,
      appt_date: date,
      from_time: time,
      phone,
      patient_name: name,
      category,
      status: "agendado",
      in_funnel: true,
      created_by: "API",
      synced_at: new Date().toISOString(),
    })
    .select("*")
    .single();

  if (attErr || !att) {
    return apiError("insert_failed", attErr?.message ?? "Erro ao criar agendamento.", 500);
  }

  return apiOk(
    { created: true, provider: "crm_attendances", appointment: att },
    undefined,
    201
  );
}
