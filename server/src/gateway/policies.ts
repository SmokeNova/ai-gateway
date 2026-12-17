// Per-app policy storage and boot-time config sync.
import type { Db } from '../db/types.js';
import type { AppPolicy, GatewayConfig } from './config.js';

interface StoredPolicyRow {
  profile_id: number;
  max_concurrent: number | null;
  max_rpm: number | null;
  max_rpd: number | null;
  max_tpd: number | null;
  lanes_json: string;
  updated_at: string;
}

export interface PolicyUpdateInput {
  lanes: string[];
  max_concurrent?: number | null;
  max_rpm?: number | null;
  max_rpd?: number | null;
  max_tpd?: number | null;
}

export type EffectivePolicy =
  | { policy: AppPolicy; source: 'db' }
  | { policy: AppPolicy; source: 'config' };

function hasPolicyTable(db: Db): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_app_policies'").get(),
  );
}

function rowToPolicy(row: StoredPolicyRow, config?: GatewayConfig): AppPolicy {
  let lanes: string[] = [];
  try {
    const parsed = JSON.parse(row.lanes_json);
    if (Array.isArray(parsed)) {
      lanes = parsed.filter((id): id is string =>
        typeof id === 'string' && (!config || Object.prototype.hasOwnProperty.call(config.lanes, id)),
      );
    }
  } catch {
    lanes = [];
  }
  const policy: AppPolicy = { lanes };
  if (row.max_concurrent != null) policy.max_concurrent = row.max_concurrent;
  if (row.max_rpm != null) policy.max_rpm = row.max_rpm;
  if (row.max_rpd != null) policy.max_rpd = row.max_rpd;
  if (row.max_tpd != null) policy.max_tpd = row.max_tpd;
  return policy;
}

export function upsertAppPolicy(db: Db, profileId: number, input: PolicyUpdateInput): void {
  db.prepare(`
    INSERT INTO gateway_app_policies (profile_id, max_concurrent, max_rpm, max_rpd, max_tpd, lanes_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(profile_id) DO UPDATE SET
      max_concurrent = excluded.max_concurrent,
      max_rpm = excluded.max_rpm,
      max_rpd = excluded.max_rpd,
      max_tpd = excluded.max_tpd,
      lanes_json = excluded.lanes_json,
      updated_at = datetime('now')
  `).run(
    profileId,
    input.max_concurrent ?? null,
    input.max_rpm ?? null,
    input.max_rpd ?? null,
    input.max_tpd ?? null,
    JSON.stringify(input.lanes),
  );
}

export function getStoredAppPolicy(db: Db, profileId: number, config?: GatewayConfig): (AppPolicy & { updated_at: string }) | null {
  if (!hasPolicyTable(db)) return null;
  const row = db.prepare(`
    SELECT profile_id, max_concurrent, max_rpm, max_rpd, max_tpd, lanes_json, updated_at
    FROM gateway_app_policies
    WHERE profile_id = ?
  `).get(profileId) as StoredPolicyRow | undefined;
  if (!row) return null;
  return { ...rowToPolicy(row, config), updated_at: row.updated_at };
}

/** Idempotently apply `gateway.config.json` app policies into `gateway_app_policies` at boot. */
export function syncAppPoliciesFromConfig(db: Db, config: GatewayConfig): void {
  if (!hasPolicyTable(db)) return;
  const findByName = db.prepare('SELECT id FROM client_profiles WHERE name = ? AND enabled = 1');

  db.transaction(() => {
    for (const [appName, appPolicy] of Object.entries(config.apps)) {
      const matches = findByName.all(appName) as Array<{ id: number }>;
      // Only bind unambiguously when exactly one enabled profile has this name.
      if (matches.length !== 1) continue;
      upsertAppPolicy(db, matches[0].id, appPolicy);
    }
  })();
}

/** Resolve the policy for an authenticated profile: DB override/stored row wins, else config.apps. */
export function getEffectivePolicy(
  db: Db,
  profileId: number,
  profileName: string,
  config: GatewayConfig,
): EffectivePolicy | null {
  const stored = getStoredAppPolicy(db, profileId, config);
  if (stored) {
    const policy: AppPolicy = { lanes: stored.lanes };
    if (stored.max_concurrent != null) policy.max_concurrent = stored.max_concurrent;
    if (stored.max_rpm != null) policy.max_rpm = stored.max_rpm;
    if (stored.max_rpd != null) policy.max_rpd = stored.max_rpd;
    if (stored.max_tpd != null) policy.max_tpd = stored.max_tpd;
    return { policy, source: 'db' };
  }
  if (Object.prototype.hasOwnProperty.call(config.apps, profileName)) {
    return { policy: config.apps[profileName], source: 'config' };
  }
  return null;
}
