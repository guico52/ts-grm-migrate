import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { MigrateConfig } from './config.js';
import { createRuntime, DEFAULT_MIGRATIONS_DIR, offlineTools } from './runtime.js';
import { FileMigrationStore } from './store.js';
import { peerVersions } from './vendor/ts-grm.js';

export async function doctor(config: MigrateConfig, cwd: string) {
  const dialect = config.dialect ?? 'postgres';
  const zh = config.language === 'zh-CN';
  const checks: { name: string; status: 'pass' | 'fail' | 'warn'; hint?: string }[] = [];
  function add(name: string, ok: boolean, en: string, cn: string, warn = false) {
    checks.push({
      name,
      status: ok ? 'pass' : warn ? 'warn' : 'fail',
      ...(!ok ? { hint: zh ? cn : en } : {}),
    });
  }
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  add(
    'node',
    major > 24 || (major === 24 && minor >= 11),
    'Install Node >=24.11',
    '安装 Node >=24.11',
  );
  const peers = peerVersions();
  add(
    'peers',
    peers.core === peers.sql && /^0\.0\.(9|1[0-4])$/.test(peers.core),
    'Align core and sql (0.0.9–0.0.14)',
    '统一 core 和 sql 版本（0.0.9–0.0.14）',
  );
  const driver = {
    postgres: 'pg',
    sqlite: 'better-sqlite3',
    mysql: 'mysql2',
    oracle: 'oracledb',
    mssql: 'mssql',
  }[dialect];
  let installed = false;
  try {
    import.meta.resolve(driver);
    installed = true;
  } catch {}
  add('driver', installed, `Install ${driver}`, `安装 ${driver}`);
  const model = await Promise.resolve()
    .then(() => offlineTools(config, cwd).targetSchema())
    .catch(() => null);
  add('models', !!model, 'Check model paths and metadata', '核对模型路径和元数据');
  const store = new FileMigrationStore(
    path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR),
    dialect,
  );
  const history = await store.loadHistory().catch(() => null);
  add('files', !!history, 'Check migration IDs and checksums', '核对迁移 ID 和摘要');
  const head = history?.files.at(-1);
  if (head)
    add(
      'snapshot',
      !!history?.points.has(head.id),
      'Replay with verify --init-snapshot',
      '使用 verify --init-snapshot 重放',
      true,
    );
  let pending: number | undefined;
  const runtime = await createRuntime(config, cwd, { readOnly: true }).catch(() => null);
  try {
    const schema = await runtime?.introspector.introspect().catch(() => null);
    add('database', !!schema, 'Check connection and catalog read access', '检查连接和目录读取权限');
    if (runtime && history) {
      const result = await runtime.migrator.validate(history.files).catch(() => null);
      pending = result?.pending.length;
      add(
        'history',
        !!result,
        'Inspect tgm status and validate',
        '运行 tgm status 和 validate 核查历史',
      );
    }
  } finally {
    await runtime?.close();
  }
  if (dialect !== 'sqlite') {
    const available = await Promise.any(
      ['docker', 'podman'].map((bin) => promisify(execFile)(bin, ['info'], { timeout: 5000 })),
    ).then(
      () => true,
      () => false,
    );
    add(
      'containers',
      available,
      'Start Docker or Podman to replay',
      '隔离重放需启动 Docker 或 Podman',
      true,
    );
  }
  return { checks, node: process.versions.node, peers, driver, pending };
}
