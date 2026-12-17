// Spike for the M1 design: the gate wraps upstream's createApp() (no app.ts
// edit), the two listeners get different roles, and upstream sees the body the
// gate parsed and rewrote (its own parsers skip an already-parsed body).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getDb } from '../../db/index.js';
import { call, mintAppKey, startGatewayHarness, type GatewayHarness } from './helpers.js';

let h: GatewayHarness;
let chatKey: string;

beforeAll(async () => {
  h = await startGatewayHarness();
  chatKey = mintAppKey('chat-app');
});
afterAll(() => h.close());

describe('outer app around upstream createApp()', () => {
  it('serves upstream routes on the admin port', async () => {
    const res = await call(h.adminUrl, 'GET', '/api/ping');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('hides the same upstream routes on the public port', async () => {
    const res = await call(h.publicUrl, 'GET', '/api/ping');
    expect(res.status).toBe(404);
  });

  it('upstream routes the lane rewritten by the gate, and response rewrites back to lane:*', async () => {
    const db = getDb();
    const profile = db.prepare(
      'SELECT name, auto_include_new_models FROM profiles WHERE LOWER(name) = LOWER(?)',
    ).get('gwtest-missing') as { name: string; auto_include_new_models: number } | undefined;
    expect(profile).toEqual({ name: 'gwtest-missing', auto_include_new_models: 0 });

    const res = await call(h.publicUrl, 'POST', '/v1/chat/completions', {
      key: chatKey,
      body: { model: 'lane:fast', messages: [{ role: 'user', content: 'hi' }] },
    });
    // Upstream router answered (type: 'Error', empty seeded chain), proving the gate forwarded auto:gwtest-missing,
    // and the response tap rewrote the error back to lane:fast without leaking gwtest-missing.
    expect(res.status).toBe(400);
    expect(res.body.error.type).toBe('Error');
    expect(res.body.error.message).toContain("Lane 'lane:fast' has no enabled models");
    expect(JSON.stringify(res.body)).not.toContain('gwtest-missing');
    expect(JSON.stringify(res.body)).not.toContain('Profile');

    const logged = db.prepare(
      'SELECT admitted, lane, status_code, outcome FROM gateway_request_log ORDER BY rowid DESC LIMIT 1',
    ).get() as { admitted: number; lane: string; status_code: number; outcome: string };
    expect(logged).toEqual({
      admitted: 1,
      lane: 'lane:fast',
      status_code: 400,
      outcome: 'client_error',
    });
  });
});
