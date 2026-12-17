// Request log admission, response tap (JSON + SSE + stream_error), aborts, and rejected-request accounting.
import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { initGatewayRuntime } from '../../gateway/bootstrap.js';
import { createGate } from '../../gateway/gate/index.js';
import { mintAppKey } from './helpers.js';

let server: Server;
let baseUrl: string;
let appKey: string;
let profileId: number;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();
  const config = parseGatewayConfig({
    lanes: { 'lane:fast': { endpoint: 'chat', chain: 'gw-fast' } },
    apps: { 'log-app': { lanes: ['lane:fast'], max_rpd: 100 } },
  });
  initGatewayRuntime(db, { adminPort: 1, adminHost: null, config });
  appKey = mintAppKey('log-app');
  profileId = (db.prepare("SELECT id FROM client_profiles WHERE name = 'log-app'").get() as { id: number }).id;

  const app = express();
  app.use(createGate({ adminPort: 1, config }));
  app.post('/v1/chat/completions', (req, res) => {
    const scenario = String(req.body?.messages?.[0]?.content ?? '');
    if (scenario === 'json-ok') {
      res.setHeader('X-Request-ID', String(req.headers['x-request-id'] ?? ''));
      res.json({
        id: 'chatcmpl-json',
        object: 'chat.completion',
        model: 'auto:gw-fast',
        execution_id: req.headers['x-request-id'],
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      });
      return;
    }

    if (scenario === 'sse-ok') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('data: {"id":"1","choices":[{"index":0,"delta":{"content":"hel"}}]}\n\n');
      setTimeout(() => {
        res.write('data: {"id":"1","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n');
        res.write('data: {"id":"1","choices":[],"usage":{"prompt_tokens":13,"completion_tokens":9,"total_tokens":22}}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      }, 20);
      return;
    }

    if (scenario === 'sse-err') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"1","choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n');
      res.write('data: {"error":{"message":"Provider error (Groq): boom","type":"stream_error"}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (scenario === 'upstream-429') {
      res.status(429).json({ error: { message: 'rate limited', type: 'rate_limit_error', code: 'rate_limit_exceeded' } });
      return;
    }

    if (scenario === 'abort') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"id":"1","choices":[{"index":0,"delta":{"content":"first"}}]}\n\n');
      // Leave open until client aborts
      return;
    }

    res.status(502).json({ error: { message: 'bad gateway', type: 'provider_error', code: 'upstream_failed' } });
  });

  server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>(r => server.close(() => r()));
});

describe('gateway request log & response tap', () => {
  it('logs JSON usage, stamps X-Request-ID, and records ok outcome', async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${appKey}`,
        'Content-Type': 'application/json',
        'X-Request-ID': 'spoofed-client-id',
      },
      body: JSON.stringify({ model: 'lane:fast', messages: [{ role: 'user', content: 'json-ok' }] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    const reqId = res.headers.get('x-request-id')!;
    expect(reqId).toMatch(/^[0-9a-f-]{36}$/);
    expect(reqId).not.toBe('spoofed-client-id');
    expect(body.execution_id).toBe(reqId);

    const row = getDb().prepare('SELECT * FROM gateway_request_log WHERE id = ?').get(reqId) as any;
    expect(row).toMatchObject({
      id: reqId,
      profile_id: profileId,
      lane: 'lane:fast',
      endpoint: 'chat',
      admitted: 1,
      status_code: 200,
      outcome: 'ok',
      error_code: null,
      prompt_tokens: 11,
      completion_tokens: 7,
    });
    expect(row.finished_at_ms).toBeTypeOf('number');
  });

  it('streams SSE without buffering and captures final usage frame', async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'lane:fast', stream: true, messages: [{ role: 'user', content: 'sse-ok' }] }),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    const firstText = decoder.decode(first.value);
    expect(firstText).toContain('"hel"');

    let rest = firstText;
    while (true) {
      const nextChunk = await reader.read();
      if (nextChunk.done) break;
      rest += decoder.decode(nextChunk.value);
    }
    expect(rest).toContain('[DONE]');

    const row = getDb().prepare(`
      SELECT * FROM gateway_request_log
      WHERE profile_id = ? AND prompt_tokens = 13
      ORDER BY admitted_at_ms DESC LIMIT 1
    `).get(profileId) as any;
    expect(row).toMatchObject({
      outcome: 'ok',
      status_code: 200,
      prompt_tokens: 13,
      completion_tokens: 9,
    });
  });

  it('records stream_error when an SSE stream emits an error frame', async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'lane:fast', stream: true, messages: [{ role: 'user', content: 'sse-err' }] }),
    });
    expect(res.status).toBe(200);
    await res.text();

    const row = getDb().prepare(`
      SELECT * FROM gateway_request_log
      WHERE profile_id = ? AND outcome = 'stream_error'
      ORDER BY admitted_at_ms DESC LIMIT 1
    `).get(profileId) as any;
    expect(row).toMatchObject({ status_code: 200, outcome: 'stream_error', error_code: 'stream_error' });
  });

  it('records upstream 429 as upstream_error (not client_error)', async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'lane:fast', messages: [{ role: 'user', content: 'upstream-429' }] }),
    });
    expect(res.status).toBe(429);
    const row = getDb().prepare(`
      SELECT * FROM gateway_request_log
      WHERE profile_id = ? AND status_code = 429 AND admitted = 1
      ORDER BY admitted_at_ms DESC LIMIT 1
    `).get(profileId) as any;
    expect(row).toMatchObject({ outcome: 'upstream_error', error_code: 'rate_limit_exceeded' });
  });

  it('records client_abort when client disconnects mid-stream and keeps admitted=1', async () => {
    const parsed = new URL(baseUrl);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        host: parsed.hostname,
        port: parsed.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/json' },
      }, (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => { /* expected on destroy */ });
      req.setTimeout(3000, () => reject(new Error('abort test timed out')));
      req.end(JSON.stringify({ model: 'lane:fast', stream: true, messages: [{ role: 'user', content: 'abort' }] }));
    });

    // Allow server close event to flush
    await new Promise(r => setTimeout(r, 50));
    const row = getDb().prepare(`
      SELECT * FROM gateway_request_log
      WHERE profile_id = ? AND outcome = 'client_abort'
      ORDER BY admitted_at_ms DESC LIMIT 1
    `).get(profileId) as any;
    expect(row).toMatchObject({ admitted: 1, outcome: 'client_abort' });
    expect(row.finished_at_ms).toBeTypeOf('number');
  });

  it('logs gate rejections with admitted=0 and does not count them toward limits', async () => {
    const beforeAdmitted = (getDb().prepare(
      'SELECT COUNT(*) AS n FROM gateway_request_log WHERE profile_id = ? AND admitted = 1',
    ).get(profileId) as { n: number }).n;

    const r403Endpoint = await fetch(`${baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'lane:fast', input: 'hi' }),
    });
    expect(r403Endpoint.status).toBe(403);

    const r403Lane = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${appKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(r403Lane.status).toBe(403);

    const afterAdmitted = (getDb().prepare(
      'SELECT COUNT(*) AS n FROM gateway_request_log WHERE profile_id = ? AND admitted = 1',
    ).get(profileId) as { n: number }).n;
    expect(afterAdmitted).toBe(beforeAdmitted);

    const rejected = getDb().prepare(`
      SELECT error_code, outcome, admitted
      FROM gateway_request_log
      WHERE profile_id = ? AND admitted = 0
      ORDER BY admitted_at_ms DESC LIMIT 2
    `).all(profileId) as Array<{ error_code: string; outcome: string; admitted: number }>;
    expect(rejected.map(r => r.error_code).sort()).toEqual(['endpoint_not_allowed', 'lane_not_allowed']);
    for (const r of rejected) {
      expect(r.admitted).toBe(0);
      expect(r.outcome).toBe('client_error');
    }
  });
});
