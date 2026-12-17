// Gateway per-request admission log (`gateway_request_log`).
//
// One row per client request (not per upstream attempt). Admitted requests are
// inserted BEFORE proxying (`finished_at_ms IS NULL`) so in-flight and aborted
// requests count toward limits; rejected requests for a known app are logged
// with `admitted = 0` and do not count toward limits.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/types.js';

export type GatewayOutcome =
  | 'ok'
  | 'client_error'
  | 'upstream_error'
  | 'stream_error'
  | 'client_abort'
  | 'interrupted';

function hasRequestLogTable(db: Db): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_request_log'").get(),
  );
}

/** Mark any previously in-flight admitted rows as interrupted after a crash/restart. */
export function markInterruptedRequests(db: Db, nowMs = Date.now()): number {
  if (!hasRequestLogTable(db)) return 0;
  const info = db.prepare(`
    UPDATE gateway_request_log
    SET finished_at_ms = ?,
        outcome = 'interrupted',
        latency_ms = MAX(0, ? - admitted_at_ms)
    WHERE admitted = 1 AND finished_at_ms IS NULL
  `).run(nowMs, nowMs);
  return info.changes;
}

export function insertAdmittedRequest(
  db: Db,
  params: {
    id: string;
    profileId: number;
    lane: string | null;
    endpoint: string;
    admittedAtMs: number;
  },
): void {
  db.prepare(`
    INSERT INTO gateway_request_log (id, profile_id, lane, endpoint, admitted, admitted_at_ms)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(params.id, params.profileId, params.lane, params.endpoint, params.admittedAtMs);
}

export function logRejectedRequest(
  db: Db,
  params: {
    id?: string;
    profileId: number;
    lane?: string | null;
    endpoint: string;
    statusCode: number;
    errorCode: string;
    nowMs?: number;
  },
): string {
  const id = params.id ?? randomUUID();
  if (!hasRequestLogTable(db)) return id;
  const now = params.nowMs ?? Date.now();
  db.prepare(`
    INSERT INTO gateway_request_log (
      id, profile_id, lane, endpoint, admitted, admitted_at_ms, finished_at_ms,
      status_code, outcome, error_code, latency_ms, prompt_tokens, completion_tokens
    )
    VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'client_error', ?, 0, 0, 0)
  `).run(id, params.profileId, params.lane ?? null, params.endpoint, now, now, params.statusCode, params.errorCode);
  return id;
}

export function completeRequest(
  db: Db,
  requestId: string,
  params: {
    finishedAtMs: number;
    admittedAtMs: number;
    statusCode: number;
    outcome: GatewayOutcome;
    errorCode: string | null;
    promptTokens: number;
    completionTokens: number;
  },
): void {
  if (!hasRequestLogTable(db)) return;
  const latency = Math.max(0, Math.round(params.finishedAtMs - params.admittedAtMs));
  db.prepare(`
    UPDATE gateway_request_log
    SET finished_at_ms = ?,
        status_code = ?,
        outcome = ?,
        error_code = ?,
        latency_ms = ?,
        prompt_tokens = ?,
        completion_tokens = ?
    WHERE id = ? AND finished_at_ms IS NULL
  `).run(
    params.finishedAtMs,
    params.statusCode,
    params.outcome,
    params.errorCode,
    latency,
    Math.max(0, Math.trunc(params.promptTokens)),
    Math.max(0, Math.trunc(params.completionTokens)),
    requestId,
  );
}
