// Gateway health alerting and retention scheduler.
// Polls SQLite and backup metadata every 5 min (default) and posts to Discord
// at most once per cooldown window (default 1 h) per alert key.
import fs from 'node:fs';
import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import type { GatewayRuntime } from './app.js';
import { pruneGatewayRequestLog } from './retention.js';

export interface GatewayAlert {
  key: string;
  title: string;
  message: string;
}

export interface AlertEvalOptions {
  nowMs?: number;
  backupPath?: string | null;
  backupMaxAgeMs?: number;
  laneWindowMs?: number;
  laneMinSamples?: number;
  laneErrorRatioThreshold?: number;
}

export interface AlertDispatchResult {
  sent: string[];
  suppressed: string[];
  failed: string[];
}

export interface AlertDispatcherOptions {
  discordWebhookUrl?: string | null;
  cooldownMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_BACKUP_MAX_AGE_MS = 43_200_000; // 12 h
const DEFAULT_LANE_WINDOW_MS = 15 * 60_000; // 15 min
const DEFAULT_LANE_MIN_SAMPLES = 5;
const DEFAULT_LANE_ERROR_RATIO = 0.2;
const DEFAULT_ALERT_INTERVAL_MS = 300_000; // 5 min
const DEFAULT_COOLDOWN_MS = 3_600_000; // 1 h
const DAILY_RETENTION_INTERVAL_MS = 86_400_000; // 24 h
const INITIAL_RETENTION_DELAY_MS = 60_000;

/**
 * Evaluates all gateway health conditions without side effects.
 * Never reads or returns encrypted/plaintext API key secrets.
 */
export function evaluateGatewayAlerts(db: Db, opts: AlertEvalOptions = {}): GatewayAlert[] {
  const nowMs = opts.nowMs ?? Date.now();
  const backupMaxAgeMs = opts.backupMaxAgeMs ?? DEFAULT_BACKUP_MAX_AGE_MS;
  const laneWindowMs = opts.laneWindowMs ?? DEFAULT_LANE_WINDOW_MS;
  const laneMinSamples = opts.laneMinSamples ?? DEFAULT_LANE_MIN_SAMPLES;
  const laneErrorRatio = opts.laneErrorRatioThreshold ?? DEFAULT_LANE_ERROR_RATIO;
  const alerts: GatewayAlert[] = [];

  // 1. Unhealthy or invalid enabled provider keys.
  const badKeys = db.prepare(
    `SELECT id, platform, label, status
     FROM api_keys
     WHERE enabled = 1 AND status IN ('invalid', 'error')
     ORDER BY platform ASC, id ASC`,
  ).all() as Array<{ id: number; platform: string; label: string; status: string }>;

  if (badKeys.length > 0) {
    const shown = badKeys.slice(0, 10).map((k) => {
      const tag = k.label ? `${k.platform} (${k.label})` : `${k.platform} #${k.id}`;
      return `${tag}: ${k.status}`;
    });
    const suffix = badKeys.length > 10 ? ` (+${badKeys.length - 10} more)` : '';
    alerts.push({
      key: 'unhealthy_keys',
      title: 'Unhealthy provider API keys',
      message: `${badKeys.length} enabled key(s) unhealthy: ${shown.join(', ')}${suffix}.`,
    });
  }

  // 2. Local encrypted DB backup missing or older than 12 h.
  if (opts.backupPath) {
    try {
      const stat = fs.statSync(opts.backupPath);
      const ageMs = Math.max(0, nowMs - stat.mtimeMs);
      if (ageMs > backupMaxAgeMs) {
        const ageHours = (ageMs / 3_600_000).toFixed(1);
        const maxHours = (backupMaxAgeMs / 3_600_000).toFixed(1);
        alerts.push({
          key: 'backup_stale',
          title: 'Local encrypted DB backup is stale',
          message: `Newest backup at ${opts.backupPath} is ${ageHours}h old (threshold ${maxHours}h).`,
        });
      }
    } catch {
      alerts.push({
        key: 'backup_stale',
        title: 'Local encrypted DB backup is missing',
        message: `Expected encrypted DB backup not found at ${opts.backupPath}.`,
      });
    }
  }

  // 3. Lane exhausted (>20% upstream_error over the last 15 min).
  const laneRows = db.prepare(
    `SELECT
       lane,
       COUNT(*) AS total,
       SUM(CASE WHEN outcome = 'upstream_error' THEN 1 ELSE 0 END) AS upstream_errors
     FROM gateway_request_log
     WHERE admitted = 1
       AND lane IS NOT NULL
       AND finished_at_ms IS NOT NULL
       AND admitted_at_ms >= ?
     GROUP BY lane
     ORDER BY lane ASC`,
  ).all(nowMs - laneWindowMs) as Array<{ lane: string; total: number; upstream_errors: number }>;

  for (const row of laneRows) {
    if (row.total < laneMinSamples) continue;
    const ratio = row.upstream_errors / row.total;
    if (ratio > laneErrorRatio) {
      const pct = Math.round(ratio * 100);
      alerts.push({
        key: `lane_exhausted:${row.lane}`,
        title: `Lane exhausted: ${row.lane}`,
        message: `${row.lane} had ${row.upstream_errors}/${row.total} (${pct}%) upstream_error outcomes in the last ${Math.round(laneWindowMs / 60_000)} min.`,
      });
    }
  }

  // 4. Readiness check (/readyz 503 equivalent: zero enabled keys or zero ready upstreams).
  const readiness = db.prepare(
    `SELECT
       COUNT(*) AS enabled_keys,
       COUNT(DISTINCT CASE WHEN status IN ('healthy', 'unknown') THEN platform END) AS ready_upstreams
     FROM api_keys
     WHERE enabled = 1`,
  ).get() as { enabled_keys?: number; ready_upstreams?: number } | undefined;

  const enabledKeys = readiness?.enabled_keys ?? 0;
  const readyUpstreams = readiness?.ready_upstreams ?? 0;
  if (enabledKeys === 0 || readyUpstreams === 0) {
    alerts.push({
      key: 'readyz_503',
      title: 'Gateway readiness degraded (/readyz 503)',
      message: `No ready upstreams (${enabledKeys} enabled key(s), ${readyUpstreams} healthy/unknown platform(s)).`,
    });
  }

  return alerts;
}

export class AlertDispatcher {
  private readonly webhookUrl: string | null;
  private readonly cooldownMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly lastSentByKey = new Map<string, number>();

  constructor(opts: AlertDispatcherOptions = {}) {
    this.webhookUrl = opts.discordWebhookUrl?.trim() || null;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async dispatch(alerts: GatewayAlert[], nowMs = Date.now()): Promise<AlertDispatchResult> {
    const sent: string[] = [];
    const suppressed: string[] = [];
    const failed: string[] = [];

    for (const alert of alerts) {
      const prev = this.lastSentByKey.get(alert.key);
      if (prev !== undefined && nowMs - prev < this.cooldownMs) {
        suppressed.push(alert.key);
        continue;
      }

      if (!this.webhookUrl) {
        console.warn(`[gateway-alert:${alert.key}] ${alert.title}: ${alert.message}`);
        this.lastSentByKey.set(alert.key, nowMs);
        sent.push(alert.key);
        continue;
      }

      const content = `**[ai-gateway] ${alert.title}**\n${alert.message}`.slice(0, 1900);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      timer.unref?.();

      try {
        const res = await this.fetchFn(this.webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content }),
          signal: ctrl.signal,
        });
        if (!res.ok) {
          console.warn(`[gateway-alert] Discord webhook returned HTTP ${res.status} for ${alert.key}`);
          failed.push(alert.key);
          continue;
        }
        this.lastSentByKey.set(alert.key, nowMs);
        sent.push(alert.key);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[gateway-alert] Discord webhook failed for ${alert.key}: ${msg}`);
        failed.push(alert.key);
      } finally {
        clearTimeout(timer);
      }
    }

    return { sent, suppressed, failed };
  }
}

export async function runAlertCheckOnce(
  db: Db,
  dispatcher: AlertDispatcher,
  evalOpts: AlertEvalOptions = {},
): Promise<AlertDispatchResult> {
  const nowMs = evalOpts.nowMs ?? Date.now();
  const alerts = evaluateGatewayAlerts(db, { ...evalOpts, nowMs });
  return dispatcher.dispatch(alerts, nowMs);
}

/**
 * Starts gateway periodic jobs (Discord alerts and request-log retention) and
 * returns a cleanup callback for graceful shutdown.
 */
export function startGatewaySchedulers(
  db: Db,
  scheduler: Scheduler,
  runtime: GatewayRuntime,
): () => void {
  const dispatcher = new AlertDispatcher({
    discordWebhookUrl: runtime.discordWebhookUrl ?? null,
    cooldownMs: runtime.alertCooldownMs ?? DEFAULT_COOLDOWN_MS,
  });

  const alertEveryMs = runtime.alertIntervalMs ?? DEFAULT_ALERT_INTERVAL_MS;
  const retentionDays = runtime.logRetentionDays ?? 90;

  const stopAlerts = scheduler.every(alertEveryMs, () => {
    void runAlertCheckOnce(db, dispatcher, {
      backupPath: runtime.backupPath ?? null,
      backupMaxAgeMs: runtime.backupMaxAgeMs ?? DEFAULT_BACKUP_MAX_AGE_MS,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[gateway-alert] alert poll error: ${msg}`);
    });
  });

  const runRetention = () => {
    try {
      const deleted = pruneGatewayRequestLog(db, retentionDays);
      if (deleted > 0) {
        console.log(`[gateway] pruned ${deleted} expired row(s) from gateway_request_log (>${retentionDays}d)`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[gateway] request log retention prune failed: ${msg}`);
    }
  };

  const stopInitialRetention = scheduler.after(INITIAL_RETENTION_DELAY_MS, runRetention);
  const stopDailyRetention = scheduler.every(DAILY_RETENTION_INTERVAL_MS, runRetention);

  return () => {
    stopAlerts();
    stopInitialRetention();
    stopDailyRetention();
  };
}
