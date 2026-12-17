// Per-app SQLite-backed rate, concurrency, and daily limits.
//
// All counters read directly from `gateway_request_log` so restarts/deploys
// never reset limits, and admission runs inside a single SQLite transaction
// so concurrent bursts cannot overshoot `max_concurrent`, `max_rpm`, or `max_rpd`.
import { randomUUID } from 'node:crypto';
import type { Db } from '../db/types.js';
import type { AppPolicy } from './config.js';
import { insertAdmittedRequest, logRejectedRequest } from './request-log.js';

export type LimitCheckResult =
  | { ok: true }
  | { ok: false; status: 429; code: 'app_concurrency_limit' | 'app_rate_limited' | 'app_daily_limit'; retryAfterSec: number; message: string };

export type AdmitResult =
  | { ok: true; requestId: string; admittedAtMs: number }
  | { ok: false; status: 429; code: 'app_concurrency_limit' | 'app_rate_limited' | 'app_daily_limit'; retryAfterSec: number; message: string };

export function utcDayStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function nextUtcDayStartMs(nowMs: number): number {
  return utcDayStartMs(nowMs) + 24 * 60 * 60 * 1000;
}

export function checkLimits(
  db: Db,
  profileId: number,
  policy: AppPolicy,
  nowMs = Date.now(),
): LimitCheckResult {
  if (policy.max_concurrent != null) {
    const row = db.prepare(`
      SELECT COUNT(*) AS n
      FROM gateway_request_log
      WHERE profile_id = ? AND admitted = 1 AND finished_at_ms IS NULL
    `).get(profileId) as { n: number };
    if (row.n >= policy.max_concurrent) {
      return {
        ok: false,
        status: 429,
        code: 'app_concurrency_limit',
        retryAfterSec: 1,
        message: `Concurrency limit exceeded (max_concurrent=${policy.max_concurrent})`,
      };
    }
  }

  if (policy.max_rpm != null) {
    const windowStart = nowMs - 60_000;
    const row = db.prepare(`
      SELECT COUNT(*) AS n, MIN(admitted_at_ms) AS oldest
      FROM gateway_request_log
      WHERE profile_id = ? AND admitted = 1 AND admitted_at_ms > ?
    `).get(profileId, windowStart) as { n: number; oldest: number | null };
    if (row.n >= policy.max_rpm) {
      const oldest = row.oldest ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - nowMs) / 1000));
      return {
        ok: false,
        status: 429,
        code: 'app_rate_limited',
        retryAfterSec,
        message: `Rate limit exceeded (max_rpm=${policy.max_rpm}). Retry in ${retryAfterSec}s.`,
      };
    }
  }

  if (policy.max_rpd != null || policy.max_tpd != null) {
    const dayStart = utcDayStartMs(nowMs);
    const retryAfterSec = Math.max(1, Math.ceil((nextUtcDayStartMs(nowMs) - nowMs) / 1000));

    if (policy.max_rpd != null) {
      const row = db.prepare(`
        SELECT COUNT(*) AS n
        FROM gateway_request_log
        WHERE profile_id = ? AND admitted = 1 AND admitted_at_ms >= ?
      `).get(profileId, dayStart) as { n: number };
      if (row.n >= policy.max_rpd) {
        return {
          ok: false,
          status: 429,
          code: 'app_daily_limit',
          retryAfterSec,
          message: `Daily request limit exceeded (max_rpd=${policy.max_rpd})`,
        };
      }
    }

    if (policy.max_tpd != null) {
      const row = db.prepare(`
        SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) AS total
        FROM gateway_request_log
        WHERE profile_id = ? AND admitted = 1 AND admitted_at_ms >= ?
      `).get(profileId, dayStart) as { total: number };
      if (row.total >= policy.max_tpd) {
        return {
          ok: false,
          status: 429,
          code: 'app_daily_limit',
          retryAfterSec,
          message: `Daily token limit exceeded (max_tpd=${policy.max_tpd})`,
        };
      }
    }
  }

  return { ok: true };
}

/** Atomically check limits and admit the request (or record a 429 rejection). */
export function admitRequest(
  db: Db,
  params: {
    profileId: number;
    lane: string | null;
    endpoint: string;
    policy: AppPolicy;
    nowMs?: number;
  },
): AdmitResult {
  const nowMs = params.nowMs ?? Date.now();
  return db.transaction((): AdmitResult => {
    const check = checkLimits(db, params.profileId, params.policy, nowMs);
    if (!check.ok) {
      logRejectedRequest(db, {
        profileId: params.profileId,
        lane: params.lane,
        endpoint: params.endpoint,
        statusCode: 429,
        errorCode: check.code,
        nowMs,
      });
      return check;
    }
    const requestId = randomUUID();
    insertAdmittedRequest(db, {
      id: requestId,
      profileId: params.profileId,
      lane: params.lane,
      endpoint: params.endpoint,
      admittedAtMs: nowMs,
    });
    return { ok: true, requestId, admittedAtMs: nowMs };
  })();
}
