// Gateway database initialization at boot (runs after initDb and declarative config).
import type { Db } from '../db/types.js';
import type { GatewayRuntime } from './app.js';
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
}
