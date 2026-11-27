import { NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getMyOrg } from "@/lib/org";
import { createAdminClient, isMissingRelationError } from "@/lib/server/supabase-admin";
import { deliverWebhookTarget } from "@/lib/server/webhooks";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const org = await getMyOrg(supabase);
  if (!org) {
    return Response.json({ ok: false, error: "Não autenticado." }, { status: 401 });
  }
  if (org.role !== "admin") {
    return Response.json(
      { ok: false, error: "Somente administradores podem testar webhooks." },
      { status: 403 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "Corpo JSON inválido." }, { status: 400 });
  }

  const webhookId = typeof body.webhook_id === "string" ? body.webhook_id.trim() : "";
  if (!webhookId) {
    return Response.json({ ok: false, error: "Informe 'webhook_id'." }, { status: 400 });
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

  const { data: hook, error } = await admin
    .from("crm_webhooks")
    .select("id, org_id, name, target_url, secret")
    .eq("id", webhookId)
    .eq("org_id", org.id)
    .maybeSingle();

  if (error) {
    if (isMissingRelationError(error)) {
      return Response.json(
        { ok: false, error: "Tabela crm_webhooks ainda não aplicada no banco." },
        { status: 503 }
      );
    }
    return Response.json({ ok: false, error: error.message }, { status: 500 });
  }
  if (!hook) {
    return Response.json({ ok: false, error: "Webhook não encontrado." }, { status: 404 });
  }

  const delivery = await deliverWebhookTarget(
    {
      id: hook.id as string,
      org_id: hook.org_id as string,
      target_url: hook.target_url as string,
      secret: hook.secret as string,
    },
    "webhook.test",
    {
      ping: true,
      webhook_name: hook.name,
      triggered_by: org.userId,
      timestamp: new Date().toISOString(),
    },
    admin
  );

  return Response.json({ ok: true, delivery });
}
