// Automated checks for M2 deploy scripts and GitHub workflows.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEPLOY_DIR = join(ROOT, 'deploy');
const WORKFLOWS_DIR = join(ROOT, '.github', 'workflows');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('deploy shell scripts syntax', () => {
  it.each([
    'bootstrap.sh',
    'deploy.sh',
    'deploy-cmd',
    'backup-b2.sh',
  ])('passes bash -n on deploy/%s', (file) => {
    const res = spawnSync('bash', ['-n', join(DEPLOY_DIR, file)], { encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
  });
});

describe('deploy-cmd forced-command guard', () => {
  it('accepts valid deploy and rollback commands', () => {
    const dir = makeTempDir('gw-cmd-');
    const stub = join(dir, 'stub-deploy.sh');
    writeFileSync(stub, '#!/usr/bin/env bash\necho "ACTION=$1 TAG=$2"\n');
    chmodSync(stub, 0o755);

    for (const [cmd, expected] of [
      ['deploy gateway-v1.2.3', 'ACTION=deploy TAG=gateway-v1.2.3'],
      ['rollback gateway-v0.9.10', 'ACTION=rollback TAG=gateway-v0.9.10'],
    ]) {
      const res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy-cmd')], {
        env: { ...process.env, SSH_ORIGINAL_COMMAND: cmd, DEPLOY_SCRIPT: stub },
        encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toBe(expected);
    }
  });

  it.each([
    ['empty', ''],
    ['arbitrary shell injection', 'deploy gateway-v1.0.0; id'],
    ['upstream v-tag', 'deploy v0.16.38'],
    ['extra arguments', 'deploy gateway-v1.0.0 --force'],
    ['unknown action', 'shell gateway-v1.0.0'],
    ['path traversal', 'deploy gateway-v1.0.0/../x'],
  ])('rejects %s', (_label, cmd) => {
    const res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy-cmd')], {
      env: { ...process.env, SSH_ORIGINAL_COMMAND: cmd, DEPLOY_SCRIPT: '/bin/true' },
      encoding: 'utf8',
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Rejected SSH command');
  });
});

describe('deploy.sh snapshots, pruning and schema-aware rollback', () => {
  function setupMockGatewayEnv(opts: { upstreamId?: number; gatewayVer?: number; failHealthOnTag?: string } = {}) {
    const root = makeTempDir('gw-deploy-');
    const gwDir = join(root, 'srv');
    const binDir = join(root, 'bin');
    mkdirSync(join(gwDir, 'data'), { recursive: true });
    mkdirSync(join(gwDir, 'snapshots'), { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(gwDir, '.env'), 'GATEWAY_IMAGE=ghcr.io/smokenova/ai-gateway:gateway-v1.0.0\nGATEWAY_DOMAIN=localhost\n');
    writeFileSync(join(gwDir, '.current-tag'), 'gateway-v1.0.0\n');

    const dbPath = join(gwDir, 'data', 'freeapi.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE migrations (id INTEGER PRIMARY KEY); INSERT INTO migrations (id) VALUES (?);');
    db.prepare('DELETE FROM migrations').run();
    db.prepare('INSERT INTO migrations (id) VALUES (?)').run(opts.upstreamId ?? 10);
    db.exec('CREATE TABLE gateway_migrations (version INTEGER PRIMARY KEY);');
    db.prepare('INSERT INTO gateway_migrations (version) VALUES (?)').run(opts.gatewayVer ?? 1);
    db.exec('CREATE TABLE markers (v TEXT); INSERT INTO markers (v) VALUES (\'before\');');
    db.close();

    const dockerLog = join(root, 'docker.log');
    // Stub docker compose + port checks
    const dockerStub = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "${dockerLog}"
if [[ "\${1:-}" == "compose" && "\${2:-}" == "port" ]]; then
  port="\${4:-}"
  if [[ "$port" == "3001" ]]; then
    exit 1
  fi
  if [[ "$port" == "3002" ]]; then
    echo "127.0.0.1:3002"
    exit 0
  fi
fi
exit 0
`;
    writeFileSync(join(binDir, 'docker'), dockerStub);
    chmodSync(join(binDir, 'docker'), 0o755);

    const curlStub = `#!/usr/bin/env bash
set -euo pipefail
img="$(grep '^GATEWAY_IMAGE=' "${gwDir}/.env" | tail -n 1 | cut -d= -f2-)"
if [[ -n "${opts.failHealthOnTag ?? ''}" && "$img" == *":${opts.failHealthOnTag ?? ''}" ]]; then
  printf '503'
  exit 0
fi
printf '200'
`;
    writeFileSync(join(binDir, 'curl'), curlStub);
    chmodSync(join(binDir, 'curl'), 0o755);

    return { gwDir, binDir, dbPath, dockerLog };
  }

  it('creates SQLite snapshots and prunes to the 5 newest', () => {
    const { gwDir, binDir } = setupMockGatewayEnv();
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GATEWAY_DIR: gwDir,
      HEALTH_TIMEOUT_S: '3',
      SKIP_PUBLIC_CHECKS: '1',
    };

    for (let i = 1; i <= 7; i++) {
      const res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy.sh'), 'deploy', `gateway-v1.0.${i}`], {
        env, encoding: 'utf8',
      });
      expect(res.status, res.stderr).toBe(0);
      // Ensure distinct mtimes even within the same second so pruning order is deterministic
      const snap = join(gwDir, 'snapshots', `pre-gateway-v1.0.${i}.db`);
      const t = new Date(1_700_000_000_000 + i * 10_000);
      utimesSync(snap, t, t);
    }

    const snaps = readdirSync(join(gwDir, 'snapshots')).filter(f => f.startsWith('pre-') && f.endsWith('.db')).sort();
    expect(snaps).toHaveLength(5);
    expect(snaps).toEqual([
      'pre-gateway-v1.0.3.db',
      'pre-gateway-v1.0.4.db',
      'pre-gateway-v1.0.5.db',
      'pre-gateway-v1.0.6.db',
      'pre-gateway-v1.0.7.db',
    ]);
  });

  it('keeps live DB on rollback when schema is unchanged, and restores snapshot when schema changed', () => {
    const { gwDir, binDir, dbPath } = setupMockGatewayEnv({ upstreamId: 10, gatewayVer: 1 });
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GATEWAY_DIR: gwDir,
      HEALTH_TIMEOUT_S: '3',
      SKIP_PUBLIC_CHECKS: '1',
    };

    // Deploy 1.0.1 cleanly (no schema change)
    let res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy.sh'), 'deploy', 'gateway-v1.0.1'], { env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);

    // Simulate live traffic write after deploy
    let db = new Database(dbPath);
    db.prepare("UPDATE markers SET v = 'live-data'").run();
    db.close();

    // Roll back to 1.0.0 with unchanged schema -> live data must survive!
    res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy.sh'), 'rollback', 'gateway-v1.0.0'], { env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    db = new Database(dbPath);
    expect((db.prepare('SELECT v FROM markers').get() as { v: string }).v).toBe('live-data');
    db.close();

    // Now deploy 1.0.2, simulate a schema migration + data change, then roll back -> snapshot MUST be restored!
    res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy.sh'), 'deploy', 'gateway-v1.0.2'], { env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    db = new Database(dbPath);
    db.prepare('INSERT INTO gateway_migrations (version) VALUES (2)').run();
    db.prepare("UPDATE markers SET v = 'broken-migration-data'").run();
    db.close();

    res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy.sh'), 'rollback', 'gateway-v1.0.0'], { env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    db = new Database(dbPath);
    expect((db.prepare('SELECT v FROM markers').get() as { v: string }).v).toBe('live-data');
    expect((db.prepare('SELECT MAX(version) AS v FROM gateway_migrations').get() as { v: number }).v).toBe(1);
    db.close();
  });

  it('auto-rolls back when hard health check fails', () => {
    const { gwDir, binDir } = setupMockGatewayEnv({ failHealthOnTag: 'gateway-v1.0.9' });
    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH}`,
      GATEWAY_DIR: gwDir,
      HEALTH_TIMEOUT_S: '1',
      SKIP_PUBLIC_CHECKS: '1',
    };
    const res = spawnSync('bash', [join(DEPLOY_DIR, 'deploy.sh'), 'deploy', 'gateway-v1.0.9'], { env, encoding: 'utf8' });
    expect(res.status).not.toBe(0);
    expect(readFileSync(join(gwDir, '.current-tag'), 'utf8').trim()).toBe('gateway-v1.0.0');
    expect(readFileSync(join(gwDir, '.env'), 'utf8')).toContain('GATEWAY_IMAGE=ghcr.io/smokenova/ai-gateway:gateway-v1.0.0');
  });
});

describe('gateway GitHub Actions workflows', () => {
  it('defines gateway-ci, gateway-deploy (multi-arch), and gateway-upstream-sync workflows', () => {
    for (const file of ['gateway-ci.yml', 'gateway-deploy.yml', 'gateway-upstream-sync.yml']) {
      expect(existsSync(join(WORKFLOWS_DIR, file)), file).toBe(true);
    }

    const deployYml = readFileSync(join(WORKFLOWS_DIR, 'gateway-deploy.yml'), 'utf8');
    expect(deployYml).toContain('gateway-v*.*.*');
    expect(deployYml).toContain('linux/amd64');
    expect(deployYml).toContain('linux/arm64');
    expect(deployYml).toContain('ubuntu-24.04-arm');
    expect(deployYml).toContain('verify-exposure');

    const syncYml = readFileSync(join(WORKFLOWS_DIR, 'gateway-upstream-sync.yml'), 'utf8');
    expect(syncYml).toContain('https://github.com/tashfeenahmed/freellmapi.git');
    expect(syncYml).toContain('GATEWAY_SYNC_TOKEN');
    expect(syncYml).toContain('--draft');
    // Ensure upstream is fetched only, never pushed to
    expect(syncYml).not.toMatch(/git\s+push\s+upstream/);
  });

  it('has valid docker-compose.yml syntax', () => {
    const tmp = makeTempDir('gw-compose-');
    // Copy deploy config into temp dir with dummy .env so env_file resolves cleanly
    for (const f of ['docker-compose.yml', 'Caddyfile', 'gateway.config.example.json']) {
      writeFileSync(join(tmp, f), readFileSync(join(DEPLOY_DIR, f)));
    }
    writeFileSync(join(tmp, '.env'), readFileSync(join(DEPLOY_DIR, '.env.example')));
    execFileSync('docker', ['compose', '-f', join(tmp, 'docker-compose.yml'), 'config', '-q'], {
      env: { ...process.env, GATEWAY_DOMAIN: 'gw.example.com', ACME_EMAIL: 'ops@example.com' },
      stdio: 'pipe',
    });
  });
});
