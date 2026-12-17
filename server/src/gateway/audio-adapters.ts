// Audio forwarding capability checks for upstream provider adapters and lane chains.
import type { Db } from '../db/types.js';
import { getProvider } from '../providers/index.js';
import { GoogleProvider } from '../providers/google.js';
import { OpenAICompatProvider } from '../providers/openai-compat.js';
import type { GatewayConfig } from './config.js';

export interface UnsafeAudioModel {
  laneId: string;
  chain: string;
  platform: string;
  modelId: string;
}

const AUDIO_MODEL_PATTERN = /(?:^|[-_/.:])(audio|omni|voxtral|ultravox|gemini|realtime|step-.*audio|minicpm.*o)/i;
const NON_CHAT_AUDIO_EXCLUSION = /(embedding|imagen|veo|tts|whisper)/i;

/**
 * True when the provider adapter for `platform` preserves OpenAI-style
 * `input_audio` content parts in chat completion payloads.
 */
export function adapterForwardsInputAudio(platform: string): boolean {
  if (platform === 'custom') return true;
  const provider = getProvider(platform as Parameters<typeof getProvider>[0]);
  if (!provider) return false;
  return provider instanceof GoogleProvider || provider instanceof OpenAICompatProvider;
}

/**
 * True when a model in a lane chain both supports audio input and sits behind
 * an adapter that forwards `input_audio`.
 */
export function isAudioCapableModel(platform: string, modelId: string): boolean {
  if (!adapterForwardsInputAudio(platform)) return false;
  if (NON_CHAT_AUDIO_EXCLUSION.test(modelId)) return false;
  if (platform === 'google') {
    return /gemini/i.test(modelId);
  }
  return AUDIO_MODEL_PATTERN.test(modelId);
}

/**
 * Scans gateway chat lane chains for models whose adapter drops `input_audio`.
 * Checked on audio-named lanes (`lane:*audio*` / `gw-*audio*`) and on any lane
 * that also contains an audio-capable model (where fallback could silently drop
 * audio parts).
 */
export function findAudioUnsafeModelsInChain(db: Db, config: GatewayConfig): UnsafeAudioModel[] {
  const selectChainModels = db.prepare(
    `SELECT m.platform AS platform, m.model_id AS modelId
     FROM profile_models pm
     JOIN profiles p ON p.id = pm.profile_id
     JOIN models m ON m.id = pm.model_db_id
     WHERE LOWER(p.name) = LOWER(?) AND pm.enabled = 1 AND m.enabled = 1
     ORDER BY pm.priority ASC`,
  );

  const unsafe: UnsafeAudioModel[] = [];

  for (const [laneId, lane] of Object.entries(config.lanes)) {
    if (lane.endpoint !== 'chat') continue;
    const rows = selectChainModels.all(lane.chain) as Array<{ platform: string; modelId: string }>;
    if (rows.length === 0) continue;

    const isAudioLane = /audio/i.test(laneId) || /audio/i.test(lane.chain);
    const hasAudioModel = rows.some(r => isAudioCapableModel(r.platform, r.modelId));
    if (!isAudioLane && !hasAudioModel) continue;

    for (const row of rows) {
      if (!adapterForwardsInputAudio(row.platform)) {
        unsafe.push({
          laneId,
          chain: lane.chain,
          platform: row.platform,
          modelId: row.modelId,
        });
      }
    }
  }

  return unsafe;
}
