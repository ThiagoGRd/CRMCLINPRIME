import { NextRequest } from "next/server";
import {
  apiError,
  apiOk,
  apiOptions,
  authenticateApiRequest,
} from "@/lib/server/api-auth";
import { isMissingRelationError } from "@/lib/server/supabase-admin";
import { WEBHOOK_EVENTS, generateWebhookSecret } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VALID_EVENTS = new Set<string>([...WEBHOOK_EVENTS, "*"]);

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "webhooks:manage");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  const { data, error } = await ctx.admin
    .from("crm_webhooks")
    .select("id, org_id, name, target_url, events, is_active, last_triggered_at, last_status, created_at")
    .eq("org_id", ctx.orgId)
    .order("created_at", { ascending: false });

  if (error) {
    if (isMissingRelationError(error)) {
      return apiError("migration_required", "Tabela crm_webhooks ainda não foi aplicada no banco.", 503);
    }
    return apiError("query_failed", error.message, 500);
  }

  return apiOk(data ?? []);
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "webhooks:manage");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return apiError("invalid_json", "Corpo JSON inválido.", 400);
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const targetUrl = typeof body.target_url === "string" ? body.target_url.trim() : "";
  const eventsRaw = Array.isArray(body.events) ? body.events : [];
  const events = eventsRaw.filter((e): e is string => typeof e === "string" && VALID_EVENTS.has(e));
  const secret =
    typeof body.secret === "string" && body.secret.trim().length >= 8
      ? body.secret.trim()
      : generateWebhookSecret();
  const isActive = typeof body.is_active === "boolean" ? body.is_active : true;

  if (!name) {
    return apiError("validation_error", "Campo 'name' é obrigatório.", 400);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    return apiError("validation_error", "Campo 'target_url' inválido.", 400);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return apiError("validation_error", "target_url deve usar http:// ou https://.", 400);
  }
  if (events.length === 0) {
    return apiError(
      "validation_error",
      `Informe ao menos um evento válido: ${[...VALID_EVENTS].join(", ")}`,
      400
    );
  }

  const { data: created, error } = await ctx.admin
    .from("crm_webhooks")
    .insert({
      org_id: ctx.orgId,
      name,
      target_url: parsedUrl.toString(),
      secret,
      events,
      is_active: isActive,
    })
    .select("id, org_id, name, target_url, secret, events, is_active, last_triggered_at, last_status, created_at")
    .single();

  if (error) {
    if (isMissingRelationError(error)) {
      return apiError("migration_required", "Tabela crm_webhooks ainda não foi aplicada no banco.", 503);
    }
    return apiError("insert_failed", error.message, 500);
  }

  return apiOk({ webhook: created }, undefined, 201);
}

export async function DELETE(req: NextRequest) {
  const auth = await authenticateApiRequest(req, "webhooks:manage");
  if (!auth.ok) return auth.response;
  const { ctx } = auth;

  let id = req.nextUrl.searchParams.get("id")?.trim() ?? "";
  if (!id) {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body && typeof body.id === "string") id = body.id.trim();
  }
  if (!id) {
    return apiError("validation_error", "Informe o 'id' do webhook.", 400);
  }

  const { data: deleted, error } = await ctx.admin
    .from("crm_webhooks")
    .delete()
    .eq("id", id)
    .eq("org_id", ctx.orgId)
    .select("id")
    .maybeSingle();

  if (error) {
    if (isMissingRelationError(error)) {
      return apiError("migration_required", "Tabela crm_webhooks ainda não foi aplicada no banco.", 503);
    }
    return apiError("delete_failed", error.message, 500);
  }
  if (!deleted) {
    return apiError("not_found", "Webhook não encontrado.", 404);
  }

  return apiOk({ deleted: true, id: deleted.id });
}
