# Deploy

Files for running the gateway on one Ubuntu 24.04 Linux VM (`amd64` or `arm64`, e.g., Oracle Always Free A1 or GCP `e2-micro`).

| File | On the VM | What |
|---|---|---|
| `docker-compose.yml` | `/srv/gateway/docker-compose.yml` | gateway + Caddy. Only Caddy is public; admin is on `127.0.0.1:3002` |
| `Caddyfile` | `/srv/gateway/Caddyfile` | TLS, exact path allowlist, app-key check, body limits, streaming, deploy retries |
| `.env.example` | `/srv/gateway/.env` (0600) | Secrets and hostnames |
| `gateway.config.example.json` | `/srv/gateway/gateway.config.json` (0600) | Lanes and per-app policies |
| `bootstrap.sh` | (run once as root) | Installs Docker, Tailscale, `ufw`, `sqlite3`, `rclone`, swap, `deploy` user, `/srv/gateway` |
| `deploy.sh` | `/srv/gateway/bin/deploy.sh` | DB snapshot, pull/up, hard health + exposure checks, soft canary, schema-aware rollback |
| `deploy-cmd` | `/srv/gateway/bin/deploy-cmd` | Forced-command SSH entrypoint for CI (`(deploy\|rollback) gateway-vX.Y.Z` only) |
| `backup-b2.sh` | `/srv/gateway/bin/backup-b2.sh` | Copies encrypted SQLite backup to B2 via `rclone` and pings healthchecks.io |
| `gateway-backup.{service,timer}` | `/etc/systemd/system/` | 6-hourly systemd timer for `backup-b2.sh` |

Data lives in `/srv/gateway/data` (bind mount → `/app/server/data`, DB file `freeapi.db`).

The gateway process runs as the image's `node` user (uid 1000), so `gateway.config.json` must be readable by it: `chown 1000:1000 gateway.config.json && chmod 600 gateway.config.json`. The image's entrypoint chowns `data/` on every start, and `bootstrap.sh` pre-creates `/srv/gateway/data` owned `1000:1000`. `.env` is read by Docker and systemd and can stay `deploy:deploy 0600` (or `root:root 0600`).

Apps send their key as `Authorization: Bearer sk-cp-…`. Caddy only lets that form through, although the gate itself would also accept `x-api-key`. Caddy's own 413 (body over the limit) is plain text, not JSON.

## 1. One-time VM bootstrap

```sh
sudo bash deploy/bootstrap.sh
sudo tailscale up --advertise-tags=tag:gateway
sudo ufw --force enable
sudo tailscale serve --bg --https=8443 http://127.0.0.1:3002
```

Cloud firewall (Oracle VCN / GCP): allow ingress TCP `80`, TCP `443`, and UDP `443` only (no public SSH port `22`, no `3001`/`3002`/`8443`).

Recommended Tailscale ACL snippet:

```json
{
  "tagOwners": {
    "tag:gateway": ["autogroup:admin"],
    "tag:ci": ["autogroup:admin"]
  },
  "acls": [
    { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:gateway:8443,22"] },
    { "action": "accept", "src": ["tag:ci"], "dst": ["tag:gateway:22"] }
  ]
}
```

## 2. Configure & start

```sh
cp /srv/gateway/.env.example /srv/gateway/.env && chmod 0600 /srv/gateway/.env
cp /srv/gateway/gateway.config.example.json /srv/gateway/gateway.config.json
chown 1000:1000 /srv/gateway/gateway.config.json && chmod 0600 /srv/gateway/gateway.config.json

cd /srv/gateway
docker compose up -d
docker compose logs -f gateway     # first boot prints the one-time dashboard setup code
```

Then open `https://<vm>.<tailnet>.ts.net:8443` from a device on your tailnet, claim the dashboard with the setup code, add provider keys, create the `gw-*` fallback chains, and create one client-profile key per app (its name must match an entry in `gateway.config.json` → `apps`).

## 3. CI/CD & GitHub repo setup

Disable upstream release workflows in your fork:

```sh
gh workflow disable docker.yml -R SmokeNova/ai-gateway
gh workflow disable cli-release.yml -R SmokeNova/ai-gateway
gh workflow disable desktop-release.yml -R SmokeNova/ai-gateway
```

Configure GitHub repository secrets & variables for `gateway-deploy.yml` and `gateway-upstream-sync.yml`:

- **Secrets:**
  - `TS_OAUTH_CLIENT_ID`, `TS_OAUTH_SECRET` (Tailscale OAuth client scoped to `tag:ci`)
  - `GATEWAY_DEPLOY_SSH_KEY` (private ed25519 key; public key added to `/home/deploy/.ssh/authorized_keys` prefixed with `command="/srv/gateway/bin/deploy-cmd",restrict`)
  - `GATEWAY_SYNC_TOKEN` (fine-grained PAT for `SmokeNova/ai-gateway` with Contents, Pull Requests, and Workflows read/write)
  - `HEALTHCHECKS_SYNC_URL` (optional heartbeat URL for weekly sync)
- **Variables:**
  - `GATEWAY_SSH_HOST` (VM Tailscale MagicDNS name or Tailscale IP)
  - `GATEWAY_SSH_KNOWN_HOSTS` (output of `ssh-keyscan` over tailnet)
  - `GATEWAY_DOMAIN` (public hostname, e.g. `gw.example.com`)
  - `GATEWAY_PUBLIC_IP` (optional VM public IPv4 for external closed-port checks)

Trigger a release deploy by pushing a tag `gateway-v0.1.0` (or via `workflow_dispatch` on `gateway-deploy.yml`).

## 4. Backups, rollback & restore drill

Enable 6-hourly B2 offsite uploads (with bucket versioning + 30-day lifecycle rule enabled on Backblaze B2):

```sh
sudo -u deploy rclone config     # configure remote named in B2_REMOTE
sudo systemctl enable --now gateway-backup.timer
```

Manual deploy or rollback on the VM:

```sh
/srv/gateway/bin/deploy.sh deploy gateway-v0.1.1
/srv/gateway/bin/deploy.sh rollback gateway-v0.1.0           # restores DB only if schema changed
/srv/gateway/bin/deploy.sh rollback gateway-v0.1.0 --restore-db
```

**Restore drill:**

1. `cd /srv/gateway && docker compose stop gateway`
2. Move `data/freeapi.db*` aside (or delete in a test drill).
3. Copy the encrypted backup file back into `data/backups/freeapi.db.enc` (`rclone copy ...`).
4. `docker compose up -d gateway` — upstream restores the DB from `FREEAPI_DB_BACKUP_PATH` automatically on boot when `freeapi.db` is missing. Verify stored keys decrypt and inference requests succeed.

## 5. Trying it locally (needs Docker Desktop)

```sh
docker build -t ghcr.io/smokenova/ai-gateway:local ..
cp .env.example .env                       # fill in keys; GATEWAY_DOMAIN=localhost
cp gateway.config.example.json gateway.config.json
GATEWAY_IMAGE=ghcr.io/smokenova/ai-gateway:local docker compose up
```

With `GATEWAY_DOMAIN=localhost`, Caddy serves `https://localhost` with its own local CA.

