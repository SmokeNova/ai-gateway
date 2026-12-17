import { describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { initGatewayRuntime } from '../../gateway/bootstrap.js';
import { getGatewaySchemaVersion, runGatewayMigrations } from '../../gateway/migrations/index.js';
import { insertAdmittedRequest } from '../../gateway/request-log.js';
import { mintAppKey, TEST_CONFIG } from './helpers.js';

describe('gateway migrations', () => {
  it('applies cleanly and idempotently without touching upstream migrations', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    const upstreamBefore = (db.prepare('SELECT COUNT(*) AS n FROM migrations').get() as { n: number }).n;
    expect(getGatewaySchemaVersion(db)).toBe(0);

    const v1 = runGatewayMigrations(db);
    expect(v1).toBe(1);
    expect(getGatewaySchemaVersion(db)).toBe(1);

    // Re-running is a no-op
    expect(runGatewayMigrations(db)).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM gateway_migrations').get() as { n: number }).n).toBe(1);

    const upstreamAfter = (db.prepare('SELECT COUNT(*) AS n FROM migrations').get() as { n: number }).n;
    expect(upstreamAfter).toBe(upstreamBefore);
  });

  it('cascades policy deletion when a client profile is deleted while keeping historical logs', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    const config = parseGatewayConfig(TEST_CONFIG);
    initGatewayRuntime(db, { adminPort: 3002, adminHost: null, config });

    mintAppKey('chat-app');
    // Re-sync so gateway_app_policies has a row for chat-app
    initGatewayRuntime(db, { adminPort: 3002, adminHost: null, config });

    const profile = db.prepare("SELECT id FROM client_profiles WHERE name = 'chat-app'").get() as { id: number };
    expect(
      db.prepare('SELECT * FROM gateway_app_policies WHERE profile_id = ?').get(profile.id),
    ).toBeTruthy();

    insertAdmittedRequest(db, {
      id: 'hist-1',
      profileId: profile.id,
      lane: 'lane:fast',
      endpoint: 'chat',
      admittedAtMs: Date.now(),
    });

    // Must not fail under PRAGMA foreign_keys = ON
    db.prepare('DELETE FROM client_profiles WHERE id = ?').run(profile.id);

    expect(
      db.prepare('SELECT * FROM gateway_app_policies WHERE profile_id = ?').get(profile.id),
    ).toBeUndefined();
    expect(
      db.prepare("SELECT id FROM gateway_request_log WHERE id = 'hist-1'").get(),
    ).toBeTruthy();
  });
});
