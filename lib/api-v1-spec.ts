import { API_SCOPES } from "./server/api-auth";
import { WEBHOOK_EVENTS } from "./server/webhooks";

const STANDARD_RESPONSES = {
  Unauthorized: {
    description: "API key ausente, inválida ou revogada",
    content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
  },
  Forbidden: {
    description: "Escopo insuficiente para a operação",
    content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
  },
  RateLimited: {
    description: "Limite de requisições por minuto excedido",
    content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
  },
};

export function buildOpenApiSpec(serverUrl = "/api/v1") {
  return {
    openapi: "3.1.0",
    info: {
      title: "ClinPrime CRM API v1",
      version: "1.0.0",
      description:
        "API REST multi-tenant do ClinPrime CRM para gestão de pacientes/leads, funil de vendas, mensagens WhatsApp, agenda, métricas, pagamentos Pix e webhooks assinados.",
    },
    servers: [{ url: serverUrl, description: "ClinPrime CRM API v1" }],
    security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
    tags: [
      { name: "Docs", description: "Especificação OpenAPI pública" },
      { name: "Patients", description: "Gestão de pacientes, atribuição de mídia e LGPD" },
      { name: "Deals", description: "Etapas do funil e movimentação de deals" },
      { name: "Messages", description: "Histórico e envio de mensagens WhatsApp" },
      { name: "Appointments", description: "Consultas Clinicorp e agenda standalone" },
      { name: "Metrics", description: "KPIs mensais, funil por origem e SLA" },
      { name: "Webhooks", description: "Gerenciamento de webhooks de saída" },
      { name: "Payments", description: "Confirmação de pagamentos Pix" },
    ],
    "x-scopes": [...API_SCOPES],
    "x-webhook-events": WEBHOOK_EVENTS.map((event) => ({
      event,
      signature_header: "X-ClinPrime-Signature: sha256=<hmac_hex>",
      event_header: "X-ClinPrime-Event",
    })),
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "cpk_live_<32hex>",
          description: "Authorization: Bearer cpk_live_<32hex>",
        },
        apiKeyAuth: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
          description: "Header X-API-Key: cpk_live_<32hex>",
        },
      },
      schemas: {
        ApiError: {
          type: "object",
          required: ["ok", "error"],
          properties: {
            ok: { type: "boolean", const: false },
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
                details: {},
              },
            },
          },
        },
        Patient: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            org_id: { type: "string", format: "uuid" },
            name: { type: "string" },
            phone: { type: "string" },
            email: { type: ["string", "null"] },
            cpf: { type: ["string", "null"] },
            treatment_interest: { type: ["string", "null"] },
            treatment_value: { type: ["number", "null"] },
            source: { type: ["string", "null"] },
            notes: { type: ["string", "null"] },
            tags: { type: "array", items: { type: "string" } },
            channel: { type: ["string", "null"] },
            front: { type: ["string", "null"], enum: ["recepcao", "crc_leads", "comercial", "pos_venda", null] },
            ctwa_clid: { type: ["string", "null"] },
            ad_id: { type: ["string", "null"] },
            ad_headline: { type: ["string", "null"] },
            utm_source: { type: ["string", "null"] },
            utm_medium: { type: ["string", "null"] },
            utm_campaign: { type: ["string", "null"] },
            fbc: { type: ["string", "null"] },
            fbp: { type: ["string", "null"] },
            gclid: { type: ["string", "null"] },
            consent_status: { type: ["string", "null"], enum: ["pending", "granted", "revoked", null] },
            marketing_opt_out: { type: "boolean" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        PatientCreateInput: {
          type: "object",
          required: ["phone"],
          properties: {
            name: { type: "string" },
            phone: { type: "string" },
            email: { type: "string" },
            cpf: { type: "string" },
            treatment_interest: { type: "string" },
            treatment_value: { type: "number" },
            source: { type: "string" },
            notes: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            channel: { type: "string" },
            front: { type: "string", enum: ["recepcao", "crc_leads", "comercial", "pos_venda"] },
            ctwa_clid: { type: "string" },
            ad_id: { type: "string" },
            ad_headline: { type: "string" },
            utm_source: { type: "string" },
            utm_medium: { type: "string" },
            utm_campaign: { type: "string" },
            fbc: { type: "string" },
            fbp: { type: "string" },
            gclid: { type: "string" },
            consent_status: { type: "string", enum: ["pending", "granted", "revoked"] },
            marketing_opt_out: { type: "boolean" },
          },
        },
        PatientPatchInput: {
          type: "object",
          properties: {
            name: { type: "string" },
            phone: { type: "string" },
            email: { type: ["string", "null"] },
            cpf: { type: ["string", "null"] },
            treatment_interest: { type: ["string", "null"] },
            treatment_value: { type: ["number", "null"] },
            source: { type: ["string", "null"] },
            notes: { type: ["string", "null"] },
            tags: { type: "array", items: { type: "string" } },
            consent_status: { type: "string", enum: ["pending", "granted", "revoked"] },
            marketing_opt_out: { type: "boolean" },
            care_status: { type: "string", enum: ["ativo", "encerrado"] },
            care_closed_reason: { type: ["string", "null"] },
          },
        },
        PipelineStage: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            position: { type: "integer" },
            color: { type: ["string", "null"] },
          },
        },
        Deal: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            org_id: { type: "string", format: "uuid" },
            patient_id: { type: "string", format: "uuid" },
            stage_id: { type: "string", format: "uuid" },
            position: { type: "integer" },
            moved_at: { type: ["string", "null"], format: "date-time" },
            lost_reason: { type: ["string", "null"] },
            lost_at: { type: ["string", "null"], format: "date-time" },
            created_at: { type: "string", format: "date-time" },
          },
        },
        Message: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            patient_id: { type: "string", format: "uuid" },
            channel_id: { type: ["string", "null"], format: "uuid" },
            direction: { type: "string", enum: ["inbound", "outbound"] },
            content: { type: "string" },
            message_type: { type: "string" },
            status: { type: "string" },
            created_at: { type: "string", format: "date-time" },
          },
        },
        MessageSendInput: {
          type: "object",
          required: ["patient_id"],
          properties: {
            patient_id: { type: "string", format: "uuid" },
            text: { type: "string" },
            template_name: { type: "string" },
            template_params: { type: "array", items: { type: "string" } },
            channel_id: { type: "string", format: "uuid" },
          },
        },
        AppointmentCreateInput: {
          type: "object",
          required: ["date", "time"],
          properties: {
            patient_id: { type: "string", format: "uuid" },
            name: { type: "string" },
            phone: { type: "string" },
            email: { type: "string" },
            date: { type: "string", format: "date" },
            time: { type: "string", example: "14:30" },
            duration: { type: "integer", default: 30 },
            category: { type: "string" },
            notes: { type: "string" },
            mode: { type: "string", enum: ["auto", "clinicorp", "standalone"] },
          },
        },
        AppointmentPatchInput: {
          type: "object",
          required: ["status"],
          properties: {
            status: { type: "string", enum: ["agendado", "compareceu", "faltou", "cancelled"] },
          },
        },
        Webhook: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            name: { type: "string" },
            target_url: { type: "string", format: "uri" },
            events: { type: "array", items: { type: "string" } },
            is_active: { type: "boolean" },
            last_triggered_at: { type: ["string", "null"], format: "date-time" },
            last_status: { type: ["integer", "null"] },
            created_at: { type: "string", format: "date-time" },
          },
        },
        WebhookCreateInput: {
          type: "object",
          required: ["name", "target_url", "events"],
          properties: {
            name: { type: "string" },
            target_url: { type: "string", format: "uri" },
            events: { type: "array", items: { type: "string" } },
            secret: { type: "string" },
            is_active: { type: "boolean", default: true },
          },
        },
        PixWebhookInput: {
          type: "object",
          properties: {
            txid: { type: "string" },
            external_id: { type: "string" },
            event: { type: "string" },
            paid_at: { type: "string", format: "date-time" },
            payment: {
              type: "object",
              properties: {
                id: { type: "string" },
                externalReference: { type: "string" },
                value: { type: "number" },
              },
            },
          },
        },
        WebhookEventPayload: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            event: { type: "string", enum: [...WEBHOOK_EVENTS, "webhook.test"] },
            org_id: { type: "string", format: "uuid" },
            created_at: { type: "string", format: "date-time" },
            data: { type: "object", additionalProperties: true },
          },
        },
      },
    },
    paths: {
      "/openapi": {
        get: {
          tags: ["Docs"],
          summary: "Especificação OpenAPI 3.1 pública",
          security: [],
          responses: {
            "200": { description: "Documento OpenAPI 3.1 JSON" },
          },
        },
      },
      "/patients": {
        get: {
          tags: ["Patients"],
          summary: "Lista pacientes da organização",
          "x-scope": "patients:read",
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer", default: 50, maximum: 200 } },
            { name: "offset", in: "query", schema: { type: "integer", default: 0 } },
            { name: "phone", in: "query", schema: { type: "string" } },
            { name: "source", in: "query", schema: { type: "string" } },
            { name: "utm_campaign", in: "query", schema: { type: "string" } },
            { name: "updated_since", in: "query", schema: { type: "string", format: "date-time" } },
          ],
          responses: {
            "200": { description: "Lista paginada de pacientes" },
            "401": STANDARD_RESPONSES.Unauthorized,
            "403": STANDARD_RESPONSES.Forbidden,
            "429": STANDARD_RESPONSES.RateLimited,
          },
        },
        post: {
          tags: ["Patients"],
          summary: "Cria ou atualiza lead por telefone canônico",
          "x-scope": "patients:write",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/PatientCreateInput" } } },
          },
          responses: {
            "201": { description: "Paciente criado (dispara webhook patient.created)" },
            "200": { description: "Paciente existente atualizado" },
            "401": STANDARD_RESPONSES.Unauthorized,
            "403": STANDARD_RESPONSES.Forbidden,
          },
        },
      },
      "/patients/{id}": {
        get: {
          tags: ["Patients"],
          summary: "Ficha completa do paciente (deals, mensagens e agendamentos)",
          "x-scope": "patients:read",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: {
            "200": { description: "Ficha completa" },
            "404": { description: "Paciente não encontrado" },
          },
        },
        patch: {
          tags: ["Patients"],
          summary: "Atualiza dados, tags ou consentimento LGPD do paciente",
          "x-scope": "patients:write",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/PatientPatchInput" } } },
          },
          responses: {
            "200": { description: "Paciente atualizado" },
            "404": { description: "Paciente não encontrado" },
          },
        },
        delete: {
          tags: ["Patients"],
          summary: "Remove ou anonimiza (?mode=anonymize) paciente",
          "x-scope": "patients:write",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } },
            { name: "mode", in: "query", schema: { type: "string", enum: ["anonymize"] } },
          ],
          responses: {
            "200": { description: "Operação concluída" },
            "404": { description: "Paciente não encontrado" },
          },
        },
      },
      "/deals": {
        get: {
          tags: ["Deals"],
          summary: "Lista etapas do funil e deals da organização",
          "x-scope": "deals:read",
          parameters: [
            { name: "stage_id", in: "query", schema: { type: "string", format: "uuid" } },
            { name: "patient_id", in: "query", schema: { type: "string", format: "uuid" } },
          ],
          responses: { "200": { description: "Etapas e deals" } },
        },
        post: {
          tags: ["Deals"],
          summary: "Cria ou move deal para uma etapa",
          "x-scope": "deals:write",
          responses: { "200": { description: "Deal atualizado" }, "201": { description: "Deal criado" } },
        },
      },
      "/deals/{id}": {
        patch: {
          tags: ["Deals"],
          summary: "Move deal de etapa e registra motivo de perda opcional",
          "x-scope": "deals:write",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { "200": { description: "Deal movido (dispara webhook deal.stage_changed)" } },
        },
      },
      "/messages": {
        get: {
          tags: ["Messages"],
          summary: "Lista mensagens de um paciente",
          "x-scope": "messages:read",
          parameters: [
            { name: "patient_id", in: "query", required: true, schema: { type: "string", format: "uuid" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 50 } },
            { name: "offset", in: "query", schema: { type: "integer", default: 0 } },
          ],
          responses: { "200": { description: "Lista de mensagens" } },
        },
        post: {
          tags: ["Messages"],
          summary: "Envia mensagem de texto/template via WhatsApp ou enfileira",
          "x-scope": "messages:write",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/MessageSendInput" } } },
          },
          responses: { "201": { description: "Mensagem enviada/enfileirada (dispara message.sent)" } },
        },
      },
      "/appointments": {
        get: {
          tags: ["Appointments"],
          summary: "Lista consultas (Clinicorp + standalone) por período",
          "x-scope": "appointments:read",
          parameters: [
            { name: "from", in: "query", schema: { type: "string", format: "date" } },
            { name: "to", in: "query", schema: { type: "string", format: "date" } },
          ],
          responses: { "200": { description: "Consultas no período" } },
        },
        post: {
          tags: ["Appointments"],
          summary: "Cria agendamento via Clinicorp ou standalone",
          "x-scope": "appointments:write",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AppointmentCreateInput" } } },
          },
          responses: { "201": { description: "Agendamento criado" } },
        },
      },
      "/appointments/{id}": {
        patch: {
          tags: ["Appointments"],
          summary: "Atualiza status da consulta (compareceu, faltou, cancelled)",
          "x-scope": "appointments:write",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/AppointmentPatchInput" } } },
          },
          responses: { "200": { description: "Status atualizado (dispara appointment.status_changed)" } },
        },
      },
      "/metrics": {
        get: {
          tags: ["Metrics"],
          summary: "Retorna métricas do mês, funil por origem e SLA médio de 1ª resposta",
          "x-scope": "metrics:read",
          parameters: [
            { name: "year", in: "query", schema: { type: "integer" } },
            { name: "month", in: "query", schema: { type: "integer" } },
            { name: "from", in: "query", schema: { type: "string", format: "date" } },
            { name: "to", in: "query", schema: { type: "string", format: "date" } },
          ],
          responses: { "200": { description: "Métricas consolidadas" } },
        },
      },
      "/webhooks": {
        get: {
          tags: ["Webhooks"],
          summary: "Lista webhooks cadastrados na organização",
          "x-scope": "webhooks:manage",
          responses: { "200": { description: "Lista de webhooks" } },
        },
        post: {
          tags: ["Webhooks"],
          summary: "Cadastra um webhook de saída",
          "x-scope": "webhooks:manage",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookCreateInput" } } },
          },
          responses: { "201": { description: "Webhook criado" } },
        },
        delete: {
          tags: ["Webhooks"],
          summary: "Remove um webhook da organização",
          "x-scope": "webhooks:manage",
          parameters: [{ name: "id", in: "query", schema: { type: "string", format: "uuid" } }],
          responses: { "200": { description: "Webhook removido" } },
        },
      },
      "/payments/pix-webhook": {
        post: {
          tags: ["Payments"],
          summary: "Recebe confirmação de pagamento Pix (Asaas ou externo)",
          requestBody: {
            required: true,
            content: { "application/json": { schema: { $ref: "#/components/schemas/PixWebhookInput" } } },
          },
          responses: {
            "200": { description: "Pagamento confirmado (dispara webhook payment.confirmed)" },
            "404": { description: "Cobrança Pix não encontrada" },
          },
        },
      },
    },
  };
}

export const OPENAPI_SPEC = buildOpenApiSpec();
