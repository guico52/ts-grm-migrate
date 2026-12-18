import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkpoint, publishCheckpoint } from '../src/checkpoints';
import { run } from '../src/cli';
import { FileMigrationStore } from '../src/store';

describe('versioned migration workflow', () => {
  let root: string, dir: string, db: string, config: string;
  const logs: string[] = [];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'tgm-workflow-'));
    dir = path.join(root, 'migrations');
    db = path.join(root, 'app.db');
    config = path.join(root, 'config.mjs');
    await writeFile(
      config,
      `export default ${JSON.stringify({ dialect: 'sqlite', database: { file: db }, migrationsDir: dir, models: ['./tests/model/model.ts'], lockPath: path.join(root, 'lock') })}`,
    );
    logs.length = 0;
  });
  afterEach(async () => {
    await rm(root, { force: true, recursive: true });
  });
  const cli = (...args: string[]) =>
    run([...args, '--config', config], process.cwd(), {
      log: (m) => logs.push(m),
      errorLog: (m) => logs.push(m),
    });
  const verify = () => cli('verify', '--target', 'memory');
  it('reports machine-readable workflows without SQL, model source or connection details', async () => {
    const json = async (...args: string[]) => {
      logs.length = 0;
      const code = await cli(...args, '--json');
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain(db);
      expect(logs[0]).not.toMatch(/CREATE TABLE|private-value|export const|INSERT INTO/);
      const data = JSON.parse(logs[0]!);
      expect(data).toMatchObject({ command: args[0], exitCode: code, ok: code === 0 });
      return data;
    };
    expect(await json('plan', '--offline')).toMatchObject({ ok: true, risks: [] });
    const { migrationId } = await json('generate', '--draft');
    expect(migrationId).toBeTruthy();
    await appendFile(
      path.join(dir, '.drafts', migrationId, 'migration.sql'),
      "INSERT INTO AUTHOR(ID,NAME) VALUES(1,'private-value');",
    );
    expect(await json('finalize', '--id', migrationId, '--target', 'memory')).toMatchObject({
      ok: true,
      migrationId,
      replayed: 1,
    });
    expect(await json('history')).toMatchObject({ history: [{ id: migrationId, snapshot: true }] });
    expect(await json('lint')).toMatchObject({ reason: 'review_required' });
    new Database(db).close();
    const plan = path.join(root, 'plan.json');
    const result = await json('plan', '--pending', '--out', plan);
    expect(result).toMatchObject({
      reason: 'review_required',
      reviews: [{ id: migrationId, requiresReview: true }],
    });
    expect(await json('verify', '--target', 'memory', '--plan', plan)).toMatchObject({
      ok: true,
      digest: result.digest,
      verified: true,
    });
    expect(
      await json(
        'deploy',
        '--require-plan',
        `${plan}.verified.json`,
        '--accept-risk',
        result.digest,
      ),
    ).toMatchObject({ ok: true });
    expect(await json('diff')).toMatchObject({ differences: 0, appliedHead: migrationId });
    expect(await json('pull', '--tables', 'AUTHOR')).toMatchObject({
      tables: ['AUTHOR'],
      written: false,
    });
    expect(await json('generate', '--interactive')).toMatchObject({ reason: 'invalid_options' });
    expect(await json('push', '--dry-run')).toMatchObject({ statementCount: 0, dryRun: true });
    expect(await json('dev')).toMatchObject({ applied: false });
    expect(await json('create', '-n', 'manual')).toMatchObject({ ok: true });
  });
  it('replays edits before sealing a new migration and never rewrites history', async () => {
    await cli('generate', '--draft', '-n', 'init');
    const id = logs.at(-1)!;
    const file = path.join(dir, '.drafts', id, 'migration.sql');
    const original = await readFile(file, 'utf8');
    const finalize = () => cli('finalize', '--id', id, '--target', 'memory');
    const store = new FileMigrationStore(dir, 'sqlite');
    expect(await store.listFiles()).toEqual([]);
    await appendFile(file, "ATTACH DATABASE 'external' AS remote;");
    await expect(finalize()).rejects.toThrow(/ATTACH/);
    await writeFile(file, `${original}CREATE TABLE EXTRA(id integer);`);
    expect(await finalize()).toBe(1);
    expect(await store.listFiles()).toEqual([]);
    const edited = `${original}INSERT INTO AUTHOR(ID,NAME) VALUES(1,'draft');`;
    await writeFile(file, edited);
    expect(await finalize()).toBe(0);
    await expect(readFile(db)).rejects.toMatchObject({ code: 'ENOENT' });
    await writeFile(file, 'DELETE FROM AUTHOR;');
    await expect(finalize()).rejects.toThrow(/draft/);
    expect((await store.listFiles())[0]?.sql).toBe(edited);
    expect(await verify()).toBe(0);
    expect(await cli('deploy', '--strict')).toBe(0);
    const app = new Database(db);
    expect(app.prepare('select NAME from AUTHOR').get()).toEqual({ NAME: 'draft' });
    app.close();
  });
  it('rejects stale draft parents, ambiguous flags and path traversal', async () => {
    await expect(cli('generate', '--draft', '--preview')).rejects.toThrow(/draft/);
    await cli('generate', '--draft');
    const id = logs.at(-1)!;
    await writeFile(path.join(dir, '001.sql'), 'SELECT 1;');
    for (const value of [id, '../elsewhere'])
      await expect(cli('finalize', '--id', value, '--target', 'memory')).rejects.toThrow(/draft/);
  });
  it('pins replay and locked deployment to the reviewed files and applied prefix', async () => {
    const plan = path.join(root, 'plan.json');
    const verified = `${plan}.verified.json`;
    new Database(db).close();
    await cli('generate');
    expect(await cli('plan', '--pending', '--out', plan)).toBe(0);
    await expect(cli('deploy', '--require-plan', plan)).rejects.toThrow(/stale/);
    expect(await cli('verify', '--target', 'memory', '--plan', plan)).toBe(0);
    const original = await readFile(verified, 'utf8');
    await writeFile(verified, original.replace('create-table', 'unknown'));
    await expect(cli('deploy', '--require-plan', verified)).rejects.toThrow(/stale/);
    await writeFile(verified, original);
    const extra = path.join(dir, 'zzz.sql');
    await writeFile(extra, 'DELETE FROM AUTHOR;');
    await expect(cli('deploy', '--require-plan', verified)).rejects.toThrow(/stale/);
    await rm(extra);
    const app = new Database(db);
    expect(app.prepare('select name from sqlite_master').all()).toEqual([]);
    app.close();
    const attempts = await Promise.all([
      cli('deploy', '--require-plan', verified, '--json'),
      cli('deploy', '--require-plan', verified, '--json'),
    ]);
    expect(attempts.sort()).toEqual([0, 1]);
    const reports = logs.slice(-2).map((line) => JSON.parse(line));
    expect(reports.flatMap((r) => r.applied)).toHaveLength(1);
    expect(['lock_busy', 'plan_changed']).toContain(reports.find((r) => !r.ok).diagnostic);
    await expect(cli('deploy', '--require-plan', verified)).rejects.toThrow(/stale/);
  });

  it('rejects edited, reordered or missing plain SQL before any replay or deployment', async () => {
    new Database(db).close();
    await mkdir(dir);
    const one = path.join(dir, '001.sql'),
      two = path.join(dir, '002.sql');
    const a = 'SELECT 1;',
      b = 'SELECT 2;';
    await writeFile(one, a);
    await writeFile(two, b);
    const plan = path.join(root, 'review.json');
    expect(await cli('plan', '--pending', '--out', plan)).toBe(1);
    const replay = () => cli('verify', '--target', 'memory', '--plan', plan);
    await writeFile(one, 'DELETE FROM missing;');
    await expect(replay()).rejects.toThrow(/stale/);
    await writeFile(one, b);
    await writeFile(two, a);
    await expect(replay()).rejects.toThrow(/stale/);
    await rm(one);
    await expect(replay()).rejects.toThrow(/stale/);
    await expect(readFile(`${plan}.verified.json`)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('requires digest-specific approval and blocks drift before a data-only delete', async () => {
    await cli('generate');
    await cli('deploy');
    const app = new Database(db);
    app.exec("insert into AUTHOR(ID, NAME) values (1,'example')");
    await cli('create', '-n', 'cleanup');
    const sql = path.join(dir, `${logs.at(-1)!}.sql`);
    await writeFile(sql, 'DELETE FROM AUTHOR;');
    expect(await cli('verify', '--target', 'memory', '--init-snapshot')).toBe(0);
    const plan = path.join(root, 'cleanup.json');
    expect(await cli('plan', '--pending', '--out', plan)).toBe(1);
    const digest = logs.at(-1)!;
    expect(await cli('verify', '--target', 'memory', '--plan', plan)).toBe(0);
    const deploy = (...args: string[]) =>
      cli('deploy', '--require-plan', `${plan}.verified.json`, ...args);
    await expect(deploy()).rejects.toThrow(/accept-risk/);
    await expect(deploy('--accept-risk', '0'.repeat(64))).rejects.toThrow(/accept-risk/);
    app.exec('create table EXTRA(id integer)');
    await expect(deploy('--accept-risk', digest)).rejects.toThrow(/tgm diff/);
    expect(app.prepare('select ID from AUTHOR').all()).toHaveLength(1);
    app.exec('drop table EXTRA');
    expect(await deploy('--accept-risk', digest)).toBe(0);
    expect(app.prepare('select ID from AUTHOR').all()).toHaveLength(0);
    app.close();
  });
  it('reviews actual pending data SQL even when the model matches', async () => {
    await cli('generate');
    expect(await cli('lint'), logs.join(' ')).toBe(0);
    await expect(readFile(db)).rejects.toMatchObject({ code: 'ENOENT' });
    await cli('deploy');
    await cli('create', '-n', 'cleanup');
    const id = logs.at(-1)!;
    await writeFile(path.join(dir, `${id}.sql`), 'DELETE FROM AUTHOR;');
    expect(await cli('plan')).toBe(0);
    logs.length = 0;
    expect(await cli('plan', '--pending')).toBe(1);
    expect(logs.join(' ')).toContain('DELETE FROM AUTHOR;');
    expect(logs.join(' ')).not.toContain('CREATE TABLE');
    expect(logs.join(' ')).toContain('#1 data-change');
    expect(await cli('lint')).toBe(1);
    await expect(cli('plan', '--offline', '--pending')).rejects.toThrow();
    expect(await cli('deploy')).toBe(0);
    expect(await cli('plan', '--pending')).toBe(0);
  });
  it('rejects unsupported or ambiguous deploy arguments before opening the database', async () => {
    for (const args of [
      ['--preview'],
      ['--strcit'],
      ['--strict', 'false'],
      ['--', '--preview'],
      ['--config', 'other'],
    ]) {
      expect(await cli('deploy', '--json', ...args)).toBe(1);
      expect(JSON.parse(logs.at(-1)!)).toMatchObject({ reason: 'invalid_options', applied: [] });
    }
    await expect(readFile(db)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('selects pull tables before parsing unsupported objects and reports scope crossings', async () => {
    const app = new Database(db);
    app.exec(`create table TEAM(ID integer primary key, NAME text not null);
      create table PERSON(ID integer primary key, TEAM_ID integer references TEAM(ID));
      create table SPECIAL(ID integer primary key) strict;`);
    app.close();
    await expect(cli('pull', '--write')).rejects.toThrow(/--out/);
    expect(await cli('pull', '--tables', 'TEAM')).toBe(0);
    expect(logs.join(' ')).toContain('REVIEW PERSON → TEAM');
    expect(logs.join(' ')).toContain('export const Team');
    await expect(cli('pull', '--tables', 'PERSON')).rejects.toThrow(/out-of-scope/);
    await expect(cli('pull', '--tables', 'SPECIAL')).rejects.toThrow();
    expect(await cli('pull', '--tables', 'PERSON,TEAM')).toBe(0);
    expect(logs.join(' ')).toContain('prop.m2o(Team)');
  });
  it('prevents SQLite replay from opening external files', async () => {
    await mkdir(dir);
    for (const sql of [`ATTACH DATABASE '${db}' AS app;`, `vacuum /* export */ into '${db}';`]) {
      await writeFile(path.join(dir, '001.sql'), sql);
      await expect(verify()).rejects.toThrow(/ATTACH/);
      await expect(readFile(db)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
  it('refuses a path, even an empty existing file, and never replays against the application database', async () => {
    const app = new Database(db);
    await expect(cli('verify', '--target', db)).rejects.toThrow(/memory/);
    app.exec('create table sentinel(id integer);insert into sentinel values(1)');
    await expect(cli('verify')).rejects.toThrow(/memory/);
    await expect(cli('verify', '--target', db)).rejects.toThrow(/memory/);
    expect(await verify()).toBe(1);
    expect(logs.join(' ')).toContain('replay → model');
    expect(await cli('generate')).toBe(0);
    expect(await verify()).toBe(0);
    expect(await verify()).toBe(0);
    expect(app.prepare('select * from sentinel').all()).toEqual([{ id: 1 }]);
    expect(app.prepare('select name from sqlite_master').all()).toEqual([{ name: 'sentinel' }]);
    app.close();
  });
  it('generates offline, selects only applied snapshots, detects manual drift and produces a PR report', async () => {
    await cli('generate', '-n', 'init');
    await cli('generate');
    expect(await readdir(dir)).toHaveLength(1);
    await expect(readFile(db)).rejects.toMatchObject({ code: 'ENOENT' });
    new Database(db).close();
    expect(await cli('diff')).toBe(0);
    expect(await cli('deploy', '--strict')).toBe(0);
    expect(logs.join(' ')).toMatch(/Deployment took \d+ms.*_init/);
    expect(await cli('diff')).toBe(0);
    await writeFile(path.join(dir, 'zz.sql'), 'create table pending(id integer);');
    expect(await cli('diff')).toBe(0);
    const app = new Database(db);
    app.exec('alter table AUTHOR add column EXTRA text');
    app.close();
    expect(await cli('diff')).toBe(1);
    expect(await cli('history', '--markdown')).toBe(0);
    expect(logs.join(' ')).toContain('EXTRA');
    expect(logs.join(' ')).toContain('_init.tgm/snapshot.json');
  });
  it('does not generate drops or drift when a previous snapshot table leaves management', async () => {
    await cli('generate');
    await cli('deploy', '--strict');
    const scoped = path.join(root, 'scoped.mjs');
    await writeFile(
      scoped,
      "import base from './config.mjs'; export default {...base,allowDropTables:true,excludeTables:[/^book_tag_mapping$/i]}",
    );
    config = scoped;
    logs.length = 0;
    expect(await cli('generate', '--preview')).toBe(0);
    expect(logs.join(' ')).not.toMatch(/drop table/i);
    expect(await cli('plan', '--offline')).toBe(0);
    expect(logs.join(' ')).not.toMatch(/drop table/i);
    expect(await cli('diff')).toBe(0);
    expect(await verify()).toBe(0);
  });
  it('seeds snapshots for legacy SQL and baseline without rewriting the source', async () => {
    await cli('push');
    expect(await verify()).toBe(1);
    await cli('baseline');
    const file = path.join(dir, (await readdir(dir))[0]!);
    const original = await readFile(file);
    await expect(cli('generate')).rejects.toThrow(/Missing base/);
    expect(await cli('verify', '--target', 'memory', '--init-snapshot')).toBe(0);
    expect(await readFile(file)).toEqual(original);
    expect(await cli('diff')).toBe(0);
    await cli('generate', '--preview', '--from', 'root');
    expect(logs.join(' ')).toMatch(/create table/i);
    expect(await readdir(dir)).toHaveLength(2);
    await appendFile(file, '-- modified');
    await expect(verify()).rejects.toThrow(/SQL differs/);
  });
  it('distinguishes replay drift from model drift even with an internally valid checkpoint', async () => {
    await cli('generate');
    const files = await new FileMigrationStore(dir).listFiles();
    const point = checkpoint(files, 'sqlite', { tables: [] });
    await writeFile(path.join(dir, files[0]!.snapshotPath!), JSON.stringify(point));
    expect(await verify()).toBe(1);
    expect(logs.join(' ')).toContain('replay → snapshot');
    expect(logs.join(' ')).toContain('snapshot → model');
  });
  it('refuses duplicate IDs, corrupted snapshots and concurrent siblings', async () => {
    await cli('generate');
    const [head] = await new FileMigrationStore(dir).listFiles();
    const point = checkpoint([{ id: 'zz', sql: '', checksum: '', sortKey: 'zz' }], 'sqlite', {
      tables: [],
    });
    await publishCheckpoint(dir, point, '');
    await expect(cli('history')).rejects.toThrow(/Conflicting/);
    expect(await cli('generate', '--from', head!.id, '--preview')).toBe(0);
    await expect(cli('generate', '--from', head!.id)).rejects.toThrow(/preview/);
    expect(await readdir(dir)).toHaveLength(2);
    await rm(path.join(dir, 'zz.tgm'), { recursive: true });
    const source = path.join(dir, `${head!.id}.tgm`);
    const duplicate = path.join(dir, `${head!.id}.sql`);
    await copyFile(path.join(source, 'migration.sql'), duplicate);
    await expect(cli('history')).rejects.toThrow(/duplicate/);
    await rm(duplicate);
    const file = path.join(source, 'snapshot.json');
    const record = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, '{');
    await expect(cli('history')).rejects.toThrow(/Invalid snapshot/);
    new Database(db).close();
    expect(await cli('validate', '--json')).toBe(1);
    expect(JSON.parse(logs.at(-1)!)).toMatchObject({ reason: 'history_error' });
    record.snapshot.schema.tables = [];
    await writeFile(file, JSON.stringify(record));
    await expect(cli('deploy')).rejects.toThrow(/Invalid snapshot/);
  });
  it('never exposes partial pairs or overwrites existing files on failure', async () => {
    await mkdir(dir);
    const point = checkpoint([{ id: '001', sql: '', checksum: '', sortKey: '001' }], 'sqlite', {
      tables: [],
    });
    await writeFile(path.join(dir, '001.tgm'), 'protected');
    await expect(publishCheckpoint(dir, point, 'select 1')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['001.tgm']);
    expect(await readFile(path.join(dir, '001.tgm'), 'utf8')).toBe('protected');
  });
  it('records the committed prefix on a failed assertion and keeps manual recovery out of deploy', async () => {
    await cli('generate', '-n', 'first');
    await cli('create', '-n', 'manual', '--rollback');
    const id = logs.at(-1)!;
    await writeFile(
      path.join(dir, `${id}.sql`),
      '-- tgm:before select 1 as ok\n-- tgm:after select 0 as ok\ncreate table must_rollback(id integer);',
    );
    await writeFile(path.join(dir, 'rollback', `${id}.sql`), 'invalid');
    expect(await cli('deploy', '--json')).toBe(1);
    const failure = JSON.parse(logs.at(-1)!);
    expect(failure.failedAt).toBe(id);
    expect(failure.applied).toHaveLength(1);
    expect(failure.durationMs).toBeGreaterThanOrEqual(0);
    const app = new Database(db);
    expect(
      app.prepare("select name from sqlite_master where name='must_rollback'").get(),
    ).toBeUndefined();
    app.close();
    await expect(cli('deploy')).rejects.toThrow(/attempts failed/);
  });
});
