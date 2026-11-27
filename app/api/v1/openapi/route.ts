import { NextRequest } from "next/server";
import { buildOpenApiSpec } from "@/lib/api-v1-spec";
import { CORS_HEADERS, apiOptions } from "@/lib/server/api-auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function OPTIONS() {
  return apiOptions();
}

export async function GET(req: NextRequest) {
  const origin = req.nextUrl.origin;
  const spec = buildOpenApiSpec(`${origin}/api/v1`);
  return Response.json(spec, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      "Cache-Control": "public, max-age=60",
    },
  });
}
