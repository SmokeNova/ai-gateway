// Per-app concurrency, RPM, RPD, TPD limits, restart persistence, and public IP flood protection.
import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { initGatewayRuntime } from '../../gateway/bootstrap.js';
import { createGate } from '../../gateway/gate/index.js';
import { admitRequest } from '../../gateway/limits.js';
import { completeRequest } from '../../gateway/request-log.js';
import { mintAppKey } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startGateWithFakeUpstream(
  rawConfig: unknown,
  opts: {
    publicIpRpm?: number;
    reuseDb?: boolean;
    handler?: (req: express.Request, res: express.Response) => void;
  } = {},
) {
  process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
  if (!opts.reuseDb) initDb(':memory:');
  const db = getDb();
  const config = parseGatewayConfig(rawConfig);
  initGatewayRuntime(db, { adminPort: 1, adminHost: null, config });

  const app = express();
  app.use(createGate({ adminPort: 1, config, publicIpRpm: opts.publicIpRpm ?? 0 }));
  app.post('/v1/chat/completions', opts.handler ?? ((_req, res) => {
    res.json({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'auto:gw-fast',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
    });
  }));

  const server: Server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  cleanups.push(async () => {
    server.closeAllConnections?.();
    await new Promise<void>(r => server.close(() => r()));
  });
  return { url, db, config };
}

const BODY = { model: 'lane:fast', messages: [{ role: 'user', content: 'hi' }] };

describe('per-app limits', () => {
  it('enforces max_concurrent under a parallel burst and releases slot on completion', async () => {
    let releaseFirst!: () => void;
    let calls = 0;
    const { url } = await startGateWithFakeUpstream(
      {
        lanes: { 'lane:fast': { endpoint: 'chat', chain: 'gw-fast' } },
        apps: { 'app-a': { lanes: ['lane:fast'], max_concurrent: 2 } },
      },
      {
        handler(_req, res) {
          calls += 1;
          if (calls <= 2) {
            new Promise<void>((resolve) => {
              const prev = releaseFirst;
              releaseFirst = () => { prev?.(); resolve(); };
            }).then(() => {
              res.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
            });
            return;
          }
          res.json({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });
        },
      },
    );

    const key = mintAppKey('app-a');

    // Launch 2 slow in-flight requests
    const p1 = fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    const p2 = fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });

    // Wait briefly for both to be admitted
    while (calls < 2) await new Promise(r => setTimeout(r, 10));

    // 3rd concurrent request gets 429 app_concurrency_limit + Retry-After
    const r3 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toBe('1');
    expect((await r3.json()).error.code).toBe('app_concurrency_limit');

    releaseFirst();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // Slot freed: 4th request succeeds
    const r4 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    expect(r4.status).toBe(200);
  });

  it('enforces max_rpm and rejects pre-parse without waiting for request body', async () => {
    const { url } = await startGateWithFakeUpstream({
      lanes: { 'lane:fast': { endpoint: 'chat', chain: 'gw-fast' } },
      apps: { 'app-rpm': { lanes: ['lane:fast'], max_rpm: 2 } },
    });
    const key = mintAppKey('app-rpm');

    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(BODY),
      });
      expect(r.status).toBe(200);
    }

    // Send a 5 MB Content-Length without sending the body — gate must 429 immediately!
    const parsed = new URL(url);
    const over = await new Promise<{ status: number; retryAfter: string | undefined; body: any }>((resolve, reject) => {
      const req = httpRequest({
        host: parsed.hostname,
        port: parsed.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Content-Length': String(5 * 1024 * 1024),
        },
      }, (res) => {
        let txt = '';
        res.on('data', d => { txt += d; });
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode ?? 0, retryAfter: res.headers['retry-after'], body: JSON.parse(txt) });
        });
      });
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') reject(err);
      });
      req.setTimeout(3000, () => { req.destroy(); reject(new Error('gate waited for body')); });
      req.write('{"model":"lane:fast"');
    });

    expect(over.status).toBe(429);
    expect(Number(over.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(over.body.error.code).toBe('app_rate_limited');
  });

  it('enforces max_rpd and max_tpd, and counts survive restart while clearing stale in-flight rows', async () => {
    const cfg = {
      lanes: { 'lane:fast': { endpoint: 'chat', chain: 'gw-fast' } },
      apps: { 'app-daily': { lanes: ['lane:fast'], max_rpd: 3, max_tpd: 15, max_concurrent: 1 } },
    };
    const { url, db } = await startGateWithFakeUpstream(cfg);
    const key = mintAppKey('app-daily');

    // Simulate a leftover unfinished in-flight request from a previous crashed process
    const profile = db.prepare("SELECT id FROM client_profiles WHERE name = 'app-daily'").get() as { id: number };
    const stale = admitRequest(db, {
      profileId: profile.id,
      lane: 'lane:fast',
      endpoint: 'chat',
      policy: parseGatewayConfig(cfg).apps['app-daily'],
    });
    expect(stale.ok).toBe(true);

    // Re-running initGatewayRuntime simulates reboot: marks stale row interrupted so concurrency isn't stuck
    const { url: url2 } = await startGateWithFakeUpstream(cfg, { reuseDb: true });
    if (stale.ok) {
      const row = db.prepare('SELECT outcome FROM gateway_request_log WHERE id = ?').get(stale.requestId) as { outcome: string };
      expect(row.outcome).toBe('interrupted');
    }

    // Request 2 (1st after reboot): 10 tokens used (total admitted today = 2, tokens = 10)
    const r2 = await fetch(`${url2}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    expect(r2.status).toBe(200);

    // Request 3: pushes total tokens to 20 >= max_tpd (15)
    const r3 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    expect(r3.status).toBe(200);

    // Request 4: hits max_rpd (3) or max_tpd (20 >= 15) -> 429 app_daily_limit
    const r4 = await fetch(`${url2}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(BODY),
    });
    expect(r4.status).toBe(429);
    expect(Number(r4.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect((await r4.json()).error.code).toBe('app_daily_limit');
  });

  it('prevents concurrent burst overshoot via atomic SQLite transaction', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    const config = parseGatewayConfig({
      lanes: { 'lane:fast': { endpoint: 'chat', chain: 'gw-fast' } },
      apps: { 'app-burst': { lanes: ['lane:fast'], max_rpd: 2 } },
    });
    initGatewayRuntime(db, { adminPort: 1, adminHost: null, config });
    mintAppKey('app-burst');
    const profile = db.prepare("SELECT id FROM client_profiles WHERE name = 'app-burst'").get() as { id: number };
    const policy = config.apps['app-burst'];

    const results = Array.from({ length: 5 }, () =>
      admitRequest(db, { profileId: profile.id, lane: 'lane:fast', endpoint: 'chat', policy }),
    );
    const admitted = results.filter(r => r.ok);
    const rejected = results.filter(r => !r.ok);
    expect(admitted).toHaveLength(2);
    expect(rejected).toHaveLength(3);

    // Complete admitted rows and verify rejected rows were logged with admitted=0
    for (const a of admitted) {
      if (a.ok) {
        completeRequest(db, a.requestId, {
          finishedAtMs: Date.now(),
          admittedAtMs: a.admittedAtMs,
          statusCode: 200,
          outcome: 'ok',
          errorCode: null,
          promptTokens: 0,
          completionTokens: 0,
        });
      }
    }
    const counts = db.prepare(`
      SELECT
        SUM(CASE WHEN admitted = 1 THEN 1 ELSE 0 END) AS admitted,
        SUM(CASE WHEN admitted = 0 THEN 1 ELSE 0 END) AS rejected
      FROM gateway_request_log WHERE profile_id = ?
    `).get(profile.id) as { admitted: number; rejected: number };
    expect(counts).toEqual({ admitted: 2, rejected: 3 });
  });
});

describe('public per-IP flood limiter', () => {
  it('throttles gate-answered 401/404 and /v1/models while keeping /livez unthrottled', async () => {
    const { url } = await startGateWithFakeUpstream(
      {
        lanes: { 'lane:fast': { endpoint: 'chat', chain: 'gw-fast' } },
        apps: { 'app-ip': { lanes: ['lane:fast'] } },
      },
      { publicIpRpm: 3 },
    );
    const key = mintAppKey('app-ip');

    // Spend the 3-request per-IP allowance across 404, 401, and /v1/models
    expect((await fetch(`${url}/nope`)).status).toBe(404);
    expect((await fetch(`${url}/v1/models`)).status).toBe(401);
    expect((await fetch(`${url}/v1/models`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);

    // 4th non-livez call is throttled
    const throttled = await fetch(`${url}/v1/models`, { headers: { Authorization: `Bearer ${key}` } });
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // /livez remains unthrottled for uptime probes
    const livez = await fetch(`${url}/livez`);
    expect(livez.status).toBe(200);
    expect(await livez.json()).toEqual({ status: 'ok' });
  });
});
