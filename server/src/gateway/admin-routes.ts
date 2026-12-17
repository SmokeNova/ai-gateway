// Admin-only gateway API routes (`/api/gateway/*`), mounted on the outer app
// for the admin port behind `requireAuth`.
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import type { GatewayConfig } from './config.js';
import { getEffectivePolicy, upsertAppPolicy } from './policies.js';

const RANGE_MS: Record<string, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

const policyPutSchema = z.object({
  lanes: z.array(z.string().min(1)).min(1),
  max_concurrent: z.number().int().positive().nullable().optional(),
  max_rpm: z.number().int().positive().nullable().optional(),
  max_rpd: z.number().int().positive().nullable().optional(),
  max_tpd: z.number().int().positive().nullable().optional(),
}).strict();

function parseProfileId(req: Request, res: Response): number | null {
  const id = Number(req.params.profileId);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid profileId', type: 'invalid_request_error' } });
    return null;
  }
  return id;
}

function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return Math.round(sortedAsc[idx]);
}

export function createGatewayAdminRouter(config: GatewayConfig): Router {
  const router = Router();

  router.get('/apps', (_req: Request, res: Response) => {
    const db = getDb();
    const profiles = db.prepare('SELECT id, name, enabled FROM client_profiles ORDER BY id ASC').all() as Array<{
      id: number;
      name: string;
      enabled: number;
    }>;

    res.json({
      apps: profiles.map((p) => {
        const effective = getEffectivePolicy(db, p.id, p.name, config);
        return {
          profile_id: p.id,
          name: p.name,
          enabled: p.enabled === 1,
          source: effective?.source ?? 'none',
          policy: effective?.policy ?? null,
        };
      }),
    });
  });

  router.get('/apps/:profileId/policy', (req: Request, res: Response) => {
    const profileId = parseProfileId(req, res);
    if (profileId === null) return;
    const db = getDb();
    const profile = db.prepare('SELECT id, name, enabled FROM client_profiles WHERE id = ?').get(profileId) as
      | { id: number; name: string; enabled: number }
      | undefined;
    if (!profile) {
      res.status(404).json({ error: { message: 'Client profile not found', type: 'not_found_error' } });
      return;
    }

    const effective = getEffectivePolicy(db, profile.id, profile.name, config);
    res.json({
      profile_id: profile.id,
      name: profile.name,
      enabled: profile.enabled === 1,
      source: effective?.source ?? 'none',
      policy: effective?.policy ?? null,
    });
  });

  router.put('/apps/:profileId/policy', (req: Request, res: Response) => {
    const profileId = parseProfileId(req, res);
    if (profileId === null) return;
    const db = getDb();
    const profile = db.prepare('SELECT id, name, enabled FROM client_profiles WHERE id = ?').get(profileId) as
      | { id: number; name: string; enabled: number }
      | undefined;
    if (!profile) {
      res.status(404).json({ error: { message: 'Client profile not found', type: 'not_found_error' } });
      return;
    }

    const parsed = policyPutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: {
          message: parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; '),
          type: 'invalid_request_error',
        },
      });
      return;
    }

    const unknownLanes = parsed.data.lanes.filter(l => !Object.prototype.hasOwnProperty.call(config.lanes, l));
    if (unknownLanes.length > 0) {
      res.status(400).json({
        error: {
          message: `Unknown lane(s): ${unknownLanes.join(', ')}`,
          type: 'invalid_request_error',
        },
      });
      return;
    }

    const dedupedLanes = [...new Set(parsed.data.lanes)];
    upsertAppPolicy(db, profile.id, { ...parsed.data, lanes: dedupedLanes });
    const effective = getEffectivePolicy(db, profile.id, profile.name, config);
    res.json({
      profile_id: profile.id,
      name: profile.name,
      enabled: profile.enabled === 1,
      source: effective?.source ?? 'db',
      policy: effective?.policy ?? null,
    });
  });

  router.get('/analytics/apps', (req: Request, res: Response) => {
    const rawRange = typeof req.query.range === 'string' ? req.query.range : '24h';
    const windowMs = RANGE_MS[rawRange];
    if (!windowMs) {
      res.status(400).json({
        error: {
          message: `Invalid range '${rawRange}'. Expected one of: 24h, 7d, 30d`,
          type: 'invalid_request_error',
        },
      });
      return;
    }

    const db = getDb();
    const toMs = Date.now();
    const fromMs = toMs - windowMs;

    const profiles = db.prepare('SELECT id, name FROM client_profiles').all() as Array<{ id: number; name: string }>;
    const nameById = new Map(profiles.map(p => [p.id, p.name]));

    const rows = db.prepare(`
      SELECT profile_id, lane, admitted, finished_at_ms, outcome, latency_ms, prompt_tokens, completion_tokens
      FROM gateway_request_log
      WHERE admitted_at_ms >= ?
      ORDER BY profile_id ASC, admitted_at_ms ASC
    `).all(fromMs) as Array<{
      profile_id: number;
      lane: string | null;
      admitted: number;
      finished_at_ms: number | null;
      outcome: string | null;
      latency_ms: number | null;
      prompt_tokens: number;
      completion_tokens: number;
    }>;

    interface AppAcc {
      profile_id: number;
      name: string | null;
      total_requests: number;
      admitted_requests: number;
      rejected_requests: number;
      outcomes: Record<string, number>;
      latencies: number[];
      prompt_tokens: number;
      completion_tokens: number;
      by_lane: Map<string, { requests: number; ok: number; errors: number; prompt_tokens: number; completion_tokens: number }>;
    }

    const byApp = new Map<number, AppAcc>();
    for (const row of rows) {
      let acc = byApp.get(row.profile_id);
      if (!acc) {
        acc = {
          profile_id: row.profile_id,
          name: nameById.get(row.profile_id) ?? null,
          total_requests: 0,
          admitted_requests: 0,
          rejected_requests: 0,
          outcomes: { ok: 0, client_error: 0, upstream_error: 0, stream_error: 0, client_abort: 0, interrupted: 0, in_flight: 0 },
          latencies: [],
          prompt_tokens: 0,
          completion_tokens: 0,
          by_lane: new Map(),
        };
        byApp.set(row.profile_id, acc);
      }

      acc.total_requests += 1;
      if (row.admitted === 1) {
        acc.admitted_requests += 1;
      } else {
        acc.rejected_requests += 1;
      }

      const outcomeKey = row.finished_at_ms == null ? 'in_flight' : (row.outcome ?? 'ok');
      acc.outcomes[outcomeKey] = (acc.outcomes[outcomeKey] ?? 0) + 1;

      if (row.admitted === 1 && row.finished_at_ms != null && row.latency_ms != null) {
        acc.latencies.push(row.latency_ms);
      }

      acc.prompt_tokens += row.prompt_tokens ?? 0;
      acc.completion_tokens += row.completion_tokens ?? 0;

      if (row.lane) {
        let laneAcc = acc.by_lane.get(row.lane);
        if (!laneAcc) {
          laneAcc = { requests: 0, ok: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0 };
          acc.by_lane.set(row.lane, laneAcc);
        }
        laneAcc.requests += 1;
        if (row.outcome === 'ok') laneAcc.ok += 1;
        else if (row.finished_at_ms != null) laneAcc.errors += 1;
        laneAcc.prompt_tokens += row.prompt_tokens ?? 0;
        laneAcc.completion_tokens += row.completion_tokens ?? 0;
      }
    }

    const apps = [...byApp.values()].map((acc) => {
      acc.latencies.sort((a, b) => a - b);
      const by_lane: Record<string, { requests: number; ok: number; errors: number; tokens: { prompt: number; completion: number; total: number } }> = {};
      for (const [lane, l] of acc.by_lane) {
        by_lane[lane] = {
          requests: l.requests,
          ok: l.ok,
          errors: l.errors,
          tokens: {
            prompt: l.prompt_tokens,
            completion: l.completion_tokens,
            total: l.prompt_tokens + l.completion_tokens,
          },
        };
      }
      return {
        profile_id: acc.profile_id,
        name: acc.name,
        total_requests: acc.total_requests,
        admitted_requests: acc.admitted_requests,
        rejected_requests: acc.rejected_requests,
        outcomes: acc.outcomes,
        latency_ms: {
          p50: percentile(acc.latencies, 0.5),
          p95: percentile(acc.latencies, 0.95),
        },
        tokens: {
          prompt: acc.prompt_tokens,
          completion: acc.completion_tokens,
          total: acc.prompt_tokens + acc.completion_tokens,
        },
        by_lane,
      };
    });

    res.json({ range: rawRange, from_ms: fromMs, to_ms: toMs, apps });
  });

  return router;
}
