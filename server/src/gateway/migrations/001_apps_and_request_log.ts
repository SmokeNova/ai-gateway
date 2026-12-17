import type { Db } from '../../db/types.js';

export const version = 1;
export const name = '001_apps_and_request_log';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gateway_app_policies (
      profile_id INTEGER PRIMARY KEY REFERENCES client_profiles(id) ON DELETE CASCADE,
      max_concurrent INTEGER,
      max_rpm INTEGER,
      max_rpd INTEGER,
      max_tpd INTEGER,
      lanes_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Intentionally no foreign key on profile_id: upstream deletes client_profiles
    -- with foreign_keys = ON, and gateway logs/analytics must survive key deletion.
    CREATE TABLE IF NOT EXISTS gateway_request_log (
      id TEXT PRIMARY KEY,
      profile_id INTEGER NOT NULL,
      lane TEXT,
      endpoint TEXT NOT NULL,
      admitted INTEGER NOT NULL DEFAULT 1,
      admitted_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      status_code INTEGER,
      outcome TEXT,
      error_code TEXT,
      latency_ms INTEGER,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_gateway_request_log_profile_admitted
      ON gateway_request_log (profile_id, admitted_at_ms);

    CREATE INDEX IF NOT EXISTS idx_gateway_request_log_lane_admitted
      ON gateway_request_log (lane, admitted_at_ms);

    CREATE INDEX IF NOT EXISTS idx_gateway_request_log_unfinished
      ON gateway_request_log (profile_id)
      WHERE admitted = 1 AND finished_at_ms IS NULL;
  `);
}
