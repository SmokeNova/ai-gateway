// Tests for gateway_request_log retention pruning.
import { describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { runGatewayMigrations } from '../../gateway/migrations/index.js';
import { pruneGatewayRequestLog } from '../../gateway/retention.js';

const DAY_MS = 86_400_000;

function insertLogRow(id: string, admittedAtMs: number, finishedAtMs: number | null) {
  getDb().prepare(
    `INSERT INTO gateway_request_log
      (id, profile_id, lane, endpoint, admitted, admitted_at_ms, finished_at_ms, outcome)
     VALUES (?, 1, 'lane:fast', 'chat', 1, ?, ?, ?)`,
  ).run(id, admittedAtMs, finishedAtMs, finishedAtMs === null ? null : 'ok');
}

describe('pruneGatewayRequestLog', () => {
  it('deletes expired completed rows while preserving recent rows and in-flight rows', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    runGatewayMigrations(db);

    const nowMs = 1_750_000_000_000;
    insertLogRow('old-done', nowMs - 91 * DAY_MS, nowMs - 91 * DAY_MS + 500);
    insertLogRow('old-inflight', nowMs - 95 * DAY_MS, null);
    insertLogRow('boundary-keep', nowMs - 89 * DAY_MS, nowMs - 89 * DAY_MS + 500);
    insertLogRow('recent-done', nowMs - 5 * DAY_MS, nowMs - 5 * DAY_MS + 200);

    const deleted = pruneGatewayRequestLog(db, 90, nowMs);
    expect(deleted).toBe(1);

    const remainingIds = (
      db.prepare('SELECT id FROM gateway_request_log ORDER BY id ASC').all() as Array<{ id: string }>
    ).map(r => r.id);
    expect(remainingIds).toEqual(['boundary-keep', 'old-inflight', 'recent-done']);
  });

  it('does nothing when retentionDays is 0 or negative', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    runGatewayMigrations(db);

    const nowMs = 1_750_000_000_000;
    insertLogRow('very-old', nowMs - 500 * DAY_MS, nowMs - 500 * DAY_MS + 100);

    expect(pruneGatewayRequestLog(db, 0, nowMs)).toBe(0);
    expect(pruneGatewayRequestLog(db, -7, nowMs)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS cnt FROM gateway_request_log').get()).toEqual({ cnt: 1 });
  });
});
