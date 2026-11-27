import { createHash, randomBytes } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient, isMissingRelationError } from "./supabase-admin";

export const API_SCOPES = [
  "patients:read",
  "patients:write",
  "deals:read",
  "deals:write",
  "messages:read",
  "messages:write",
  "appointments:read",
  "appointments:write",
  "metrics:read",
  "webhooks:manage",
  "*",
] as const;

export type ApiScope = (typeof API_SCOPES)[number];

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, X-API-Key, Content-Type",
};

export function apiOk<T>(
  data: T,
  meta?: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  const body = meta ? { ok: true, data, meta } : { ok: true, data };
  return Response.json(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export function apiError(
  code: string,
  message: string,
  status = 400,
  details?: unknown,
  extraHeaders?: Record<string, string>
): Response {
  const errorPayload: Record<string, unknown> = { code, message };
  if (details !== undefined) errorPayload.details = details;
  return Response.json(
    { ok: false, error: errorPayload },
    {
      status,
      headers: {
        ...CORS_HEADERS,
        "Cache-Control": "no-store",
        ...extraHeaders,
      },
    }
  );
}

export function apiOptions(): Response {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export function hashApiKey(rawKey: string): string {
  return createHash("sha256").update(rawKey).digest("hex");
}

export function generateApiKey(): { rawKey: string; prefix: string; hash: string } {
  const rawKey = `cpk_live_${randomBytes(16).toString("hex")}`;
  return {
    rawKey,
    prefix: rawKey.slice(0, 16),
    hash: hashApiKey(rawKey),
  };
}

export function isValidApiKeyFormat(rawKey: string): boolean {
  return /^cpk_live_[0-9a-f]{32}$/i.test(rawKey);
}

export function extractApiKey(req: Pick<Request, "headers">): string | null {
  const auth = req.headers.get("authorization");
  if (auth) {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match) {
      const token = match[1].trim();
      if (token.startsWith("cpk_live_")) return token;
    }
  }
  const xApiKey = req.headers.get("x-api-key")?.trim();
  if (xApiKey && xApiKey.startsWith("cpk_live_")) {
    return xApiKey;
  }
  return null;
}

export function hasScope(keyScopes: readonly string[], requiredScope?: string): boolean {
  if (!requiredScope) return true;
  if (keyScopes.includes("*")) return true;
  if (keyScopes.includes(requiredScope)) return true;
  const [resource] = requiredScope.split(":");
  if (resource && keyScopes.includes(`${resource}:*`)) return true;
  return false;
}

type RateBucket = { count: number; resetAt: number };
const rateBuckets = new Map<string, RateBucket>();

export function checkRateLimit(
  keyId: string,
  limitPerMin: number,
  now = Date.now(),
  store: Map<string, RateBucket> = rateBuckets
): { allowed: boolean; remaining: number; resetAt: number } {
  const limit = Number.isFinite(limitPerMin) && limitPerMin > 0 ? Math.floor(limitPerMin) : 120;
  const windowMs = 60_000;

  if (store.size > 5000) {
    for (const [k, v] of store.entries()) {
      if (v.resetAt <= now) store.delete(k);
    }
  }

  const current = store.get(keyId);
  if (!current || current.resetAt <= now) {
    const resetAt = now + windowMs;
    store.set(keyId, { count: 1, resetAt });
    return { allowed: true, remaining: Math.max(0, limit - 1), resetAt };
  }

  if (current.count >= limit) {
    return { allowed: false, remaining: 0, resetAt: current.resetAt };
  }

  current.count += 1;
  return { allowed: true, remaining: Math.max(0, limit - current.count), resetAt: current.resetAt };
}

export type ApiAuthContext = {
  orgId: string;
  keyId: string;
  keyName: string;
  scopes: string[];
  admin: SupabaseClient;
};

export type ApiAuthResult =
  | { ok: true; ctx: ApiAuthContext }
  | { ok: false; response: Response };

export async function authenticateApiRequest(
  req: Request,
  requiredScope?: ApiScope,
  adminClient?: SupabaseClient
): Promise<ApiAuthResult> {
  const rawKey = extractApiKey(req);
  if (!rawKey || !isValidApiKeyFormat(rawKey)) {
    return {
      ok: false,
      response: apiError(
        "unauthorized",
        "API key ausente ou inválida. Envie Authorization: Bearer cpk_live_... ou X-API-Key.",
        401
      ),
    };
  }

  let admin: SupabaseClient;
  try {
    admin = adminClient ?? createAdminClient();
  } catch (err) {
    return {
      ok: false,
      response: apiError(
        "service_unavailable",
        err instanceof Error ? err.message : "Servidor sem credencial admin configurada.",
        503
      ),
    };
  }

  const keyHash = hashApiKey(rawKey);
  const { data: row, error } = await admin
    .from("crm_api_keys")
    .select("id, org_id, name, scopes, rate_limit_per_min, revoked_at")
    .eq("key_hash", keyHash)
    .is("revoked_at", null)
    .maybeSingle();

  if (error) {
    if (isMissingRelationError(error)) {
      return {
        ok: false,
        response: apiError(
          "migration_required",
          "Tabela crm_api_keys ainda não foi aplicada no banco.",
          503
        ),
      };
    }
    return {
      ok: false,
      response: apiError("auth_error", "Falha ao validar chave de API.", 500),
    };
  }

  if (!row) {
    return {
      ok: false,
      response: apiError("unauthorized", "Chave de API inválida ou revogada.", 401),
    };
  }

  const rl = checkRateLimit(row.id as string, Number(row.rate_limit_per_min ?? 120));
  if (!rl.allowed) {
    const retryAfter = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
    return {
      ok: false,
      response: apiError(
        "rate_limit_exceeded",
        "Limite de requisições por minuto excedido para esta chave.",
        429,
        { retry_after_seconds: retryAfter },
        { "Retry-After": String(retryAfter) }
      ),
    };
  }

  const scopes = Array.isArray(row.scopes) ? (row.scopes as string[]) : [];
  if (!hasScope(scopes, requiredScope)) {
    return {
      ok: false,
      response: apiError(
        "insufficient_scope",
        `Escopo insuficiente. Necessário: ${requiredScope}`,
        403,
        { required: requiredScope, granted: scopes }
      ),
    };
  }

  // Best-effort update of last_used_at without blocking response.
  void Promise.resolve(
    admin
      .from("crm_api_keys")
      .update({ last_used_at: new Date().toISOString() })
      .eq("id", row.id)
  ).catch(() => null);

  return {
    ok: true,
    ctx: {
      orgId: row.org_id as string,
      keyId: row.id as string,
      keyName: row.name as string,
      scopes,
      admin,
    },
  };
}

/** Matches Postgres public.phone_canon(text): DDD + last 8 digits. */
export function phoneCanon(phone: string | null | undefined): string | null {
  let d = String(phone ?? "").replace(/\D/g, "");
  if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
  return d.length < 10 ? null : d.slice(0, 2) + d.slice(-8);
}

/** Normalizes Brazilian phone digits into CRM local format (10 or 11 digits without 55). */
export function normalizeLocalPhone(phone: string | null | undefined): string {
  let d = String(phone ?? "").replace(/\D/g, "");
  if (d.startsWith("55") && d.length >= 12) d = d.slice(2);
  if (d.length === 10 && /^[6-9]$/.test(d[2])) {
    d = d.slice(0, 2) + "9" + d.slice(2);
  }
  return d;
}

export function parsePagination(searchParams: URLSearchParams, defaultLimit = 50, maxLimit = 200) {
  const rawLimit = Number(searchParams.get("limit") ?? defaultLimit);
  const rawOffset = Number(searchParams.get("offset") ?? 0);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), maxLimit) : defaultLimit;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
  return { limit, offset };
}
