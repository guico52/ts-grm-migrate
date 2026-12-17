/**
 * CLI 端到端测试（SQLite）—— 不需要任何外部服务。
 *
 * 模拟「用户项目」：临时目录放配置与迁移目录，`models` 指向本仓库的测试模型，
 * 然后真的调用 `run()` 走完 dev / status / deploy / push。
 * 每一轮都用一个新的库文件（`:memory:` 不行 —— 每次装配都会开一个新内存库）。
 */

import { appendFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli';

/** 模型相对 CWD 解析，因此 CWD 固定为仓库根 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('CLI 端到端（SQLite）', () => {
  let dir: string;
  let dbFile: string;
  let configPath: string;
  const logs: Array<string> = [];
  const errors: Array<string> = [];

  const runCli = (argv: ReadonlyArray<string>): Promise<number> =>
    run(argv, REPO_ROOT, {
      log: (m) => logs.push(m),
      errorLog: (m) => errors.push(m),
    });

  const writeConfig = async (
    language?: 'en' | 'zh-CN',
    excludeTables = ['leg*'],
    allowDropTables?: boolean,
  ): Promise<void> => {
    await writeFile(
      configPath,
      `export default ${JSON.stringify(
        {
          dialect: 'sqlite',
          excludeTables,
          allowDropTables,
          ...(language != null ? { language } : {}),
          database: { file: dbFile },
          models: ['./tests/model/model.ts'],
          migrationsDir: path.join(dir, 'migrations'),
          lockPath: path.join(dir, 'migrate.lock'),
        },
        null,
        2,
      )};\n`,
      'utf8',
    );
  };

  /** 直连库文件看真实结构（绕过 migrate，独立验证） */
  const tables = (): Array<string> => {
    const db = new Database(dbFile);
    try {
      const rows = db
        .prepare(
          `select name from sqlite_master
           where type = 'table' and name not like 'sqlite_%' and name <> '_migrations'
           order by name`,
        )
        .all() as Array<{ name: string }>;
      return rows.map((r) => r.name);
    } finally {
      db.close();
    }
  };

  beforeEach(async () => {
    logs.length = 0;
    errors.length = 0;
    dir = await mkdtemp(path.join(tmpdir(), 'tsgrm-sqlite-e2e-'));
    dbFile = path.join(dir, 'app.db');
    configPath = path.join(dir, 'ts-grm-migrate.config.ts');
    await writeConfig();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it.each([undefined, false])(
    'allowDropTables=%s 跳过自动删表，check/push 继续报告差异，force 不覆盖配置',
    async (setting) => {
      await writeConfig(undefined, ['leg*'], setting);
      expect(await runCli(['push', '--config', configPath])).toBe(0);
      const db = new Database(dbFile);
      db.exec('create table archive(id integer primary key); insert into archive values(7)');
      db.close();
      logs.length = 0;
      expect(await runCli(['dev', '--create-only', '--config', configPath])).toBe(0);
      expect(logs.join('\n')).not.toContain('is up to date');
      expect(errors.join('\n')).toContain('archive');
      expect(await runCli(['check', '--config', configPath])).toBe(1);
      expect(await runCli(['push', '--force', '--config', configPath])).toBe(1);
      const kept = new Database(dbFile);
      try {
        expect(kept.prepare('select * from archive').all()).toEqual([{ id: 7 }]);
      } finally {
        kept.close();
      }
    },
  );

  it('allowDropTables=true 时 push 生成删表并要求确认，--force 才执行', async () => {
    // 配置由 `import()` 加载并会被 ESM 缓存，覆盖同一路径不会生效；
    // 该用例从一开始就使用独立文件名（与 PostgreSQL 端到端用例同理）。
    const dropConfigPath = path.join(dir, 'drop.config.ts');
    await writeFile(
      dropConfigPath,
      `export default ${JSON.stringify(
        {
          dialect: 'sqlite',
          excludeTables: [],
          allowDropTables: true,
          database: { file: dbFile },
          models: ['./tests/model/model.ts'],
          migrationsDir: path.join(dir, 'migrations'),
          lockPath: path.join(dir, 'migrate.lock'),
        },
        null,
        2,
      )};\n`,
      'utf8',
    );
    expect(await runCli(['push', '--config', dropConfigPath])).toBe(0);

    const db = new Database(dbFile);
    db.exec('create table temp_extra (x integer)');
    db.close();

    logs.length = 0;
    errors.length = 0;
    expect(await runCli(['push', '--config', dropConfigPath])).toBe(1);
    expect(errors.join('\n')).toContain('Drop table temp_extra');
    expect(tables()).toContain('temp_extra');

    expect(await runCli(['push', '--force', '--config', dropConfigPath])).toBe(0);
    expect(tables()).not.toContain('temp_extra');
  });

  it('真实模型中的排除表不报错，也不会创建，受管理表可正常接管', async () => {
    await writeConfig(undefined, ['BOOK', 'book_tag_*']);
    expect(await runCli(['push', '--config', configPath])).toBe(0);
    expect(tables()).toEqual(['AUTHOR', 'TAG']);
    expect(await runCli(['check', '--config', configPath])).toBe(0);
    expect(await runCli(['baseline', '--config', configPath])).toBe(0);
    expect(await runCli(['deploy', '--config', configPath])).toBe(0);
    expect(tables()).toEqual(['AUTHOR', 'TAG']);
  });

  it('baseline CLI 接管存量表，记录历史并保持忽略表和数据', async () => {
    expect(await runCli(['push', '--config', configPath])).toBe(0);
    const db = new Database(dbFile);
    db.exec('create table legacy(id integer primary key) strict; insert into legacy values(7)');
    db.close();
    logs.length = 0;
    expect(
      await runCli(['baseline', '-n', 'adopt', '--lang', 'zh-CN', '--config', configPath]),
    ).toBe(0);
    expect(logs.join('\n')).toContain('业务表未修改');
    expect((await readdir(path.join(dir, 'migrations')))[0]).toMatch(/_adopt.sql$/);
    expect(await runCli(['check', '--config', configPath])).toBe(0);
    expect(await runCli(['deploy', '--config', configPath])).toBe(0);
    const adopted = new Database(dbFile);
    try {
      expect(adopted.prepare('select * from legacy').all()).toEqual([{ id: 7 }]);
      expect(adopted.prepare('select failed from _migrations').all()).toEqual([{ failed: 0 }]);
    } finally {
      adopted.close();
    }
  });

  it('dev：生成并应用迁移，表真的建出来', async () => {
    const code = await runCli(['dev', '-n', 'init', '--config', configPath]);

    expect(code).toBe(0);
    expect(logs.join('\n')).toMatch(/Generated and applied migration \d{17}_init/);
    expect(logs).toHaveLength(1);
    expect(logs.join('\n')).not.toContain('Executing SQL');
    expect(tables()).toEqual(['AUTHOR', 'BOOK', 'TAG', 'book_tag_mapping']);
  });

  it('dev 幂等：模型没变时不产生新迁移', async () => {
    await runCli(['dev', '--config', configPath]);
    logs.length = 0;

    const code = await runCli(['dev', '--config', configPath]);

    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('is up to date; no migration needed.');
  });

  it('create-only writes a pending file without applying SQL or creating history', async () => {
    expect(await runCli(['dev', '--create-only', '-n', 'review', '--config', configPath])).toBe(0);
    expect(logs.join('\n')).toContain('Generated migration');
    expect(tables()).toEqual([]);
    const db = new Database(dbFile);
    expect(db.prepare("select name from sqlite_master where name='_migrations'").all()).toEqual([]);
    db.close();
    const migrations = path.join(dir, 'migrations');
    const files = await readdir(migrations);
    expect(files).toHaveLength(1);
    await appendFile(
      path.join(migrations, files[0]!),
      '\ncreate index "reviewed_index" on "AUTHOR" ("ID");\n',
    );
    await expect(runCli(['dev', '--config', configPath])).rejects.toThrow(/Pending migrations/);
    expect(await runCli(['deploy', '--config', configPath])).toBe(0);
    expect(tables()).toEqual(['AUTHOR', 'BOOK', 'TAG', 'book_tag_mapping']);
    expect(await runCli(['check', '--config', configPath])).toBe(0);
    const applied = new Database(dbFile);
    try {
      expect(
        applied.prepare("select name from sqlite_master where name='reviewed_index'").all(),
      ).toHaveLength(1);
    } finally {
      applied.close();
    }
  });

  it('check reports drift without writing; independent unique indexes survive push', async () => {
    await runCli(['dev', '--config', configPath]);
    const db = new Database(dbFile);
    try {
      const history = db.prepare('select * from _migrations').all();
      db.exec(
        'create unique index "manual_unique" on "AUTHOR" ("ID"); alter table "AUTHOR" add column "LEGACY" text',
      );
      expect(await runCli(['check', '--config', configPath])).toBe(1);
      expect(errors.join('\n')).toContain('LEGACY');
      expect(db.prepare('pragma table_info("AUTHOR")').all()).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'LEGACY' })]),
      );
      expect(db.prepare('select * from _migrations').all()).toEqual(history);
      db.exec('alter table "AUTHOR" drop column "LEGACY"');
      expect(await runCli(['check', '--config', configPath])).toBe(0);
      expect(await runCli(['push', '--config', configPath])).toBe(0);
      expect(
        db.prepare("select name from sqlite_master where name='manual_unique'").all(),
      ).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('check does not create a missing SQLite file', async () => {
    await expect(runCli(['check', '--config', configPath])).rejects.toThrow(
      /unable to open database/,
    );
    expect(await readdir(dir)).toEqual(['ts-grm-migrate.config.ts']);
  });

  it('validate allows pending files and strict status rejects them without loading models or writing history', async () => {
    const config = path.join(dir, 'readonly.mjs');
    await writeFile(
      config,
      `export default ${JSON.stringify({
        dialect: 'sqlite',
        database: { file: dbFile },
        models: ['./missing-model.ts'],
        migrationsDir: path.join(dir, 'migrations'),
      })};`,
    );
    await expect(runCli(['validate', '--config', config])).rejects.toThrow();
    await runCli(['dev', '--create-only', '--config', configPath]);
    expect(await runCli(['validate', '--config', config])).toBe(0);
    expect(logs.join('\n')).toContain('Pending: 1');
    expect(await runCli(['status', '--strict', '--config', config])).toBe(1);
    expect(await runCli(['status', '--config', config])).toBe(0);
    const db = new Database(dbFile);
    expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([]);
    db.close();
    expect(await runCli(['deploy', '--strict', '--config', configPath])).toBe(0);
    expect(await runCli(['status', '--strict', '--config', config])).toBe(0);
    const migrations = path.join(dir, 'migrations');
    await appendFile(path.join(migrations, (await readdir(migrations))[0]!), '\n-- edited');
    for (const args of [['validate'], ['status', '--strict']]) {
      await expect(runCli([...args, '--config', config])).rejects.toThrow(/checksum mismatch/);
    }
  });

  it('strict deploy reports committed IDs and fails on drift even with nothing pending', async () => {
    expect(await runCli(['deploy', '--strict', '--config', configPath])).toBe(1);
    expect(errors.join('\n')).toContain('No new migrations committed');
    await runCli(['dev', '--create-only', '--config', configPath]);
    const migrations = path.join(dir, 'migrations');
    const file = (await readdir(migrations))[0]!;
    await appendFile(path.join(migrations, file), '\ncreate table unexpected(id integer);');
    expect(await runCli(['deploy', '--strict', '--config', configPath])).toBe(1);
    expect(errors.join('\n')).toContain(`Already committed: ${file.slice(0, -4)}`);
    expect(await runCli(['status', '--strict', '--config', configPath])).toBe(0);
    expect(await runCli(['deploy', '--config', configPath])).toBe(0);
    expect(await runCli(['validate', '--strict', '--config', configPath])).toBe(1);
    expect(await runCli(['deploy', '--strict=false', '--config', configPath])).toBe(1);
  });

  it('emits a single JSON record for CI, with no SQL or raw driver diagnostics', async () => {
    async function json(args: string[], exitCode: number, reason: string | null) {
      logs.length = 0;
      errors.length = 0;
      expect(await runCli([...args, '--json', '--config', configPath])).toBe(exitCode);
      expect(errors).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain(dir);
      const data = JSON.parse(logs[0]!);
      expect(data).toMatchObject({ exitCode, ok: exitCode === 0, reason });
      return data;
    }
    await json(['validate'], 1, 'execution_error');
    await json(['deploy', '--detail'], 1, 'invalid_options');
    await runCli(['dev', '--create-only', '--config', configPath]);
    const { pending } = await json(['validate'], 0, null);
    expect(pending).toHaveLength(1);
    expect((await json(['status', '--strict'], 1, 'pending')).pending).toEqual(pending);
    expect((await json(['check'], 1, 'drift')).drift.length).toBeGreaterThan(0);
    expect((await json(['deploy', '--strict'], 0, null)).applied).toEqual(pending);
    await json(['check'], 0, null);
    await appendFile(path.join(dir, 'migrations', `${pending[0]}.sql`), '\n-- edited');
    expect((await json(['validate'], 1, 'history_error')).diagnostic).toBe('migrator_4');
  });

  it('status：汇报已应用与待应用', async () => {
    await runCli(['dev', '--config', configPath]);
    logs.length = 0;

    const code = await runCli(['status', '--config', configPath]);

    expect(code).toBe(0);
    expect(logs.join('\n')).toMatch(/Applied:/);
  });

  it('deploy：从空库按序应用迁移', async () => {
    // 先在一个库里生成迁移文件，再用新的空库 deploy
    await runCli(['dev', '--config', configPath]);
    await rm(dbFile, { force: true });
    logs.length = 0;

    const code = await runCli(['deploy', '--config', configPath]);

    expect(code).toBe(0);
    expect(tables()).toEqual(['AUTHOR', 'BOOK', 'TAG', 'book_tag_mapping']);
  });

  it('push：直接同步，不写迁移文件', async () => {
    const code = await runCli(['push', '--config', configPath]);

    expect(code).toBe(0);
    expect(tables()).toEqual(['AUTHOR', 'BOOK', 'TAG', 'book_tag_mapping']);
  });

  it('--detail 显示 SQL 和锁信息，--lang zh-CN 显示中文结果', async () => {
    const code = await runCli(['dev', '--detail', '--lang', 'zh-CN', '--config', configPath]);
    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('执行 SQL:');
    expect(logs.join('\n')).toContain('已获取进程锁');
    expect(logs.join('\n')).toContain('已获取数据库锁');
    expect(logs.join('\n')).toContain('已在 sqlite');
  });

  it('配置语言作为项目默认值，--lang 只覆盖本次命令', async () => {
    await writeConfig('zh-CN');
    expect(await runCli(['dev', '--config', configPath])).toBe(0);
    expect(logs.join('\n')).toContain('已在 sqlite');

    logs.length = 0;
    expect(await runCli(['status', '--config', configPath])).toBe(0);
    expect(logs.join('\n')).toContain('已应用：');

    logs.length = 0;
    expect(await runCli(['status', '--lang', 'en', '--config', configPath])).toBe(0);
    expect(logs.join('\n')).toContain('Applied:');

    logs.length = 0;
    expect(await runCli(['--help', '--config', configPath])).toBe(0);
    expect(logs.join('\n')).toContain('Usage:');
  });
  it('push --dry-run previews SQL without creating history or changing database bytes', async () => {
    await writeConfig(undefined, ['leg*'], true);
    const { readFile } = await import('node:fs/promises');
    const db = new Database(dbFile);
    db.exec('create table temp_extra(x integer)');
    db.close();
    const before = await readFile(dbFile);
    const code = await runCli(['push', '--dry-run', '--config', configPath]);
    expect(code).toBe(0);
    expect(logs.join('\n')).toContain('drop table "temp_extra"');
    expect(await readFile(dbFile)).toEqual(before);
  });

  it('push refuses pending migrations instead of bypassing deploy', async () => {
    await runCli(['dev', '--create-only', '--config', configPath]);
    await expect(runCli(['push', '--force', '--config', configPath])).rejects.toThrow(
      /Pending migrations/,
    );
  });
});
