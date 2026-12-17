# Gateway Operations Runbook

Routine procedures and incident response for running `ai-gateway` in server mode.
Admin dashboard & `/api/gateway/*` are accessible only over Tailscale (`https://<tailnet-host>:8443` or `127.0.0.1:3002`).

---

## 1. Add a New Client App

1. Open the dashboard over Tailscale -> **Keys / Profiles** -> create a new client profile with the exact unique app name (e.g. `my-app`), and copy the generated `sk-cp-...` key into that app's server secret manager.
2. Add the app entry to `/srv/gateway/gateway.config.json`:
   ```json
   "apps": {
     "my-app": {
       "lanes": ["lane:fast", "lane:smart"],
       "max_rpm": 30,
       "max_rpd": 1000,
       "max_concurrent": 4
     }
   }
   ```
3. Apply the policy without waiting for restart (or restart the container):
   ```bash
   curl -sS -X PUT \
     -H "Authorization: Bearer ${ADMIN_TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{"lanes":["lane:fast","lane:smart"],"max_rpm":30,"max_rpd":1000,"max_concurrent":4}' \
     "http://127.0.0.1:3002/api/gateway/apps/${PROFILE_ID}/policy"
   ```
   (When editing `gateway.config.json`, restart `docker compose up -d` so `loadGatewayConfig()` reloads it cleanly too.)
4. Verify `/v1/models` with the new `sk-cp-...` key returns only its configured `lanes`.

---

## 2. Rotate a Client App Key

1. Open the dashboard -> **Client Profiles** -> find the app profile -> **Rotate Key**.
   (Rotates the token inside the same `client_profiles.id` row so existing `gateway_app_policies` and `gateway_request_log` history remain linked.)
2. Update `GATEWAY_API_KEY` in the consuming app's deployment environment and redeploy/restart the app.
3. Confirm old key calls now return `401 invalid_api_key`.

---

## 3. Rotate a Provider API Key

1. Open the dashboard -> **API Keys** -> add the replacement provider key and test health.
2. Disable or delete the compromised/expired provider key once the new key reads `healthy`.
3. Wait one health-check cycle (or trigger an on-demand key probe from the dashboard) and confirm `unhealthy_keys` alerts clear.

---

## 4. Restore from Offsite B2 Backup (or Run Restore Drill)

Precondition: you must have `ENCRYPTION_KEY` and `FREEAPI_DB_BACKUP_KEY` backed up in your password manager.

1. SSH to the VM over Tailscale as `deploy`.
2. Stop the gateway service so SQLite is closed cleanly:
   ```bash
   cd /srv/gateway
   docker compose stop gateway
   ```
3. Preserve current corrupted/existing DB files before replacing:
   ```bash
   mkdir -p /srv/gateway/snapshots
   mv /srv/gateway/data/freeapi.db* /srv/gateway/snapshots/ || true
   ```
4. Pull the target encrypted backup version from B2 (`rclone`):
   ```bash
   mkdir -p /srv/gateway/data/backups
   rclone copyto "${B2_REMOTE}/freeapi.db.enc" /srv/gateway/data/backups/freeapi.db.enc
   ```
5. Start the container; upstream sees no `freeapi.db` and automatically restores from `/app/server/data/backups/freeapi.db.enc` using `FREEAPI_DB_BACKUP_KEY`:
   ```bash
   docker compose up -d gateway
   docker compose logs -f --tail=100 gateway
   ```
6. Verify `/livez`, dashboard login, provider keys decrypt (`unhealthy_keys` does not alert), and test one `/v1/models` + `/v1/chat/completions` call with a canary key.

---

## 5. Roll Back a Bad Deploy

Automatic rollback fires during CI deploy (`deploy/deploy.sh`) if any hard check (`/livez` within 90 s, public exposure block, keyless `/v1/models` -> `401`) fails.

To roll back manually via SSH or restricted CI deploy key:

```bash
/srv/gateway/bin/deploy-cmd rollback gateway-v0.1.0
```

Or on the VM:
```bash
/srv/gateway/bin/deploy.sh rollback gateway-v0.1.0
```

- **Schema-aware restore:** `deploy.sh` records both `migrations` and `gateway_migrations` counts per snapshot (`snapshots/pre-<tag>.db`). On rollback, it stops the container, restores the SQLite snapshot **only if either schema version changed** (removing stale `-wal`/`-shm` files first), otherwise keeps newer live data intact and simply switches the image tag back.

---

## 6. Apply an Urgent Upstream Security Fix

1. Review the upstream fix commit or release tag in `tashfeenahmed/freellmapi` (`git fetch upstream --tags`).
2. Create a short-lived hotfix branch from `main`, cherry-pick the fix commit (or merge the patch release tag):
   ```bash
   git checkout -b fix/upstream-security main
   git cherry-pick <upstream-sha>
   ```
3. Run the verification suite locally (`npm run lint && npm run build && npm test -w server -- src/__tests__/gateway && npm run test:migrations`).
4. Review and merge into `main`, then create an annotated gateway tag (`git tag -a gateway-vX.Y.Z -m "..."` -> `git push origin gateway-vX.Y.Z`).
   Never push upstream `v*` tags to `origin` (`push.followTags false` prevents this).
5. `gateway-deploy.yml` builds the image for the VM architecture and deploys automatically.

---

## 7. Responding to Gateway Discord Alerts

`server/src/gateway/alerts.ts` polls SQLite and local backup age every 5 minutes and notifies `DISCORD_WEBHOOK_URL` at most once per hour per alert key:

| Alert key | Condition | Action |
|---|---|---|
| `unhealthy_keys` | Enabled provider key in `api_keys` has `status IN ('invalid', 'error')` | Open dashboard -> API Keys, check health error details, rotate or disable dead keys (§3) |
| `backup_stale` | Local `/app/server/data/backups/freeapi.db.enc` missing or older than 12 h | Inspect container logs for backup pump errors and check `FREEAPI_DB_BACKUP_KEY` / disk space |
| `lane_exhausted:<lane>` | >20% of completed admitted requests (`>= 5` samples) in last 15 min ended `upstream_error` | Inspect `/api/gateway/analytics/apps` and upstream provider statuses; add/reorder healthy models in that lane's `gw-*` chain |
| `readyz_503` | Zero enabled keys or zero `healthy`/`unknown` platforms available | Emergency: all upstreams are down or disabled; inspect key statuses, rate-limit cooldowns, and egress networking immediately |
| Nightly smoke failure | `gateway-nightly-smoke.yml` failed `/livez`, `/v1/models`, chat, embed, or STT check | Open failed GitHub Actions run logs, reproduce against `LANE`, and update broken free-tier models or rotated keys |
