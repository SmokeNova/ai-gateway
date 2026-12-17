#!/usr/bin/env bash
# Bootstrap an Ubuntu 24.04 VM (amd64 or arm64) for the AI gateway.
# Idempotent; safe to run via cloud-init or interactively as root/sudo.
#
# Usage:
#   sudo bash deploy/bootstrap.sh [--enable-ufw]
set -euo pipefail

ENABLE_UFW=0
for arg in "$@"; do
  case "$arg" in
    --enable-ufw) ENABLE_UFW=1 ;;
    -h|--help)
      echo "Usage: sudo bash $0 [--enable-ufw]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "bootstrap.sh must be run as root (e.g. sudo bash $0)" >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

echo "[bootstrap] Updating apt cache and installing base packages..."
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  jq \
  lsb-release \
  rclone \
  sqlite3 \
  ufw \
  unattended-upgrades

# 2 GB swapfile (idempotent; helpful on 1 GB / 2 GB small VMs)
if ! swapon --show | grep -q '/swapfile'; then
  if [[ ! -f /swapfile ]]; then
    echo "[bootstrap] Creating 2G swapfile..."
    fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
    chmod 0600 /swapfile
    mkswap /swapfile
  fi
  swapon /swapfile
fi
if ! grep -q '^/swapfile ' /etc/fstab; then
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Enable unattended security upgrades
dpkg-reconfigure -f noninteractive unattended-upgrades >/dev/null 2>&1 || true

# Docker Engine + Compose plugin from official repo (supports amd64 and arm64)
if ! command -v docker >/dev/null 2>&1; then
  echo "[bootstrap] Installing Docker Engine and Compose plugin..."
  install -m 0755 -d /etc/apt/keyrings
  if [[ ! -f /etc/apt/keyrings/docker.asc ]]; then
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
  fi
  ARCH="$(dpkg --print-architecture)"
  CODENAME="$(. /etc/os-release && echo "${VERSION_CODENAME}")"
  echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y --no-install-recommends \
    docker-ce \
    docker-ce-cli \
    containerd.io \
    docker-buildx-plugin \
    docker-compose-plugin
fi
systemctl enable --now docker >/dev/null 2>&1 || true

# Tailscale
if ! command -v tailscale >/dev/null 2>&1; then
  echo "[bootstrap] Installing Tailscale..."
  curl -fsSL https://tailscale.com/install.sh | sh
fi
systemctl enable --now tailscaled >/dev/null 2>&1 || true

# deploy user (in docker group, SSH keys only)
if ! id -u deploy >/dev/null 2>&1; then
  echo "[bootstrap] Creating deploy user..."
  useradd --create-home --shell /bin/bash --groups docker deploy
else
  usermod -aG docker deploy
fi

install -d -m 0700 -o deploy -g deploy /home/deploy/.ssh
if [[ ! -f /home/deploy/.ssh/authorized_keys ]]; then
  for candidate in /root/.ssh/authorized_keys /home/ubuntu/.ssh/authorized_keys; do
    if [[ -s "$candidate" ]]; then
      cp "$candidate" /home/deploy/.ssh/authorized_keys
      break
    fi
  done
  touch /home/deploy/.ssh/authorized_keys
fi
chown deploy:deploy /home/deploy/.ssh/authorized_keys
chmod 0600 /home/deploy/.ssh/authorized_keys

# Harden SSH (key auth only, no root login)
install -d -m 0755 /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/99-gateway-hardening.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
if command -v sshd >/dev/null 2>&1 && sshd -t 2>/dev/null; then
  systemctl reload ssh >/dev/null 2>&1 || systemctl reload sshd >/dev/null 2>&1 || true
fi

# /srv/gateway layout
# Note: container runs as node (uid/gid 1000) and owns data/ + data/backups/.
install -d -m 0755 -o deploy -g deploy /srv/gateway
install -d -m 0755 -o deploy -g deploy /srv/gateway/bin
install -d -m 0750 -o deploy -g deploy /srv/gateway/snapshots
install -d -m 0700 -o 1000 -g 1000 /srv/gateway/data
install -d -m 0700 -o 1000 -g 1000 /srv/gateway/data/backups

# If invoked from a repo checkout, stage deploy files & systemd units
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/docker-compose.yml" ]]; then
  echo "[bootstrap] Staging deploy files into /srv/gateway..."
  install -m 0644 -o deploy -g deploy "${SCRIPT_DIR}/docker-compose.yml" /srv/gateway/docker-compose.yml
  install -m 0644 -o deploy -g deploy "${SCRIPT_DIR}/Caddyfile" /srv/gateway/Caddyfile
  install -m 0644 -o deploy -g deploy "${SCRIPT_DIR}/.env.example" /srv/gateway/.env.example
  install -m 0644 -o deploy -g deploy "${SCRIPT_DIR}/gateway.config.example.json" /srv/gateway/gateway.config.example.json
  install -m 0755 -o deploy -g deploy "${SCRIPT_DIR}/deploy.sh" /srv/gateway/bin/deploy.sh
  install -m 0755 -o deploy -g deploy "${SCRIPT_DIR}/deploy-cmd" /srv/gateway/bin/deploy-cmd
  install -m 0755 -o deploy -g deploy "${SCRIPT_DIR}/backup-b2.sh" /srv/gateway/bin/backup-b2.sh

  if [[ -d /etc/systemd/system ]]; then
    install -m 0644 "${SCRIPT_DIR}/gateway-backup.service" /etc/systemd/system/gateway-backup.service
    install -m 0644 "${SCRIPT_DIR}/gateway-backup.timer" /etc/systemd/system/gateway-backup.timer
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
fi

# UFW firewall rules: HTTP/HTTPS public; SSH only on tailscale0
echo "[bootstrap] Configuring UFW rules..."
ufw --force default deny incoming >/dev/null
ufw --force default allow outgoing >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw allow 443/udp >/dev/null
ufw allow in on tailscale0 to any port 22 proto tcp >/dev/null

if [[ "${ENABLE_UFW}" -eq 1 ]] || ip link show tailscale0 >/dev/null 2>&1; then
  ufw --force enable >/dev/null
  echo "[bootstrap] UFW enabled (SSH restricted to tailscale0; 80/443 open)."
else
  echo "[bootstrap] UFW rules staged, NOT enabled yet (tailscale0 is down; run again with --enable-ufw after 'tailscale up' so you don't lock out SSH)."
fi

cat <<'EOF'

[bootstrap] Done. Remaining one-time manual steps on this VM:
  1. Join tailnet & enable UFW:
       sudo tailscale up --advertise-tags=tag:gateway
       sudo ufw --force enable
  2. Expose admin port on tailnet only:
       sudo tailscale serve --bg --https=8443 http://127.0.0.1:3002
  3. Configure secrets & lanes:
       cp /srv/gateway/.env.example /srv/gateway/.env && chmod 0600 /srv/gateway/.env
       cp /srv/gateway/gateway.config.example.json /srv/gateway/gateway.config.json
       chown 1000:1000 /srv/gateway/gateway.config.json && chmod 0600 /srv/gateway/gateway.config.json
  4. Configure rclone remote for B2 and enable backup timer:
       sudo -u deploy rclone config
       sudo systemctl enable --now gateway-backup.timer
  5. Add the CI deploy SSH public key to /home/deploy/.ssh/authorized_keys with forced command:
       command="/srv/gateway/bin/deploy-cmd",restrict ssh-ed25519 AAAA...
EOF
