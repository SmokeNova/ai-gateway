// Unit and HTTP integration tests for rewriting upstream responses back to lane:*
// and scrubbing _routed_via, provider names, chain names, and family names.
import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { initGatewayRuntime } from '../../gateway/bootstrap.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { createGate } from '../../gateway/gate/index.js';
import {
  rewriteJsonResponseBody,
  rewriteSseLine,
} from '../../gateway/gate/response-rewrite.js';
import { mintAppKey } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe('response rewrite unit helpers', () => {
  it('masks chat JSON model and removes _routed_via and provider', () => {
    const raw = Buffer.from(JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      model: 'llama-3.1-8b-instant',
      provider: 'Groq',
      _routed_via: { platform: 'groq', model: 'llama-3.1-8b-instant', key_id: 1 },
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    }));

    const out = rewriteJsonResponseBody(raw, {
      laneId: 'lane:fast',
      endpoint: 'chat',
      upstreamTarget: 'auto:gw-fast',
    });
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!.toString('utf8'));
    expect(parsed.model).toBe('lane:fast');
    expect(parsed._routed_via).toBeUndefined();
    expect(parsed.provider).toBeUndefined();
    expect(parsed.usage).toEqual({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
  });

  it('scrubs Profile, Unknown family, dashboard text, and Provider error names', () => {
    const profileErr = rewriteJsonResponseBody(
      Buffer.from(JSON.stringify({
        error: {
          message: "Profile 'gw-smart' has no enabled models. Add models to this profile in the dashboard.",
          type: 'Error',
        },
      })),
      { laneId: 'lane:smart', endpoint: 'chat', upstreamTarget: 'auto:gw-smart' },
    );
    const pMsg = JSON.parse(profileErr!.toString('utf8')).error.message;
    expect(pMsg).toBe("Lane 'lane:smart' has no enabled models.");
    expect(pMsg).not.toContain('gw-smart');
    expect(pMsg).not.toContain('dashboard');

    const familyErr = rewriteJsonResponseBody(
      Buffer.from(JSON.stringify({
        error: {
          message: "Unknown family 'embed-bge-m3'. Provider error (Cloudflare Workers AI): upstream down",
          type: 'invalid_request_error',
          provider: 'cloudflare',
        },
      })),
      { laneId: 'lane:embed', endpoint: 'embeddings', upstreamTarget: 'embed-bge-m3' },
    );
    const fObj = JSON.parse(familyErr!.toString('utf8')).error;
    expect(fObj.provider).toBeUndefined();
    expect(fObj.message).toContain("Unknown lane 'lane:embed'");
    expect(fObj.message).toContain('Upstream provider error: upstream down');
    expect(fObj.message).not.toContain('embed-bge-m3');
    expect(fObj.message).not.toContain('Cloudflare');
  });

  it('rewrites SSE chunks and stream_error lines while preserving trailing newlines', () => {
    const chunkLine = 'data: {"id":"1","object":"chat.completion.chunk","model":"gemini-2.5-flash","_routed_via":{"platform":"google"},"choices":[]}\n';
    const out = rewriteSseLine(chunkLine, {
      laneId: 'lane:smart',
      endpoint: 'chat',
      upstreamTarget: 'auto:gw-smart',
    });
    expect(out.endsWith('\n')).toBe(true);
    const parsed = JSON.parse(out.slice(5).trim());
    expect(parsed.model).toBe('lane:smart');
    expect(parsed._routed_via).toBeUndefined();

    const errLine = 'data: {"error":{"type":"stream_error","message":"Provider error (Groq): rate limited"}}\n';
    const outErr = rewriteSseLine(errLine, {
      laneId: 'lane:fast',
      endpoint: 'chat',
      upstreamTarget: 'auto:gw-fast',
    });
    const parsedErr = JSON.parse(outErr.slice(5).trim());
    expect(parsedErr.error.type).toBe('stream_error');
    expect(parsedErr.error.message).toBe('Upstream provider error: rate limited');
  });
});

describe('response rewrite over live HTTP gate', () => {
  async function startMockGateway() {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    const config = parseGatewayConfig({
      lanes: {
        'lane:fast': { endpoint: 'chat', chain: 'gw-fast' },
        'lane:embed': { endpoint: 'embeddings', family: 'embed-secret' },
      },
      apps: {
        app1: { lanes: ['lane:fast', 'lane:embed'], max_rpm: 30, max_rpd: 300, max_concurrent: 4 },
      },
    });
    initGatewayRuntime(db, { adminPort: 1, adminHost: null, config });

    const app = express();
    app.use(createGate({ adminPort: 1, config, publicIpRpm: 0 }));

    app.post('/v1/chat/completions', (req, res) => {
      if (req.body.stream === true) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write('data: {"id":"c1","object":"chat.completion.chunk","model":"llama-3.1-8b-instant","provider":"Groq","_routed_via":{"platform":"groq"},"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n');
        res.write('data: {"id":"c1","object":"chat.completion.chunk","model":"llama-3.1-8b-instant","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7}}\n\n');
        if (req.body.messages?.[0]?.content === 'fail-stream') {
          res.write('data: {"error":{"type":"stream_error","message":"Provider error (Groq): upstream reset"}}\n\n');
        }
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // Exercise explicit writeHead with stale Content-Length and nested fields.
      const payload = JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'very-long-upstream-provider-model-name-gw-fast',
        provider: 'Google AI Studio',
        _routed_via: { platform: 'google', key_id: 2 },
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    });

    app.post('/v1/embeddings', (_req, res) => {
      res.status(200).json({
        object: 'list',
        model: 'text-embedding-3-small',
        provider: 'OpenAI',
        _routed_via: { platform: 'openai' },
        data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 4, total_tokens: 4 },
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
    return { port: addr.port, key: mintAppKey('app1') };
  }

  function requestRaw(port: number, key: string, path: string, body: unknown) {
    const payload = JSON.stringify(body);
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path,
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
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      req.on('error', reject);
      req.write(payload);
      req.end();
    });
  }

  it('updates Content-Length and strips routing metadata on JSON chat and embeddings', async () => {
    const { port, key } = await startMockGateway();

    const chatRes = await requestRaw(port, key, '/v1/chat/completions', {
      model: 'lane:fast',
      messages: [{ role: 'user', content: 'ping' }],
    });
    expect(chatRes.status).toBe(200);
    expect(Number(chatRes.headers['content-length'])).toBe(Buffer.byteLength(chatRes.text));
    const chatBody = JSON.parse(chatRes.text);
    expect(chatBody.model).toBe('lane:fast');
    expect(chatBody._routed_via).toBeUndefined();
    expect(chatBody.provider).toBeUndefined();

    const embedRes = await requestRaw(port, key, '/v1/embeddings', {
      model: 'lane:embed',
      input: 'hello',
    });
    expect(embedRes.status).toBe(200);
    const embedBody = JSON.parse(embedRes.text);
    expect(embedBody.model).toBe('lane:embed');
    expect(embedBody._routed_via).toBeUndefined();
    expect(embedBody.provider).toBeUndefined();
  });

  it('rewrites SSE stream frames line-by-line while keeping token tap & stream_error outcome intact', async () => {
    const { port, key } = await startMockGateway();

    const res = await requestRaw(port, key, '/v1/chat/completions', {
      model: 'lane:fast',
      stream: true,
      messages: [{ role: 'user', content: 'fail-stream' }],
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.text).toContain('"model":"lane:fast"');
    expect(res.text).not.toContain('llama-3.1-8b-instant');
    expect(res.text).not.toContain('_routed_via');
    expect(res.text).not.toContain('Provider error (Groq)');
    expect(res.text).toContain('Upstream provider error: upstream reset');
    expect(res.text).toContain('data: [DONE]');

    const logged = getDb().prepare(
      'SELECT outcome, error_code, prompt_tokens, completion_tokens FROM gateway_request_log ORDER BY rowid DESC LIMIT 1',
    ).get() as Record<string, unknown>;
    expect(logged).toEqual({
      outcome: 'stream_error',
      error_code: 'stream_error',
      prompt_tokens: 11,
      completion_tokens: 7,
    });
  });
});
