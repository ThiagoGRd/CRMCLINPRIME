import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getMyOrg } from "@/lib/org";
import { API_SCOPES, generateApiKey } from "@/lib/server/api-auth";
import { createAdminClient, isMissingRelationError } from "@/lib/server/supabase-admin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VALID_SCOPES = new Set<string>(API_SCOPES);

async function requireAdminSession() {
  const supabase = await createClient();
  const org = await getMyOrg(supabase);
  if (!org) {
    return { ok: false as const, response: Response.json({ ok: false, error: "Não autenticado." }, { status: 401 }) };
  }
  if (org.role !== "admin") {
    return {
      ok: false as const,
      response: Response.json(
        { ok: false, error: "Somente administradores podem gerenciar chaves de API." },
        { status: 403 }
      ),
    };
  }
  return { ok: true as const, org, supabase };
}

export async function GET() {
  const session = await requireAdminSession();
  if (!session.ok) return session.response;
  const { org } = session;

  let admin;
  try {
    admin = createAdminClient();
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : "Credencial admin ausente." },
      { status: 503 }
    );
  }

  const [keysRes, hooksRes, deliveriesRes] = await Promise.all([
    admin
      .from("crm_api_keys")
      .select("id, name, key_prefix, scopes, rate_limit_per_min, last_used_at, revoked_at, created_at")
      .eq("org_id", org.id)
      .order("created_at", { ascending: false }),
    admin
      .from("crm_webhooks")
      .select("id, name, target_url, events, is_active, last_triggered_at, last_status, created_at")
      .eq("org_id", org.id)
      .order("created_at", { ascending: false }),
    admin
      .from("crm_webhook_deliveries")
      .select("id, webhook_id, event_type, response_status, ok, created_at")
      .eq("org_id", org.id)
      .order("created_at", { ascending: false })
      .limit(20),
  ]);

  if (keysRes.error && isMissingRelationError(keysRes.error)) {
    return Response.json({
      ok: true,
      migrated: false,
      keys: [],
      webhooks: [],
      deliveries: [],
    });
  }

  if (keysRes.error) {
    return Response.json({ ok: false, error: keysRes.error.message }, { status: 500 });
  }

  return Response.json({
    ok: true,
    migrated: true,
    keys: keysRes.data ?? [],
    webhooks: hooksRes.error && isMissingRelationError(hooksRes.error) ? [] : hooksRes.data ?? [],
    deliveries:
      deliveriesRes.error && isMissingRelationError(deliveriesRes.error) ? [] : deliveriesRes.data ?? [],
  });
}

export async function POST(req: NextRequest) {
  const session = await requireAdminSession();
  if (!session.ok) return session.response;
  const { org } = session;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const scopesRaw = Array.isArray(body.scopes) ? body.scopes : [];
  const scopes = scopesRaw.filter((s): s is string => typeof s === "string" && VALID_SCOPES.has(s));
  const rawRate = Number(body.rate_limit_per_min ?? 120);
  const rateLimit =
    Number.isFinite(rawRate) && rawRate >= 1 && rawRate <= 5000 ? Math.floor(rawRate) : 120;

  if (!name) {
    return Response.json({ ok: false, error: "Informe um nome para a chave." }, { status: 400 });
  }
  if (scopes.length === 0) {
    return Response.json({ ok: false, error: "Selecione ao menos um escopo." }, { status: 400 });
  }

  let admin;
  try {
    admin = createAdminClient();
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : "Credencial admin ausente." },
      { status: 503 }
    );
  }

  const { rawKey, prefix, hash } = generateApiKey();
  const { data: created, error } = await admin
    .from("crm_api_keys")
    .insert({
      org_id: org.id,
      name,
      key_prefix: prefix,
      key_hash: hash,
      scopes,
      rate_limit_per_min: rateLimit,
      created_by: org.userId,
    })
    .select("id, name, key_prefix, scopes, rate_limit_per_min, last_used_at, revoked_at, created_at")
    .single();

  if (error) {
    if (isMissingRelationError(error)) {
      return Response.json(
        { ok: false, error: "Tabela crm_api_keys ainda não aplicada no banco." },
        { status: 503 }
      );
    }
    return Response.json({ ok: false, error: error.message }, { status: 500 });
  }

  return Response.json(
    {
      ok: true,
      key: created,
      secret: rawKey,
    },
    { status: 201 }
  );
}

export async function DELETE(req: NextRequest) {
  const session = await requireAdminSession();
  if (!session.ok) return session.response;
  const { org } = session;

  let id = req.nextUrl.searchParams.get("id")?.trim() ?? "";
  if (!id) {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body && typeof body.id === "string") id = body.id.trim();
  }
  if (!id) {
    return Response.json({ ok: false, error: "Informe o 'id' da chave." }, { status: 400 });
  }

  let admin;
  try {
    admin = createAdminClient();
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : "Credencial admin ausente." },
      { status: 503 }
    );
  }

  const { data: revoked, error } = await admin
    .from("crm_api_keys")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", id)
    .eq("org_id", org.id)
    .is("revoked_at", null)
    .select("id, revoked_at")
    .maybeSingle();

  if (error) {
    if (isMissingRelationError(error)) {
      return Response.json(
        { ok: false, error: "Tabela crm_api_keys ainda não aplicada no banco." },
        { status: 503 }
      );
    }
    return Response.json({ ok: false, error: error.message }, { status: 500 });
  }
  if (!revoked) {
    return Response.json({ ok: false, error: "Chave não encontrada ou já revogada." }, { status: 404 });
  }

  return Response.json({ ok: true, revoked: true, id: revoked.id });
}
