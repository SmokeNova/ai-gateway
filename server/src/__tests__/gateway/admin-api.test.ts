// Admin gateway API: /api/gateway/apps, policies, and per-app analytics.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../db/index.js';
import { completeRequest, insertAdmittedRequest, logRejectedRequest } from '../../gateway/request-log.js';
import { call, mintAdminSession, mintAppKey, startGatewayHarness, type GatewayHarness } from './helpers.js';

let h: GatewayHarness;
let adminToken: string;
let chatKey: string;
let chatProfileId: number;

beforeAll(async () => {
  h = await startGatewayHarness();
  adminToken = mintAdminSession();
  chatKey = mintAppKey('chat-app');
  chatProfileId = (getDb().prepare("SELECT id FROM client_profiles WHERE name = 'chat-app'").get() as { id: number }).id;
});

afterAll(() => h.close());

describe('/api/gateway security boundaries', () => {
  it('is 404 on the public port', async () => {
    expect((await call(h.publicUrl, 'GET', '/api/gateway/apps', { headers: { Authorization: `Bearer ${adminToken}` } })).status).toBe(404);
    expect((await call(h.publicUrl, 'GET', `/api/gateway/apps/${chatProfileId}/policy`, { headers: { Authorization: `Bearer ${adminToken}` } })).status).toBe(404);
    expect((await call(h.publicUrl, 'GET', '/api/gateway/analytics/apps', { headers: { Authorization: `Bearer ${adminToken}` } })).status).toBe(404);
  });

  it('requires a valid dashboard session on the admin port', async () => {
    expect((await call(h.adminUrl, 'GET', '/api/gateway/apps')).status).toBe(401);
    expect((await call(h.adminUrl, 'GET', '/api/gateway/apps', { key: chatKey })).status).toBe(401);
    expect((await call(h.adminUrl, 'GET', '/api/gateway/apps', { key: h.unifiedKey })).status).toBe(401);
  });
});

describe('/api/gateway/apps/:profileId/policy', () => {
  it('lists apps, reads policy, updates policy in DB, and enforces updated policy immediately', async () => {
    const list = await call(h.adminUrl, 'GET', '/api/gateway/apps', { key: adminToken });
    expect(list.status).toBe(200);
    expect(list.body.apps.some((a: any) => a.profile_id === chatProfileId && a.name === 'chat-app')).toBe(true);

    const before = await call(h.adminUrl, 'GET', `/api/gateway/apps/${chatProfileId}/policy`, { key: adminToken });
    expect(before.status).toBe(200);
    expect(before.body.policy.lanes).toEqual(['lane:fast', 'lane:smart']);

    // Unknown lane -> 400
    const badLane = await call(h.adminUrl, 'PUT', `/api/gateway/apps/${chatProfileId}/policy`, {
      key: adminToken,
      body: { lanes: ['lane:does-not-exist'] },
    });
    expect(badLane.status).toBe(400);

    // Unknown profile -> 404
    const missing = await call(h.adminUrl, 'PUT', '/api/gateway/apps/999999/policy', {
      key: adminToken,
      body: { lanes: ['lane:fast'] },
    });
    expect(missing.status).toBe(404);

    // Narrow allowed lanes to lane:fast only and cap max_rpd=1
    const updated = await call(h.adminUrl, 'PUT', `/api/gateway/apps/${chatProfileId}/policy`, {
      key: adminToken,
      body: { lanes: ['lane:fast'], max_rpd: 1, max_rpm: 10 },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.source).toBe('db');
    expect(updated.body.policy).toEqual({ lanes: ['lane:fast'], max_rpd: 1, max_rpm: 10 });

    // Gate sees the updated policy immediately: lane:smart is now 403 lane_not_allowed!
    const denied = await call(h.publicUrl, 'POST', '/v1/chat/completions', {
      key: chatKey,
      body: { model: 'lane:smart', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('lane_not_allowed');
  });
});

describe('/api/gateway/analytics/apps', () => {
  it('aggregates outcomes, latency percentiles, tokens, and per-lane stats across ranges', async () => {
    const db = getDb();
    const now = Date.now();
    // Clean prior rows for deterministic numbers
    db.prepare('DELETE FROM gateway_request_log').run();

    const samples = [
      { id: 'a1', lane: 'lane:fast', latency: 100, prompt: 10, comp: 5, outcome: 'ok' as const, status: 200 },
      { id: 'a2', lane: 'lane:fast', latency: 200, prompt: 20, comp: 10, outcome: 'ok' as const, status: 200 },
      { id: 'a3', lane: 'lane:smart', latency: 500, prompt: 30, comp: 15, outcome: 'upstream_error' as const, status: 502 },
    ];
    for (const s of samples) {
      const t = now - 60_000;
      insertAdmittedRequest(db, { id: s.id, profileId: chatProfileId, lane: s.lane, endpoint: 'chat', admittedAtMs: t });
      completeRequest(db, s.id, {
        finishedAtMs: t + s.latency,
        admittedAtMs: t,
        statusCode: s.status,
        outcome: s.outcome,
        errorCode: s.outcome === 'ok' ? null : 'upstream_failed',
        promptTokens: s.prompt,
        completionTokens: s.comp,
      });
    }
    logRejectedRequest(db, {
      profileId: chatProfileId,
      lane: 'lane:smart',
      endpoint: 'chat',
      statusCode: 403,
      errorCode: 'lane_not_allowed',
      nowMs: now - 30_000,
    });
    // Row outside 24h window (3 days old) — visible in 7d, excluded in 24h
    const oldT = now - 3 * 24 * 60 * 60 * 1000;
    insertAdmittedRequest(db, { id: 'old1', profileId: chatProfileId, lane: 'lane:fast', endpoint: 'chat', admittedAtMs: oldT });
    completeRequest(db, 'old1', {
      finishedAtMs: oldT + 300,
      admittedAtMs: oldT,
      statusCode: 200,
      outcome: 'ok',
      errorCode: null,
      promptTokens: 5,
      completionTokens: 5,
    });

    const badRange = await call(h.adminUrl, 'GET', '/api/gateway/analytics/apps?range=99d', { key: adminToken });
    expect(badRange.status).toBe(400);

    const r24 = await call(h.adminUrl, 'GET', '/api/gateway/analytics/apps?range=24h', { key: adminToken });
    expect(r24.status).toBe(200);
    const app24 = r24.body.apps.find((a: any) => a.profile_id === chatProfileId);
    expect(app24).toMatchObject({
      profile_id: chatProfileId,
      name: 'chat-app',
      total_requests: 4,
      admitted_requests: 3,
      rejected_requests: 1,
      latency_ms: { p50: 200, p95: 500 },
      tokens: { prompt: 60, completion: 30, total: 90 },
    });
    expect(app24.outcomes).toMatchObject({ ok: 2, upstream_error: 1, client_error: 1 });
    expect(app24.by_lane['lane:fast']).toMatchObject({ requests: 2, ok: 2, errors: 0 });
    expect(app24.by_lane['lane:smart']).toMatchObject({ requests: 2, ok: 0, errors: 2 });

    const r7 = await call(h.adminUrl, 'GET', '/api/gateway/analytics/apps?range=7d', { key: adminToken });
    expect(r7.status).toBe(200);
    const app7 = r7.body.apps.find((a: any) => a.profile_id === chatProfileId);
    expect(app7.admitted_requests).toBe(4);
    expect(app7.tokens.total).toBe(100);
  });
});
