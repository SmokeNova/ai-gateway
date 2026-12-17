// Tests for audio adapter forwarding checks and unsafe-chain detection.
import { describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import {
  adapterForwardsInputAudio,
  findAudioUnsafeModelsInChain,
  isAudioCapableModel,
} from '../../gateway/audio-adapters.js';
import { parseGatewayConfig } from '../../gateway/config.js';
import { seedGatewayLanes } from '../../gateway/lanes-seed.js';

function ensureModel(platform: string, modelId: string): number {
  const db = getDb();
  const existing = db.prepare(
    'SELECT id FROM models WHERE platform = ? AND model_id = ? LIMIT 1',
  ).get(platform, modelId) as { id: number } | undefined;
  if (existing) {
    db.prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(existing.id);
    return existing.id;
  }
  const info = db.prepare(
    `INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, supports_vision, enabled)
     VALUES (?, ?, ?, 5, 5, 1, 1)`,
  ).run(platform, modelId, modelId);
  return Number(info.lastInsertRowid);
}

function attachModel(chainName: string, modelDbId: number, priority: number): void {
  const db = getDb();
  const prof = db.prepare('SELECT id FROM profiles WHERE name = ?').get(chainName) as { id: number };
  db.prepare(
    'INSERT OR REPLACE INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)',
  ).run(prof.id, modelDbId, priority);
}

describe('audio adapter checks', () => {
  it('identifies adapters that preserve input_audio vs adapters that drop it', () => {
    expect(adapterForwardsInputAudio('google')).toBe(true);
    expect(adapterForwardsInputAudio('groq')).toBe(true);
    expect(adapterForwardsInputAudio('openrouter')).toBe(true);
    expect(adapterForwardsInputAudio('mistral')).toBe(true);
    expect(adapterForwardsInputAudio('custom')).toBe(true);

    expect(adapterForwardsInputAudio('cohere')).toBe(false);
    expect(adapterForwardsInputAudio('cloudflare')).toBe(false);
    expect(adapterForwardsInputAudio('aclide')).toBe(false);
    expect(adapterForwardsInputAudio('nonexistent')).toBe(false);
  });

  it('recognizes audio-capable models only behind safe adapters', () => {
    expect(isAudioCapableModel('google', 'gemini-2.5-flash')).toBe(true);
    expect(isAudioCapableModel('google', 'gemini-embedding-001')).toBe(false);
    expect(isAudioCapableModel('openrouter', 'google/gemini-2.5-flash')).toBe(true);
    expect(isAudioCapableModel('openrouter', 'qwen/qwen2.5-omni-7b')).toBe(true);
    expect(isAudioCapableModel('groq', 'llama-3.1-8b-instant')).toBe(false);
    expect(isAudioCapableModel('cohere', 'command-a-audio-mock')).toBe(false);
  });

  it('flags non-forwarding adapters in audio lanes or mixed audio chains', () => {
    process.env.ENCRYPTION_KEY ??= '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    const config = parseGatewayConfig({
      lanes: {
        'lane:audio': { endpoint: 'chat', chain: 'gw-audio' },
        'lane:fast': { endpoint: 'chat', chain: 'gw-fast' },
      },
      apps: {
        app1: { lanes: ['lane:audio', 'lane:fast'], max_rpm: 20, max_rpd: 200, max_concurrent: 2 },
      },
    });
    seedGatewayLanes(db, config);

    const geminiId = ensureModel('google', 'gemini-2.5-flash');
    const cohereId = ensureModel('cohere', 'command-a-03-2025');
    const groqId = ensureModel('groq', 'llama-3.1-8b-instant');

    // Safe audio model + unsafe Cohere fallback inside gw-audio
    attachModel('gw-audio', geminiId, 1);
    attachModel('gw-audio', cohereId, 2);

    // Pure-text gw-fast can include Cohere without causing false audio warnings
    attachModel('gw-fast', groqId, 1);
    attachModel('gw-fast', cohereId, 2);

    expect(findAudioUnsafeModelsInChain(db, config)).toEqual([
      {
        laneId: 'lane:audio',
        chain: 'gw-audio',
        platform: 'cohere',
        modelId: 'command-a-03-2025',
      },
    ]);

    // Removing the unsafe Cohere row leaves zero unsafe models
    db.prepare(
      `DELETE FROM profile_models WHERE profile_id = (SELECT id FROM profiles WHERE name = 'gw-audio') AND model_db_id = ?`,
    ).run(cohereId);
    expect(findAudioUnsafeModelsInChain(db, config)).toEqual([]);
  });
});
