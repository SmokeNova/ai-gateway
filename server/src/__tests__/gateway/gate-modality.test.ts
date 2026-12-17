// Pre-admission modality guard tests: image/audio requests return 422
// no_capable_model before admission when no enabled model in the lane fits.
import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { initGatewayRuntime } from '../../gateway/bootstrap.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { createGate } from '../../gateway/gate/index.js';
import { mintAppKey } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function ensureModel(platform: string, modelId: string, supportsVision: 0 | 1): number {
  const db = getDb();
  const existing = db.prepare(
    'SELECT id FROM models WHERE platform = ? AND model_id = ? LIMIT 1',
  ).get(platform, modelId) as { id: number } | undefined;
  if (existing) {
    db.prepare('UPDATE models SET supports_vision = ?, enabled = 1 WHERE id = ?').run(supportsVision, existing.id);
    return existing.id;
  }
  const info = db.prepare(
    `INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, supports_vision, enabled)
     VALUES (?, ?, ?, 5, 5, ?, 1)`,
  ).run(platform, modelId, modelId, supportsVision);
  return Number(info.lastInsertRowid);
}

function attachModel(chainName: string, modelDbId: number, priority: number): void {
  const db = getDb();
  const prof = db.prepare('SELECT id FROM profiles WHERE name = ?').get(chainName) as { id: number };
  db.prepare(
    'INSERT OR REPLACE INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)',
  ).run(prof.id, modelDbId, priority);
}

async function setupServer() {
  process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
  initDb(':memory:');
  const db = getDb();

  const config = parseGatewayConfig({
    lanes: {
      'lane:text': { endpoint: 'chat', chain: 'gw-text' },
      'lane:vision': { endpoint: 'chat', chain: 'gw-vision' },
      'lane:audio': { endpoint: 'chat', chain: 'gw-audio' },
    },
    apps: {
      app1: {
        lanes: ['lane:text', 'lane:vision', 'lane:audio'],
        max_rpm: 10,
        max_rpd: 100,
        max_concurrent: 1,
      },
    },
  });

  initGatewayRuntime(db, { adminPort: 1, adminHost: null, config });

  const groqTextId = ensureModel('groq', 'llama-3.1-8b-instant', 0);
  const cohereTextId = ensureModel('cohere', 'command-r-plus', 0);
  const visionId = ensureModel('groq', 'meta-llama/llama-4-scout-vision', 1);
  const geminiId = ensureModel('google', 'gemini-2.5-flash', 1);

  attachModel('gw-text', groqTextId, 1);
  attachModel('gw-text', cohereTextId, 2);
  attachModel('gw-vision', visionId, 1);
  attachModel('gw-audio', geminiId, 1);

  let upstreamHits = 0;
  const app = express();
  app.use(createGate({ adminPort: 1, config, publicIpRpm: 0 }));
  app.post('/v1/chat/completions', (_req, res) => {
    upstreamHits += 1;
    res.json({
      id: 'chatcmpl-mod',
      object: 'chat.completion',
      model: 'mock-upstream-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    });
  });

  const server: Server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const addr = server.address() as { port: number };
  const key = mintAppKey('app1');
  return {
    port: addr.port,
    key,
    getUpstreamHits: () => upstreamHits,
  };
}

async function postChat(port: number, key: string, body: unknown) {
  const payload = JSON.stringify(body);
  return await new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
        });
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

describe('gate pre-admission modality checks', () => {
  it('rejects image_url on a text-only lane with 422 before admission', async () => {
    const { port, key, getUpstreamHits } = await setupServer();
    const res = await postChat(port, key, {
      model: 'lane:text',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
        ],
      }],
    });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('no_capable_model');
    expect(getUpstreamHits()).toBe(0);

    const row = getDb().prepare(
      'SELECT admitted, lane, status_code, error_code, outcome FROM gateway_request_log ORDER BY rowid DESC LIMIT 1',
    ).get() as Record<string, unknown>;
    expect(row).toEqual({
      admitted: 0,
      lane: 'lane:text',
      status_code: 422,
      error_code: 'no_capable_model',
      outcome: 'client_error',
    });
  });

  it('rejects input_audio on text-only and vision-only lanes with 422', async () => {
    const { port, key, getUpstreamHits } = await setupServer();

    for (const lane of ['lane:text', 'lane:vision']) {
      const res = await postChat(port, key, {
        model: lane,
        messages: [{
          role: 'user',
          content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }],
        }],
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('no_capable_model');
    }
    expect(getUpstreamHits()).toBe(0);
  });

  it('rejects input_audio on a chain whose audio-named model uses an incompatible adapter (cohere)', async () => {
    const { port, key, getUpstreamHits } = await setupServer();
    const db = getDb();
    const badCohere = ensureModel('cohere', 'command-audio-preview', 0);
    attachModel('gw-text', badCohere, 3);

    const res = await postChat(port, key, {
      model: 'lane:text',
      messages: [{
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }],
      }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('no_capable_model');
    expect(getUpstreamHits()).toBe(0);
    void db;
  });

  it('admits image payloads on vision lanes and input_audio payloads on Gemini-backed audio lanes', async () => {
    const { port, key, getUpstreamHits } = await setupServer();

    const visionRes = await postChat(port, key, {
      model: 'lane:vision',
      messages: [{
        role: 'user',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
      }],
    });
    expect(visionRes.status).toBe(200);
    expect(visionRes.body.model).toBe('lane:vision');

    const audioRes = await postChat(port, key, {
      model: 'lane:audio',
      messages: [{
        role: 'user',
        content: [{ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } }],
      }],
    });
    expect(audioRes.status).toBe(200);
    expect(audioRes.body.model).toBe('lane:audio');
    expect(getUpstreamHits()).toBe(2);
  });
});
