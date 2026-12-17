// Prunes completed gateway request log entries older than retentionDays.
import type { Db } from '../db/types.js';

const MS_PER_DAY = 86_400_000;

/**
 * Deletes completed `gateway_request_log` rows older than `retentionDays`.
 * In-flight rows (`finished_at IS NULL`) are never deleted.
 */
export function pruneGatewayRequestLog(
  db: Db,
  retentionDays: number,
  nowMs = Date.now(),
): number {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return 0;
  }
  const cutoffMs = nowMs - retentionDays * MS_PER_DAY;
  const result = db.prepare(
    'DELETE FROM gateway_request_log WHERE finished_at_ms IS NOT NULL AND admitted_at_ms < ?',
  ).run(cutoffMs);
  return result.changes ?? 0;
}
