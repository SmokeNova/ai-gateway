#!/usr/bin/env bash
# Deploy or roll back the AI gateway container stack in /srv/gateway.
#
# Usage:
#   deploy.sh deploy <gateway-vX.Y.Z>
#   deploy.sh rollback <gateway-vX.Y.Z> [--restore-db] [--from-failed-tag <gateway-vX.Y.Z>]
set -euo pipefail

GATEWAY_DIR="${GATEWAY_DIR:-/srv/gateway}"
IMAGE_REPO="${IMAGE_REPO:-ghcr.io/smokenova/ai-gateway}"
HEALTH_TIMEOUT_S="${HEALTH_TIMEOUT_S:-90}"
ADMIN_LIVEZ_URL="${ADMIN_LIVEZ_URL:-http://127.0.0.1:3002/livez}"

ENV_FILE="${GATEWAY_DIR}/.env"
DATA_DIR="${GATEWAY_DIR}/data"
DB_PATH="${DATA_DIR}/freeapi.db"
SNAP_DIR="${GATEWAY_DIR}/snapshots"
CURRENT_TAG_FILE="${GATEWAY_DIR}/.current-tag"

TAG_RE='^gateway-v[0-9]+\.[0-9]+\.[0-9]+$'

log() {
  echo "[deploy] $*"
}

warn() {
  echo "[deploy] WARNING: $*" >&2
}

fail() {
  echo "[deploy] ERROR: $*" >&2
}

read_env_var() {
  local key="$1"
  [[ -f "$ENV_FILE" ]] || return 0
  local line
  line="$(grep -E "^${key}=" "$ENV_FILE" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 0
  local val="${line#*=}"
  val="${val%$'\r'}"
  if [[ "$val" =~ ^\"(.*)\"$ ]]; then
    val="${BASH_REMATCH[1]}"
  elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
    val="${BASH_REMATCH[1]}"
  fi
  printf '%s' "$val"
}

set_env_image() {
  local new_image="$1"
  local tmp
  tmp="$(mktemp "${GATEWAY_DIR}/.env.tmp.XXXXXX")"
  if [[ -f "$ENV_FILE" ]]; then
    grep -v -E '^GATEWAY_IMAGE=' "$ENV_FILE" > "$tmp" || true
  fi
  printf 'GATEWAY_IMAGE=%s\n' "$new_image" >> "$tmp"
  chmod 0600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

db_schema_signature() {
  if [[ ! -f "$DB_PATH" ]]; then
    printf 'none:none'
    return 0
  fi
  local u g
  u="$(sqlite3 "$DB_PATH" "SELECT CASE WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='migrations') THEN COALESCE((SELECT MAX(id) FROM migrations), 0) ELSE 'none' END;" 2>/dev/null || echo 'err')"
  g="$(sqlite3 "$DB_PATH" "SELECT CASE WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='gateway_migrations') THEN COALESCE((SELECT MAX(version) FROM gateway_migrations), 0) ELSE 'none' END;" 2>/dev/null || echo 'err')"
  printf '%s:%s' "$u" "$g"
}

snapshot_db() {
  local tag="$1"
  [[ -f "$DB_PATH" ]] || return 0
  mkdir -p "$SNAP_DIR"
  local dest="${SNAP_DIR}/pre-${tag}.db"
  sqlite3 "$DB_PATH" ".backup '${dest}'"
  chmod 0600 "$dest" 2>/dev/null || true
  log "Saved DB snapshot: ${dest}"

  # Keep 5 newest pre-*.db snapshots
  local old
  old="$(find "$SNAP_DIR" -maxdepth 1 -type f -name 'pre-*.db' -printf '%T@ %p\n' | sort -rn | tail -n +6 | cut -d' ' -f2- || true)"
  if [[ -n "$old" ]]; then
    while IFS= read -r f; do
      [[ -n "$f" ]] && rm -f "$f"
    done <<< "$old"
  fi
}

compose() {
  (cd "$GATEWAY_DIR" && docker compose "$@")
}

wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT_S))
  while (( SECONDS < deadline )); do
    local code
    code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "$ADMIN_LIVEZ_URL" 2>/dev/null || echo '000')"
    if [[ "$code" == "200" ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

check_port_exposure() {
  local pub_3001
  if pub_3001="$(compose port gateway 3001 2>/dev/null)" && [[ -n "${pub_3001//[$'\r\n ']/}" ]]; then
    fail "Port 3001 must NOT be published on gateway (got: ${pub_3001})"
    return 1
  fi
  local pub_3002
  if ! pub_3002="$(compose port gateway 3002 2>/dev/null)" || [[ -z "$pub_3002" ]]; then
    fail "Admin port 3002 is not bound on gateway"
    return 1
  fi
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    if [[ ! "$line" =~ ^127\.0\.0\.1:3002$ ]]; then
      fail "Admin port 3002 must bind 127.0.0.1 only (got: ${line})"
      return 1
    fi
  done <<< "$pub_3002"
  return 0
}

check_public_surface() {
  [[ -z "${SKIP_PUBLIC_CHECKS:-}" ]] || return 0
  local domain
  domain="$(read_env_var GATEWAY_DOMAIN)"
  if [[ -z "$domain" || "$domain" == "localhost" || "$domain" == "gw.example.com" ]]; then
    return 0
  fi

  local base="https://${domain}"
  local tmp_body
  tmp_body="$(mktemp)"
  trap 'rm -f "$tmp_body"' RETURN

  local status
  status="$(curl -sS -o "$tmp_body" -w '%{http_code}' --max-time 10 "${base}/livez" 2>/dev/null || echo '000')"
  if [[ "$status" != "200" ]]; then
    fail "Public ${base}/livez returned HTTP ${status} (expected 200)"
    return 1
  fi
  local compact
  compact="$(tr -d '[:space:]' < "$tmp_body")"
  if [[ "$compact" != '{"status":"ok"}' ]]; then
    fail "Public ${base}/livez leaked unexpected body: ${compact}"
    return 1
  fi

  local p
  for p in /api/ping /mcp /v1beta/x /; do
    status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "${base}${p}" 2>/dev/null || echo '000')"
    if [[ "$status" != "404" ]]; then
      fail "Public ${base}${p} returned HTTP ${status} (expected 404)"
      return 1
    fi
  done

  status="$(curl -sS -o "$tmp_body" -w '%{http_code}' --max-time 10 "${base}/v1/models" 2>/dev/null || echo '000')"
  if [[ "$status" != "401" ]] || ! grep -q 'invalid_api_key' "$tmp_body"; then
    fail "Keyless ${base}/v1/models returned HTTP ${status} without invalid_api_key"
    return 1
  fi
  return 0
}

soft_canary_check() {
  [[ -z "${SKIP_PUBLIC_CHECKS:-}" ]] || return 0
  local domain canary_key canary_lane webhook
  domain="$(read_env_var GATEWAY_DOMAIN)"
  canary_key="$(read_env_var CANARY_APP_KEY)"
  canary_lane="$(read_env_var CANARY_LANE)"
  canary_lane="${canary_lane:-lane:fast}"
  webhook="$(read_env_var DISCORD_WEBHOOK_URL)"
  [[ -n "$webhook" ]] || webhook="$(read_env_var GATEWAY_DISCORD_WEBHOOK_URL)"

  if [[ -z "$domain" || "$domain" == "localhost" || "$domain" == "gw.example.com" || -z "$canary_key" ]]; then
    return 0
  fi

  local status
  status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 \
    -X POST "https://${domain}/v1/chat/completions" \
    -H "Authorization: Bearer ${canary_key}" \
    -H "Content-Type: application/json" \
    -d "{\"model\":\"${canary_lane}\",\"messages\":[{\"role\":\"user\",\"content\":\"ping\"}],\"max_tokens\":8}" \
    2>/dev/null || echo '000')"

  if [[ "$status" != "200" ]]; then
    warn "Soft canary chat check on ${canary_lane} returned HTTP ${status} (not rolling back — may be a provider outage)."
    if [[ -n "$webhook" ]]; then
      local payload
      payload="$(jq -n --arg msg "AI Gateway soft canary check returned HTTP ${status} on lane ${canary_lane} after deploy (container healthy; not rolled back)." '{content: $msg}')"
      curl -fsS -m 10 -H "Content-Type: application/json" -d "$payload" "$webhook" >/dev/null 2>&1 || true
    fi
  else
    log "Soft canary chat check passed (${canary_lane})."
  fi
}

previous_tag_guess() {
  if [[ -f "$CURRENT_TAG_FILE" ]]; then
    local cur
    cur="$(tr -d '[:space:]' < "$CURRENT_TAG_FILE")"
    if [[ "$cur" =~ $TAG_RE ]]; then
      printf '%s' "$cur"
      return 0
    fi
  fi
  local img
  img="$(read_env_var GATEWAY_IMAGE)"
  if [[ "$img" =~ :(gateway-v[0-9]+\.[0-9]+\.[0-9]+)$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
}

restore_snapshot_file() {
  local snap="$1"
  if [[ ! -f "$snap" ]]; then
    fail "Snapshot file missing: ${snap}"
    return 1
  fi
  log "Restoring DB snapshot ${snap}..."
  compose stop gateway >/dev/null 2>&1 || true
  rm -f "${DB_PATH}-wal" "${DB_PATH}-shm"
  mkdir -p "$DATA_DIR"
  cp "$snap" "$DB_PATH"
  chmod 0600 "$DB_PATH" 2>/dev/null || true
}

do_deploy() {
  local tag="${1:-}"
  if [[ ! "$tag" =~ $TAG_RE ]]; then
    fail "Invalid tag '${tag}' (expected gateway-vX.Y.Z)"
    exit 1
  fi

  local prev_tag pre_schema
  prev_tag="$(previous_tag_guess || true)"
  pre_schema="$(db_schema_signature)"
  mkdir -p "$SNAP_DIR"
  cat > "${SNAP_DIR}/meta-${tag}.env" <<EOF
PREV_TAG=${prev_tag}
PRE_SCHEMA=${pre_schema}
TIMESTAMP=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF
  log "Deploying ${tag} (prev_tag=${prev_tag:-none}, pre_schema=${pre_schema})..."

  snapshot_db "$tag"
  set_env_image "${IMAGE_REPO}:${tag}"

  compose pull gateway
  compose up -d

  if ! wait_healthy || ! check_port_exposure || ! check_public_surface; then
    fail "Hard verification failed after starting ${tag}."
    if [[ -n "$prev_tag" && "$prev_tag" != "$tag" ]]; then
      log "Auto-rolling back to ${prev_tag}..."
      do_rollback "$prev_tag" --from-failed-tag "$tag" || true
    fi
    exit 1
  fi

  printf '%s\n' "$tag" > "$CURRENT_TAG_FILE"
  soft_canary_check
  log "Deploy of ${tag} succeeded."
}

do_rollback() {
  local target_tag="${1:-}"
  shift || true
  if [[ ! "$target_tag" =~ $TAG_RE ]]; then
    fail "Invalid rollback tag '${target_tag}' (expected gateway-vX.Y.Z)"
    exit 1
  fi

  local restore_db=0
  local failed_tag=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --restore-db) restore_db=1; shift ;;
      --from-failed-tag)
        failed_tag="${2:-}"
        shift 2
        ;;
      *)
        fail "Unknown rollback option: $1"
        exit 1
        ;;
    esac
  done

  if [[ -z "$failed_tag" && -f "$CURRENT_TAG_FILE" ]]; then
    local cur
    cur="$(tr -d '[:space:]' < "$CURRENT_TAG_FILE")"
    if [[ "$cur" =~ $TAG_RE && "$cur" != "$target_tag" ]]; then
      failed_tag="$cur"
    fi
  fi

  if [[ "$restore_db" -eq 1 ]]; then
    local snap=""
    if [[ -n "$failed_tag" && -f "${SNAP_DIR}/pre-${failed_tag}.db" ]]; then
      snap="${SNAP_DIR}/pre-${failed_tag}.db"
    else
      snap="$(find "$SNAP_DIR" -maxdepth 1 -type f -name 'pre-*.db' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -n 1 | cut -d' ' -f2- || true)"
    fi
    [[ -n "$snap" ]] && restore_snapshot_file "$snap"
  elif [[ -n "$failed_tag" && -f "${SNAP_DIR}/meta-${failed_tag}.env" ]]; then
    local pre_schema cur_schema
    pre_schema="$(grep -E '^PRE_SCHEMA=' "${SNAP_DIR}/meta-${failed_tag}.env" | tail -n 1 | cut -d= -f2- || true)"
    cur_schema="$(db_schema_signature)"
    if [[ -n "$pre_schema" && "$cur_schema" != "$pre_schema" && -f "${SNAP_DIR}/pre-${failed_tag}.db" ]]; then
      log "Schema changed (${pre_schema} -> ${cur_schema}); restoring pre-${failed_tag}.db."
      restore_snapshot_file "${SNAP_DIR}/pre-${failed_tag}.db"
    else
      log "Schema unchanged (${cur_schema}); keeping live database on rollback."
    fi
  fi

  set_env_image "${IMAGE_REPO}:${target_tag}"
  compose pull gateway || true
  compose up -d

  if ! wait_healthy; then
    fail "Rollback target ${target_tag} did not become healthy within ${HEALTH_TIMEOUT_S}s"
    exit 1
  fi

  printf '%s\n' "$target_tag" > "$CURRENT_TAG_FILE"
  log "Rollback to ${target_tag} complete."
}

main() {
  local action="${1:-}"
  shift || true
  case "$action" in
    deploy) do_deploy "$@" ;;
    rollback) do_rollback "$@" ;;
    *)
      echo "Usage: $0 {deploy|rollback} <gateway-vX.Y.Z> [--restore-db]" >&2
      exit 1
      ;;
  esac
}

main "$@"
