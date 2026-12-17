// Boot-time gateway lane seeding tests: creates missing gw-* profiles with
// auto_include_new_models = 0, disables it if re-enabled, preserves existing
// profile_models, and reports empty chains.
import { describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { seedGatewayLanes } from '../../gateway/lanes-seed.js';

describe('seedGatewayLanes', () => {
  it('creates missing gw-* profiles with auto_include_new_models = 0 idempotently', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    const config = parseGatewayConfig({
      lanes: {
        'lane:fast': { endpoint: 'chat', chain: 'gw-fast' },
        'lane:smart': { endpoint: 'chat', chain: 'gw-smart' },
        'lane:stt': { endpoint: 'transcriptions' },
        'lane:embed': { endpoint: 'embeddings', family: 'text-embed' },
      },
      apps: {
        app1: { lanes: ['lane:fast', 'lane:smart', 'lane:stt', 'lane:embed'], max_rpm: 10, max_rpd: 100, max_concurrent: 2 },
      },
    });

    const first = seedGatewayLanes(db, config);
    expect(first.created).toEqual(['gw-fast', 'gw-smart']);
    expect(first.existing).toEqual([]);
    expect(first.forcedOff).toEqual([]);
    expect(first.emptyChains).toEqual(['gw-fast', 'gw-smart']);

    const second = seedGatewayLanes(db, config);
    expect(second.created).toEqual([]);
    expect(second.existing).toEqual(['gw-fast', 'gw-smart']);
    expect(second.forcedOff).toEqual([]);
    expect(second.emptyChains).toEqual(['gw-fast', 'gw-smart']);
  });

  it('forces auto_include_new_models back to 0 without overwriting curated profile_models', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    const config = parseGatewayConfig({
      lanes: {
        'lane:fast': { endpoint: 'chat', chain: 'gw-fast' },
        'lane:alt': { endpoint: 'chat', chain: 'gw-alt' },
      },
      apps: {
        app1: { lanes: ['lane:fast', 'lane:alt'], max_rpm: 10, max_rpd: 100, max_concurrent: 2 },
      },
    });

    seedGatewayLanes(db, config);

    const fastProfile = db.prepare('SELECT id FROM profiles WHERE name = ?').get('gw-fast') as { id: number };
    db.prepare('UPDATE profiles SET auto_include_new_models = 1 WHERE id = ?').run(fastProfile.id);

    const anyModel = db.prepare('SELECT id FROM models WHERE enabled = 1 LIMIT 1').get() as { id: number };
    db.prepare(
      'INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)',
    ).run(fastProfile.id, anyModel.id);

    const res = seedGatewayLanes(db, config);
    expect(res.forcedOff).toEqual(['gw-fast']);
    expect(res.emptyChains).toEqual(['gw-alt']);

    const row = db.prepare('SELECT auto_include_new_models FROM profiles WHERE id = ?').get(fastProfile.id) as {
      auto_include_new_models: number;
    };
    expect(row.auto_include_new_models).toBe(0);

    const modelRows = db.prepare('SELECT model_db_id FROM profile_models WHERE profile_id = ?').all(fastProfile.id) as Array<{
      model_db_id: number;
    }>;
    expect(modelRows).toEqual([{ model_db_id: anyModel.id }]);
  });
});
