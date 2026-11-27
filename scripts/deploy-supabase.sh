#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# ClinPrime CRM — Script de Deploy Supabase (Migrations + Edge Functions)
# Projeto alvo padrão: sterdootrqzlnbbidkcj
#
# Pré-requisitos:
#   1. Node.js / npx disponível e autenticado no Supabase CLI (`npx supabase login`)
#      ou variável `SUPABASE_ACCESS_TOKEN` definida no ambiente.
#   2. Executar a partir da raiz do repositório (ou de qualquer pasta; o script
#      resolve automaticamente o diretório raiz).
#
# Uso:
#   ./scripts/deploy-supabase.sh
#   ./scripts/deploy-supabase.sh --skip-link       # pula `supabase link` se já linkado
#   ./scripts/deploy-supabase.sh --functions-only  # pula `supabase db push`
#   ./scripts/deploy-supabase.sh --db-only         # aplica apenas migrations
# ==============================================================================

PROJECT_REF="${SUPABASE_PROJECT_REF:-sterdootrqzlnbbidkcj}"
SKIP_LINK=false
DEPLOY_DB=true
DEPLOY_FUNCTIONS=true

for arg in "$@"; do
  case "$arg" in
    --skip-link)
      SKIP_LINK=true
      ;;
    --functions-only)
      DEPLOY_DB=false
      ;;
    --db-only)
      DEPLOY_FUNCTIONS=false
      ;;
    -h|--help)
      sed -n '3,22p' "$0"
      exit 0
      ;;
    *)
      echo "Argumento desconhecido: $arg" >&2
      echo "Use --help para ver as opções disponíveis." >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# Funções com verificação de JWT habilitada (padrão do Supabase)
JWT_FUNCTIONS=(
  "wa-media"
  "whatsapp-onboard"
  "team-invite"
)

# Funções com --no-verify-jwt (webhooks externos, crons, proxies internos via x-system-key / HMAC)
NO_JWT_FUNCTIONS=(
  "health-monitor"
  "whatsapp-webhook"
  "whatsapp-send"
  "evolution-proxy"
  "cadence-runner"
  "clinicorp-agenda"
  "dify-proxy"
  "meta-capi"
)

echo "======================================================================"
echo "ClinPrime CRM · Deploy Supabase"
echo "Project Ref: $PROJECT_REF"
echo "Diretório:   $REPO_ROOT"
echo "======================================================================"

if [ "$SKIP_LINK" = false ]; then
  echo ""
  echo "[1/3] Linkando projeto Supabase ($PROJECT_REF)..."
  echo "      (Dica: passe --skip-link se o projeto local já estiver linkado.)"
  npx supabase link --project-ref "$PROJECT_REF"
else
  echo ""
  echo "[1/3] Link pulado (--skip-link)."
fi

if [ "$DEPLOY_DB" = true ]; then
  echo ""
  echo "[2/3] Aplicando migrations no banco (supabase db push)..."
  npx supabase db push
else
  echo ""
  echo "[2/3] Migrations puladas (--functions-only)."
fi

if [ "$DEPLOY_FUNCTIONS" = true ]; then
  echo ""
  echo "[3/3] Deployando Edge Functions..."

  for fn in "${JWT_FUNCTIONS[@]}"; do
    echo "  -> Deployando $fn (JWT verify ENABLED)..."
    npx supabase functions deploy "$fn" --project-ref "$PROJECT_REF"
  done

  for fn in "${NO_JWT_FUNCTIONS[@]}"; do
    echo "  -> Deployando $fn (--no-verify-jwt)..."
    npx supabase functions deploy "$fn" --no-verify-jwt --project-ref "$PROJECT_REF"
  done
else
  echo ""
  echo "[3/3] Edge Functions puladas (--db-only)."
fi

echo ""
echo "======================================================================"
echo "Deploy concluído com sucesso para o projeto $PROJECT_REF!"
echo "======================================================================"
