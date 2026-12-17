// Gateway database initialization at boot (runs after initDb and declarative config).
import type { Db } from '../db/types.js';
import type { GatewayRuntime } from './app.js';
import { findAudioUnsafeModelsInChain } from './audio-adapters.js';
import { seedGatewayLanes } from './lanes-seed.js';
import { runGatewayMigrations } from './migrations/index.js';
import { syncAppPoliciesFromConfig } from './policies.js';
import { markInterruptedRequests } from './request-log.js';

export function initGatewayRuntime(db: Db, runtime: GatewayRuntime): void {
  runGatewayMigrations(db);
  const interrupted = markInterruptedRequests(db);
  if (interrupted > 0) {
    console.log(`[gateway] marked ${interrupted} interrupted in-flight request${interrupted === 1 ? '' : 's'} from previous run`);
  }
  syncAppPoliciesFromConfig(db, runtime.config);

  const seed = seedGatewayLanes(db, runtime.config);
  if (seed.created.length > 0) {
    console.log(`[gateway] created lane profile(s): ${seed.created.join(', ')}`);
  }
  if (seed.forcedOff.length > 0) {
    console.warn(`[gateway] disabled auto_include_new_models on gateway profile(s): ${seed.forcedOff.join(', ')}`);
  }
  if (seed.emptyChains.length > 0) {
    console.warn(`[gateway] gateway profile(s) have no enabled models: ${seed.emptyChains.join(', ')}`);
  }

  for (const unsafe of findAudioUnsafeModelsInChain(db, runtime.config)) {
    console.warn(
      `[gateway] lane "${unsafe.laneId}" (${unsafe.chain}) includes ${unsafe.platform}/${unsafe.modelId}, whose adapter drops input_audio`,
    );
  }
}
