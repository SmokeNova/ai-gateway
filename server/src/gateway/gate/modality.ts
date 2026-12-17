// Pre-admission multimodal check for gateway lanes.
// Rejects image/audio payloads with 422 `no_capable_model` when the resolved
// lane has no enabled model capable of handling all requested input modalities.
import type { Db } from '../../db/types.js';
import type { Lane } from '../config.js';
import { isAudioCapableModel } from '../audio-adapters.js';

export interface InputModalities {
  image: boolean;
  audio: boolean;
}

export type ModalityCheckResult =
  | { ok: true }
  | { ok: false; status: 422; code: 'no_capable_model'; message: string };

export function detectInputModalities(body: Record<string, unknown>): InputModalities {
  let image = false;
  let audio = false;

  const messages = body.messages;
  if (!Array.isArray(messages)) {
    return { image, audio };
  }

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;

    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const type = (part as { type?: unknown }).type;
      if (type === 'image_url' || type === 'image' || type === 'input_image') {
        image = true;
      } else if (type === 'input_audio' || type === 'audio' || type === 'audio_url') {
        audio = true;
      }
      if (image && audio) return { image, audio };
    }
  }

  return { image, audio };
}

export function checkLaneModalities(
  db: Db,
  laneId: string,
  lane: Lane,
  body: Record<string, unknown>,
): ModalityCheckResult {
  const modalities = detectInputModalities(body);
  if (!modalities.image && !modalities.audio) {
    return { ok: true };
  }

  const needed: string[] = [];
  if (modalities.image) needed.push('image');
  if (modalities.audio) needed.push('audio');

  if (lane.endpoint !== 'chat') {
    return {
      ok: false,
      status: 422,
      code: 'no_capable_model',
      message: `Lane "${laneId}" has no enabled model supporting ${needed.join('+')} input`,
    };
  }

  const rows = db.prepare(
    `SELECT m.platform AS platform, m.model_id AS modelId, m.supports_vision AS supportsVision
     FROM profile_models pm
     JOIN profiles p ON p.id = pm.profile_id
     JOIN models m ON m.id = pm.model_db_id
     WHERE LOWER(p.name) = LOWER(?) AND pm.enabled = 1 AND m.enabled = 1
     ORDER BY pm.priority ASC`,
  ).all(lane.chain) as Array<{ platform: string; modelId: string; supportsVision: number }>;

  const hasCapable = rows.some((row) => {
    if (modalities.image && row.supportsVision !== 1) return false;
    if (modalities.audio && !isAudioCapableModel(row.platform, row.modelId)) return false;
    return true;
  });

  if (!hasCapable) {
    return {
      ok: false,
      status: 422,
      code: 'no_capable_model',
      message: `Lane "${laneId}" has no enabled model supporting ${needed.join('+')} input`,
    };
  }

  return { ok: true };
}
