// Tests for gateway alert evaluation, 1-hour per-key Discord webhook cooldown,
// secret safety, and nightly workflow configuration sanity.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import {
  AlertDispatcher,
  evaluateGatewayAlerts,
  runAlertCheckOnce,
} from '../../gateway/alerts.js';
import { readGatewayEnv } from '../../gateway/env.js';
import { runGatewayMigrations } from '../../gateway/migrations/index.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupDb() {
  process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  runGatewayMigrations(db);
  return db;
}

function insertKey(platform: string, label: string, status: string, enabled = 1, encryptedSecret = 'SUPER_SECRET_KEY_VALUE') {
  getDb().prepare(
    `INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
     VALUES (?, ?, ?, 'iv', 'tag', ?, ?)`,
  ).run(platform, label, encryptedSecret, status, enabled);
}

function insertLog(id: string, lane: string, admittedAtMs: number, outcome: string) {
  getDb().prepare(
    `INSERT INTO gateway_request_log
      (id, profile_id, lane, endpoint, admitted, admitted_at_ms, finished_at_ms, outcome)
     VALUES (?, 1, ?, 'chat', 1, ?, ?, ?)`,
  ).run(id, lane, admittedAtMs, admittedAtMs + 100, outcome);
}

describe('evaluateGatewayAlerts', () => {
  it('detects unhealthy enabled keys without leaking key material, plus readyz_503 when all upstreams fail', () => {
    const db = setupDb();
    insertKey('groq', 'primary-key', 'invalid', 1, 'sk_live_MUST_NOT_LEAK');
    insertKey('google', 'disabled-key', 'error', 0, 'AIza_MUST_NOT_LEAK');

    const alerts = evaluateGatewayAlerts(db, { nowMs: 1_750_000_000_000 });
    const keys = alerts.map(a => a.key);
    expect(keys).toContain('unhealthy_keys');
    expect(keys).toContain('readyz_503');

    const serialized = JSON.stringify(alerts);
    expect(serialized).toContain('groq (primary-key): invalid');
    expect(serialized).not.toContain('disabled-key');
    expect(serialized).not.toContain('sk_live_MUST_NOT_LEAK');
    expect(serialized).not.toContain('AIza_MUST_NOT_LEAK');
  });

  it('detects missing or stale local DB backup (>12h) and stays quiet when fresh', () => {
    const db = setupDb();
    insertKey('groq', 'ok', 'healthy', 1);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-backup-alert-'));
    tempDirs.push(dir);
    const backupFile = path.join(dir, 'freeapi.db.enc');

    // 1. Missing file
    const missingAlerts = evaluateGatewayAlerts(db, { backupPath: backupFile, nowMs: 1_750_000_000_000 });
    expect(missingAlerts.map(a => a.key)).toEqual(['backup_stale']);

    // 2. Fresh file (1 h old)
    fs.writeFileSync(backupFile, 'enc');
    const nowSec = 1_750_000_000;
    fs.utimesSync(backupFile, nowSec - 3600, nowSec - 3600);
    expect(evaluateGatewayAlerts(db, { backupPath: backupFile, nowMs: nowSec * 1000 })).toEqual([]);

    // 3. Stale file (13 h old)
    fs.utimesSync(backupFile, nowSec - 13 * 3600, nowSec - 13 * 3600);
    const staleAlerts = evaluateGatewayAlerts(db, { backupPath: backupFile, nowMs: nowSec * 1000 });
    expect(staleAlerts.map(a => a.key)).toEqual(['backup_stale']);
  });

  it('detects lane exhaustion (>20% upstream_error in 15m) with minimum sample floor', () => {
    const db = setupDb();
    insertKey('groq', 'ok', 'healthy', 1);
    const nowMs = 1_750_000_000_000;

    // Below minSamples (only 2 requests, even though 100% upstream_error) -> no alert
    insertLog('r1', 'lane:small', nowMs - 10_000, 'upstream_error');
    insertLog('r2', 'lane:small', nowMs - 9_000, 'upstream_error');

    // Exact 20% (1/5 upstream_error) -> strictly >20% does not fire
    for (let i = 0; i < 4; i++) insertLog(`ok-${i}`, 'lane:healthy', nowMs - 5_000, 'ok');
    insertLog('err-0', 'lane:healthy', nowMs - 5_000, 'upstream_error');

    // Old failures outside 15m window ignored; 2/5 inside window (40%) -> fires
    for (let i = 0; i < 5; i++) insertLog(`old-${i}`, 'lane:fast', nowMs - 20 * 60_000, 'upstream_error');
    for (let i = 0; i < 3; i++) insertLog(`fast-ok-${i}`, 'lane:fast', nowMs - 60_000, 'ok');
    insertLog('fast-err-1', 'lane:fast', nowMs - 50_000, 'upstream_error');
    insertLog('fast-err-2', 'lane:fast', nowMs - 40_000, 'upstream_error');

    const alerts = evaluateGatewayAlerts(db, { nowMs });
    expect(alerts.map(a => a.key)).toEqual(['lane_exhausted:lane:fast']);
    expect(alerts[0].message).toContain('2/5 (40%)');
  });
});

describe('AlertDispatcher cooldown and Discord delivery', () => {
  it('enforces per-key 1h cooldown and retries immediately after HTTP failures', async () => {
    const db = setupDb();
    insertKey('groq', 'broken', 'invalid', 1);
    const nowMs = 1_750_000_000_000;

    const posted: string[] = [];
    let nextStatus = 500;
    const mockFetch: typeof fetch = (async (_url, init) => {
      if (nextStatus === 200) {
        posted.push(String(init?.body ?? ''));
      }
      return new Response('ok', { status: nextStatus });
    }) as typeof fetch;

    const dispatcher = new AlertDispatcher({
      discordWebhookUrl: 'https://discord.com/api/webhooks/test/token',
      cooldownMs: 3_600_000,
      fetchFn: mockFetch,
    });

    // Failed webhook delivery must NOT consume cooldown.
    const failedRes = await runAlertCheckOnce(db, dispatcher, { nowMs });
    expect(failedRes.failed).toEqual(['unhealthy_keys', 'readyz_503']);
    expect(posted).toHaveLength(0);

    // Next attempt succeeds immediately once webhook recovers.
    nextStatus = 200;
    const sentRes = await runAlertCheckOnce(db, dispatcher, { nowMs: nowMs + 1000 });
    expect(sentRes.sent).toEqual(['unhealthy_keys', 'readyz_503']);
    expect(posted).toHaveLength(2);

    // Inside 1h cooldown -> suppressed.
    const suppressedRes = await runAlertCheckOnce(db, dispatcher, { nowMs: nowMs + 1800_000 });
    expect(suppressedRes.suppressed).toEqual(['unhealthy_keys', 'readyz_503']);
    expect(posted).toHaveLength(2);

    // After 1h cooldown -> fires again.
    const afterCooldownRes = await runAlertCheckOnce(db, dispatcher, { nowMs: nowMs + 3_601_500 });
    expect(afterCooldownRes.sent).toEqual(['unhealthy_keys', 'readyz_503']);
    expect(posted).toHaveLength(4);
  });

  it('reads M5 env defaults and overrides cleanly', () => {
    const defaults = readGatewayEnv({});
    expect(defaults.discordWebhookUrl).toBeNull();
    expect(defaults.alertIntervalMs).toBe(300_000);
    expect(defaults.alertCooldownMs).toBe(3_600_000);
    expect(defaults.backupMaxAgeMs).toBe(43_200_000);
    expect(defaults.logRetentionDays).toBe(90);

    const disabled = readGatewayEnv({ GATEWAY_LOG_RETENTION_DAYS: '0' });
    expect(disabled.logRetentionDays).toBe(0);
  });

  it('ships pinned nightly smoke workflow with secret guards and failure alerts', () => {
    const wfPath = path.resolve(import.meta.dirname, '../../../../.github/workflows/gateway-nightly-smoke.yml');
    const content = fs.readFileSync(wfPath, 'utf8');
    expect(content).toContain('cron:');
    expect(content).toContain('workflow_dispatch:');
    expect(content).toContain('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
    expect(content).toContain('/livez');
    expect(content).toContain('/v1/chat/completions');
    expect(content).toContain('DISCORD_WEBHOOK_URL');
  });
});
