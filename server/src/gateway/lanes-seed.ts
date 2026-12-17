// Idempotent boot-time seeder for gateway `gw-*` routing profiles.
// Ensures each configured chat lane has a matching upstream profile row with
// `auto_include_new_models = 0` so catalog discovery never injects arbitrary
// models into operator-curated gateway lane chains.
import type { Db } from '../db/types.js';
import type { GatewayConfig } from './config.js';

export interface SeedLanesResult {
  created: string[];
  existing: string[];
  forcedOff: string[];
  emptyChains: string[];
}

export function seedGatewayLanes(db: Db, config: GatewayConfig): SeedLanesResult {
  const created: string[] = [];
  const existing: string[] = [];
  const forcedOff: string[] = [];
  const emptyChains: string[] = [];

  const uniqueChains: string[] = [];
  const seen = new Set<string>();
  for (const lane of Object.values(config.lanes)) {
    if (lane.endpoint !== 'chat') continue;
    if (seen.has(lane.chain)) continue;
    seen.add(lane.chain);
    uniqueChains.push(lane.chain);
  }

  if (uniqueChains.length === 0) {
    return { created, existing, forcedOff, emptyChains };
  }

  const selectProfile = db.prepare(
    'SELECT id, name, auto_include_new_models FROM profiles WHERE LOWER(name) = LOWER(?) LIMIT 1',
  );
  const maxSortRow = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS max_sort FROM profiles');
  const insertProfile = db.prepare(
    `INSERT INTO profiles (name, emoji, color, type, is_favorite, sort_order, auto_include_new_models)
     VALUES (?, '', '#6366f1', 'custom', 0, ?, 0)`,
  );
  const disableAutoInclude = db.prepare(
    'UPDATE profiles SET auto_include_new_models = 0 WHERE id = ?',
  );
  const countEnabledModels = db.prepare(
    `SELECT COUNT(*) AS cnt
     FROM profile_models pm
     JOIN models m ON m.id = pm.model_db_id
     WHERE pm.profile_id = ? AND pm.enabled = 1 AND m.enabled = 1`,
  );

  db.transaction(() => {
    let sortOrder = Number((maxSortRow.get() as { max_sort?: number } | undefined)?.max_sort ?? 0);

    for (const chainName of uniqueChains) {
      const row = selectProfile.get(chainName) as
        | { id: number; name: string; auto_include_new_models: number }
        | undefined;

      let profileId: number;
      if (!row) {
        sortOrder += 1;
        const info = insertProfile.run(chainName, sortOrder);
        profileId = Number(info.lastInsertRowid);
        created.push(chainName);
      } else {
        profileId = row.id;
        existing.push(chainName);
        if (row.auto_include_new_models !== 0) {
          disableAutoInclude.run(profileId);
          forcedOff.push(chainName);
        }
      }

      const countRow = countEnabledModels.get(profileId) as { cnt?: number } | undefined;
      if (!countRow || (countRow.cnt ?? 0) === 0) {
        emptyChains.push(chainName);
      }
    }
  })();

  return { created, existing, forcedOff, emptyChains };
}
