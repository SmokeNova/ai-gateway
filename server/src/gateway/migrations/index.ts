// Gateway-owned SQLite migrations, tracked in `gateway_migrations` and run
// after upstream's `initDb()` so upstream tables and migrations remain untouched.
import type { Db } from '../../db/types.js';
import * as m001 from './001_apps_and_request_log.js';

export interface GatewayMigration {
  version: number;
  name: string;
  up(db: Db): void;
}

export const GATEWAY_MIGRATIONS: readonly GatewayMigration[] = [
  m001,
];

function ensureTrackingTable(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

export function getGatewaySchemaVersion(db: Db): number {
  const table = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gateway_migrations'",
  ).get();
  if (!table) return 0;
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM gateway_migrations').get() as { v: number };
  return row.v ?? 0;
}

export function runGatewayMigrations(db: Db): number {
  ensureTrackingTable(db);
  const applied = new Set(
    (db.prepare('SELECT version FROM gateway_migrations').all() as Array<{ version: number }>).map(r => r.version),
  );

  let latest = 0;
  for (const m of GATEWAY_MIGRATIONS) {
    if (applied.has(m.version)) {
      latest = Math.max(latest, m.version);
      continue;
    }
    const apply = db.transaction(() => {
      m.up(db);
      db.prepare('INSERT INTO gateway_migrations (version, name) VALUES (?, ?)').run(m.version, m.name);
    });
    apply();
    latest = Math.max(latest, m.version);
  }
  return latest;
}
