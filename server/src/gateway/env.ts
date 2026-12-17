// Env vars for gateway server mode, limits alerts, and log retention.
// Kept separate from upstream's loadConfig() so upstream changes don't conflict.

export interface GatewayEnv {
  /** GATEWAY_SERVER_MODE: run as a public server-to-server gateway. */
  serverMode: boolean;
  /** GATEWAY_ADMIN_PORT: the only port that gets admin (dashboard) access. */
  adminPort: number | null;
  /** GATEWAY_ADMIN_HOST: bind address for the admin port (default: same as HOST). */
  adminHost: string | null;
  /** GATEWAY_CONFIG_PATH: lanes and per-app policies (gateway.config.json). */
  configPath: string | null;
  /** DISCORD_WEBHOOK_URL: optional Discord webhook for gateway health alerts. */
  discordWebhookUrl: string | null;
  /** GATEWAY_ALERT_INTERVAL_MS: polling cadence for alert checks (default 5 min). */
  alertIntervalMs: number;
  /** GATEWAY_ALERT_COOLDOWN_MS: per-alert cooldown between Discord notifications (default 1 h). */
  alertCooldownMs: number;
  /** GATEWAY_BACKUP_MAX_AGE_MS: max allowed local encrypted backup age (default 12 h). */
  backupMaxAgeMs: number;
  /** FREEAPI_DB_BACKUP_PATH: encrypted backup file path monitored for staleness. */
  backupPath: string | null;
  /** GATEWAY_LOG_RETENTION_DAYS: days to keep completed gateway_request_log rows (0 disables). */
  logRetentionDays: number;
}

const TRUTHY = /^(1|true|yes|on)$/i;

function parseBoundedInt(raw: string | undefined, fallback: number, min: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

export function readGatewayEnv(env: NodeJS.ProcessEnv = process.env): GatewayEnv {
  const rawPort = env.GATEWAY_ADMIN_PORT?.trim();
  const port = rawPort ? Number(rawPort) : NaN;
  return {
    serverMode: TRUTHY.test(env.GATEWAY_SERVER_MODE?.trim() ?? ''),
    adminPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
    adminHost: env.GATEWAY_ADMIN_HOST?.trim() || null,
    configPath: env.GATEWAY_CONFIG_PATH?.trim() || null,
    discordWebhookUrl: env.DISCORD_WEBHOOK_URL?.trim() || null,
    alertIntervalMs: parseBoundedInt(env.GATEWAY_ALERT_INTERVAL_MS, 300_000, 1_000),
    alertCooldownMs: parseBoundedInt(env.GATEWAY_ALERT_COOLDOWN_MS, 3_600_000, 0),
    backupMaxAgeMs: parseBoundedInt(env.GATEWAY_BACKUP_MAX_AGE_MS, 43_200_000, 1_000),
    backupPath: env.FREEAPI_DB_BACKUP_PATH?.trim() || null,
    logRetentionDays: parseBoundedInt(env.GATEWAY_LOG_RETENTION_DAYS, 90, 0),
  };
}
