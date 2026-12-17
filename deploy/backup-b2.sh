#!/usr/bin/env bash
# Copy the encrypted SQLite backup to a versioned Backblaze B2 remote via rclone,
# then ping healthchecks.io as a dead-man's switch.
set -euo pipefail

BACKUP_FILE="${BACKUP_FILE:-/srv/gateway/data/backups/freeapi.db.enc}"
B2_REMOTE="${B2_REMOTE:-}"
HEALTHCHECKS_BACKUP_URL="${HEALTHCHECKS_BACKUP_URL:-}"

ping_fail() {
  if [[ -n "$HEALTHCHECKS_BACKUP_URL" ]]; then
    curl -fsS -m 10 --retry 2 "${HEALTHCHECKS_BACKUP_URL%/}/fail" >/dev/null 2>&1 || true
  fi
}
trap ping_fail ERR

if [[ -z "$B2_REMOTE" ]]; then
  echo "[backup] B2_REMOTE must be set (e.g. b2:my-gateway-backups/freeapi)" >&2
  exit 1
fi

if [[ ! -s "$BACKUP_FILE" ]]; then
  echo "[backup] Backup file missing or empty: ${BACKUP_FILE}" >&2
  exit 1
fi

echo "[backup] Uploading ${BACKUP_FILE} to ${B2_REMOTE}..."
rclone copy "$BACKUP_FILE" "$B2_REMOTE"

if [[ -n "$HEALTHCHECKS_BACKUP_URL" ]]; then
  curl -fsS -m 10 --retry 3 "$HEALTHCHECKS_BACKUP_URL" >/dev/null
fi
echo "[backup] Complete."
