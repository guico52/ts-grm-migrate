import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { run } from '../src/cli';

let root: string, dir: string, config: string, db: Database.Database;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tgm-ops-'));
  dir = path.join(root, 'migrations');
  await mkdir(dir);
  config = path.join(root, 'config.mjs');
  const file = path.join(root, 'db.sqlite');
  db = new Database(file);
  await writeFile(
    config,
    `export default ${JSON.stringify({ dialect: 'sqlite', database: { file }, models: ['./tests/model/model.ts'], migrationsDir: dir, lockPath: path.join(root, 'lock') })}`,
  );
});
afterEach(async () => {
  db.close();
  await rm(root, { recursive: true, force: true });
});
async function cli(...args: string[]) {
  const logs: string[] = [];
  await run([...args, '--config', config, '--json'], process.cwd(), { log: (s) => logs.push(s) });
  return JSON.parse(logs[0]!);
}
it('reviews a complete reverse suffix and recovers from a partial rollback', async () => {
  await mkdir(path.join(dir, 'rollback'));
  const undo = (id: string, sql: string) => writeFile(path.join(dir, 'rollback', `${id}.sql`), sql);
  await writeFile(path.join(dir, '001.sql'), 'create table t(n integer);');
  await writeFile(path.join(dir, '002.sql'), 'insert into t values(1);');
  expect((await cli('deploy')).ok).toBe(true);
  await undo('002', 'delete from t;');
  const preview = () => cli('rollback', '--preview', '--to', 'root');
  expect((await preview()).diagnostic).toBe('rollback_missing');
  await undo('001', '-- placeholder');
  expect((await preview()).ok).toBe(false);
  await undo('001', 'drop table t;');
  const { digest, scripts } = await preview();
  expect(scripts.map((x: { id: string }) => x.id)).toEqual(['002', '001']);
  await undo('001', 'drop table nonexistent;');
  const execute = (sha: string) => cli('rollback', '--steps', '2', '--digest', sha);
  expect((await execute(digest)).diagnostic).toBe('rollback_digest');
  expect(db.prepare('select * from t').all()).toHaveLength(1);
  expect(await execute((await preview()).digest)).toMatchObject({
    failedAt: '001',
    rolledBack: ['002'],
    ok: false,
  });
  expect((await cli('validate')).ok).toBe(false);
  expect((await cli('resolve', '--applied', '001')).ok).toBe(true);
  await undo('001', 'drop table t;');
  expect((await cli('rollback', '--digest', (await preview()).digest)).ok).toBe(true);
  expect((await cli('deploy')).applied).toEqual(['001', '002']);
});
it('resumes pinned TypeScript data batches and rolls back interrupted writes', async () => {
  db.exec(
    'create table tgm_progress(job_id varchar(80) primary key,digest varchar(64),position_value bigint,finished int);create table items(n int);create table pause(n int);insert into pause values(1)',
  );
  const script = path.join(root, 'batch.mts'),
    lock = path.join(root, 'yarn.lock');
  const code = `export default async(db: any, cursor: number)=>{
 if(cursor===2)return null;
 await db.query('insert into items values(?)',[cursor+1]);
 if(cursor===1 && (await db.query('select n from pause')).rows.length)throw new Error('stop');
 return cursor+1;
 }`;
  await writeFile(script, code);
  await writeFile(lock, 'v1');
  const data = () => cli('data', '--id', 'job', '--script', script, '--lockfile', lock);
  expect(await data()).toMatchObject({ cursor: 1, done: false });
  expect((await data()).ok).toBe(false);
  expect(db.prepare('select * from items').all()).toHaveLength(1);
  await writeFile(lock, 'v2');
  expect((await data()).ok).toBe(false);
  await writeFile(lock, 'v1');
  await writeFile(script, `${code}\n`);
  expect((await data()).ok).toBe(false);
  await writeFile(script, code);
  db.exec('delete from pause');
  expect((await data()).cursor).toBe(2);
  expect((await data()).done).toBe(true);
  expect((await data()).batches).toBe(0);
  expect(db.prepare('select * from items').all()).toEqual([{ n: 1 }, { n: 2 }]);
});
it('finds FK and object conflicts and rebases independent unpublished DDL into a draft', async () => {
  const other = path.join(root, 'branch');
  await mkdir(other);
  for (const folder of [dir, other])
    await writeFile(path.join(folder, '001.sql'), 'create table shared(id integer primary key);');
  await writeFile(path.join(dir, '002.sql'), 'create table a(id integer primary key);');
  const incoming = path.join(other, '003.sql');
  await writeFile(incoming, 'create table b(id integer references a(id));');
  expect(await cli('conflicts', '--other', other)).toMatchObject({
    ancestor: '001',
    conflicts: ['a'],
    ok: false,
  });
  await writeFile(incoming, 'alter table a add column v text;');
  expect((await cli('conflicts', '--other', other)).ok).toBe(false);
  await writeFile(incoming, 'create table b(id integer primary key);');
  const rebase = (...args: string[]) =>
    cli('rebase', '--other', other, '--target', 'memory', ...args);
  expect((await rebase()).ok).toBe(false);
  const result = await rebase('--unpublished');
  expect(result).toMatchObject({ ok: true, conflicts: [] });
  expect(result.migrationId).toMatch(/_rebase$/);
  expect((await cli('history')).history).toHaveLength(2);
  expect((await cli('conflicts', '--other', other)).incoming).toEqual(['003']);
});
it('merges independent custom relationships and rejects overlapping model edits', async () => {
  db.exec('create table PERSON(ID integer primary key, NAME text not null)');
  const dest = path.join(root, 'models.ts');
  const pull = () => cli('pull', '--merge', '--out', dest, '--write');
  expect((await pull()).written).toBe(true);
  const original = await readFile(dest, 'utf8');
  await writeFile(dest, original.replace('  id =', '  books = prop.o2m(Book);\n  id ='));
  db.exec('alter table PERSON add column AGE integer');
  expect((await pull()).written).toBe(true);
  const merged = await readFile(dest, 'utf8');
  expect(merged).toContain('prop.o2m(Book)');
  expect(merged).toContain('age =');
  expect((await pull()).written).toBe(false);
  const custom = merged.replace('age =', 'customAge =');
  await writeFile(dest, custom);
  db.exec('alter table PERSON rename column AGE to YEARS');
  expect((await pull()).diagnostic).toBe('flow_pull_11');
  expect(await readFile(dest, 'utf8')).toBe(custom);
});
it('maps only a complete matching legacy prefix without duplicating data', async () => {
  const out = path.join(root, 'compact');
  await writeFile(path.join(dir, '001.sql'), 'create table t(n integer)');
  await cli('deploy');
  await writeFile(path.join(dir, '002.sql'), 'insert into t values(2);');
  await writeFile(path.join(dir, '003.sql'), 'insert into t values(3);');
  expect((await cli('squash', '--through', '002', '--preview')).replaces).toEqual(['001', '002']);
  expect((await cli('squash', '--through', '002', '--out', out)).ok).toBe(true);
  const original = await readFile(config, 'utf8');
  const switchTo = async (text: string) => {
    config = path.join(root, `${Math.random()}.mjs`);
    await writeFile(config, text);
  };
  const compact = original.replace(JSON.stringify(dir), JSON.stringify(out));
  await switchTo(compact);
  expect((await cli('deploy')).diagnostic).toBe('squash_invalid');
  await switchTo(original);
  await cli('deploy');
  await switchTo(compact);
  expect((await cli('deploy')).applied).toEqual([]);
  expect((await cli('status', '--strict')).ok).toBe(true);
  expect(db.prepare('select * from t').all()).toEqual([{ n: 2 }, { n: 3 }]);
  await switchTo(compact.replace('db.sqlite', 'empty.sqlite'));
  expect((await cli('deploy')).applied).toEqual(['001_squash', '003']);
});
it.each(['postgres', 'mysql', 'sqlite', 'mssql', 'oracle'])(
  'scaffolds %s exactly once without loading credentials',
  async (dialect) => {
    const init = () => run(['init', '--dialect', dialect, '--json'], root, { log: () => {} });
    expect(await init()).toBe(0);
    const file = path.join(root, 'ts-grm-migrate.config.mjs');
    expect(await readFile(file, 'utf8')).toContain(dialect);
    await writeFile(file, 'custom');
    expect(await init()).toBe(1);
    expect(await readFile(file, 'utf8')).toBe('custom');
  },
);
it('exports escaped branch graphs and SQL-free editor findings at statement lines', async () => {
  const other = path.join(root, 'branch');
  await mkdir(other);
  for (const d of [dir, other]) await writeFile(path.join(d, '001.sql'), 'create table t(n int);');
  await writeFile(
    path.join(dir, process.platform === 'win32' ? '002_&secret&.sql' : '002_<secret>.sql'),
    "-- comment\n/* hidden */\nDELETE FROM t where n='private-literal';",
  );
  await writeFile(path.join(other, '003.sql'), 'drop table t;');
  const html = path.join(root, 'report.html'),
    out = path.join(root, 'review.sarif');
  expect(await cli('graph', '--other', other, '--out', html)).toMatchObject({
    common: 1,
    local: 1,
    incoming: 1,
  });
  const content = await readFile(html, 'utf8');
  expect(content).toContain(process.platform === 'win32' ? '&amp;secret&amp;' : '&lt;secret&gt;');
  expect(content).not.toContain('private-literal');
  expect((await cli('lint', '--sarif', out)).reason).toBe('review_required');
  const report = await readFile(out, 'utf8');
  expect(report).not.toContain('private-literal');
  expect(JSON.parse(report).runs[0].results[0].locations[0].physicalLocation.region.startLine).toBe(
    3,
  );
});
it('diagnoses project readiness without writing history or exposing paths', async () => {
  const result = await cli('doctor');
  expect(result).toMatchObject({ ok: true, pending: 0, driver: 'better-sqlite3' });
  expect(db.prepare('select * from sqlite_master').all()).toHaveLength(0);
  await writeFile(path.join(dir, '001.sql'), 'create table t(n int)');
  expect((await cli('doctor')).checks).toContainEqual(
    expect.objectContaining({ name: 'snapshot', status: 'warn' }),
  );
  await writeFile(path.join(dir, '001.snapshot.json'), 'not-json-secret');
  const error = await cli('doctor');
  expect(error.ok).toBe(false);
  expect(JSON.stringify(error)).not.toContain(root);
  expect(JSON.stringify(error)).not.toContain('not-json-secret');
  expect((await cli('doctor', '--force')).ok).toBe(false);
});
it('combines offline review and isolated replay without changing the application database', async () => {
  expect((await cli('review')).reason).toBe('drift');
  expect((await cli('generate', '-n', 'init')).ok).toBe(true);
  const review = await cli('review');
  const run = () => cli('ci', ...(review.requiresReview ? ['--accept-risk', review.digest] : []));
  expect(await run()).toMatchObject({ ok: true, replayed: 1 });
  await writeFile(path.join(dir, 'z.sql'), 'delete from nonexistent;');
  const risky = await cli('review');
  expect(risky.reason).toBe('review_required');
  expect((await cli('ci', '--accept-risk', review.digest)).ok).toBe(false);
  expect((await cli('ci', '--accept-risk', risky.digest)).reason).not.toBe('review_required');
  expect((await cli('ci', '--target', 'production')).ok).toBe(false);
  expect(db.prepare('select * from sqlite_master').all()).toHaveLength(0);
});
it('stops before marking DDL failed and resumes only after the exact job completes', async () => {
  const digest = 'a'.repeat(64);
  await writeFile(path.join(dir, '001.sql'), 'create table items(n int);');
  const contract = path.join(dir, '002.sql');
  await writeFile(contract, `-- tgm:requires-data job ${digest}\ncreate index ix on items(n);`);
  expect(await cli('deploy')).toMatchObject({
    applied: ['001'],
    diagnostic: 'data_required',
    failure: { state: 'WAITING_FOR_DATA', job: 'job', committed: ['001'] },
  });
  db.exec(
    "create table tgm_progress(job_id text primary key,digest text,finished int); insert into tgm_progress values ('job','wrong',1)",
  );
  expect((await cli('deploy')).diagnostic).toBe('data_required');
  db.prepare('update tgm_progress set digest=?,finished=0').run(digest);
  expect((await cli('deploy')).diagnostic).toBe('data_required');
  expect((await cli('validate')).ok).toBe(true);
  expect(db.prepare("pragma index_list('items')").all()).toHaveLength(0);
  db.exec('update tgm_progress set finished=1');
  expect((await cli('deploy')).applied).toEqual(['002']);
  expect((await cli('verify', '--target', 'memory')).unverifiedDataJobs).toEqual(['job']);
});
it('rejects malformed job dependencies before applying the prefix', async () => {
  await writeFile(path.join(dir, '001.sql'), 'create table items(n int);');
  await writeFile(path.join(dir, '002.sql'), '-- tgm:requires-data job bad\ndrop table items;');
  expect((await cli('deploy')).diagnostic).toBe('data_invalid');
  expect(db.prepare("pragma table_info('items')").all()).toHaveLength(0);
});
it('previews inputs without importing code and pins a tree of local helper files', async () => {
  const inputs = path.join(root, 'helpers'),
    file = path.join(root, 'job.mts'),
    lock = path.join(root, 'lockfile');
  await mkdir(inputs);
  const helper = path.join(inputs, 'steps.mts');
  await writeFile(helper, 'export const finish=null');
  await writeFile(lock, '1');
  await writeFile(file, 'throw Error("must not load");');
  const data = (...args: string[]) =>
    cli('data', '--id', 'pin', '--script', file, '--inputs', inputs, '--lockfile', lock, ...args);
  expect((await data('--preview')).ok).toBe(true);
  expect((await cli('create', '-n', 'progress', '--progress-table')).ok).toBe(true);
  expect((await cli('deploy')).ok).toBe(true);
  await writeFile(
    file,
    "import { finish } from './helpers/steps.mts';export default async()=>finish",
  );
  const { digest } = await data('--preview');
  await writeFile(helper, 'export const finish=1');
  expect((await data('--digest', digest)).diagnostic).toBe('data_changed');
  await writeFile(helper, 'export const finish=null');
  expect(await data('--digest', digest)).toMatchObject({ done: true, digest });
  await writeFile(helper, 'export const finish=2');
  expect((await data()).diagnostic).toBe('data_changed');
});
it('binds expansion, pinned batches and contract in order on a real database', async () => {
  const script = path.join(root, 'backfill.mts');
  const code =
    "export default async(tx)=>{await tx.query('insert into items values(42)');return null}";
  await writeFile(script, code);
  const lock = path.join(root, 'fixture.lock');
  await writeFile(lock, 'pinned dependencies');
  const job = (...args: string[]) =>
    cli('data', '--id', 'fill', '--script', script, '--lockfile', lock, ...args);
  const preview = await job('--preview');
  expect(preview.ok).toBe(true);
  const { digest } = preview;
  await writeFile(
    path.join(dir, '001.sql'),
    'create table items(n int);create table tgm_progress(job_id text primary key,digest text,position_value integer,finished integer);',
  );
  const contract = path.join(dir, '002.sql');
  await writeFile(
    contract,
    `select 1;\n-- tgm:requires-data fill ${digest}\ncreate unique index ix on items(n);`,
  );
  expect((await cli('deploy')).diagnostic).toBe('flow_policy_1');
  await writeFile(
    contract,
    `-- tgm:requires-data fill ${digest}\ncreate unique index ix on items(n);`,
  );
  expect((await job()).diagnostic).toBe('data_order');
  expect((await cli('deploy')).diagnostic).toBe('data_required');
  await writeFile(script, `${code}\n`);
  expect((await job()).diagnostic).toBe('data_changed');
  await writeFile(script, code);
  expect((await job()).done).toBe(true);
  expect((await cli('deploy')).applied).toEqual(['002']);
  expect((await job()).diagnostic).toBe('data_order');
  expect(db.prepare('select * from items').all()).toEqual([{ n: 42 }]);
});
it('rejects contradictory digests for one data job before executing either file', async () => {
  for (const id of ['a', 'b'])
    await writeFile(
      path.join(dir, `${id}.sql`),
      `-- tgm:requires-data fill ${id.repeat(64)}\nselect 1;`,
    );
  expect((await cli('deploy')).diagnostic).toBe('data_changed');
});
it('round trips an index migration in isolation and never overwrites an undo file', async () => {
  expect((await cli('generate', '-n', 'base')).ok).toBe(true);
  const source = await readFile(config, 'utf8');
  config = path.join(root, 'index.mjs');
  await writeFile(
    config,
    `${source.replace('export default ', 'export default {metadata:{AUTHOR:{indexes:[{name:"age_ix",columns:["AGE"]}]}},...')}}`,
  );
  const result = await cli('generate', '-n', 'index');
  expect(result.changed).toBe(true);
  const run = () => cli('reverse', '--target', 'memory', '--write');
  expect(await run()).toMatchObject({ schema: 'reversible', data: 'preserved', verified: true });
  expect(await readFile(path.join(dir, 'rollback', `${result.migrationId}.sql`), 'utf8')).toMatch(
    /drop index/i,
  );
  expect((await run()).ok).toBe(false);
  expect((await cli('plan', '--online')).online.version).toBeTruthy();
  expect(db.prepare('select * from sqlite_master').all()).toHaveLength(0);
});
it('fails closed for unknown SQL and out of order phase gates', async () => {
  await writeFile(
    path.join(dir, '001.sql'),
    '-- tgm:phase names contract\n-- tgm:before select 1 as ok\n-- tgm:after select 1 as ok\nselect 1;',
  );
  expect((await cli('deploy')).diagnostic).toBe('phase_order');
  expect(await cli('reverse')).toMatchObject({ manual: true, data: 'unknown' });
});
it('compacts generated structure, keeps DML and safely bridges a partial deployment', async () => {
  await cli('generate', '-n', 'base');
  await cli('deploy');
  db.exec("insert into AUTHOR(ID,NAME) values(1,'kept')");
  const source = await readFile(config, 'utf8');
  config = path.join(root, 'second.mjs');
  await writeFile(
    config,
    `${source.replace('export default ', 'export default {metadata:{AUTHOR:{indexes:[{name:"age_ix",columns:["AGE"]}]}},...')}}`,
  );
  const second = await cli('generate', '-n', 'index');
  await writeFile(path.join(dir, 'zz.sql'), "insert into AUTHOR(ID,NAME) values(2,'seed');");
  const out = path.join(root, 'compact');
  const args = ['squash', '--mode', 'schema', '--target', 'memory', '--out', out];
  expect((await cli(...args)).ok).toBe(false);
  expect(await cli(...args, '--through', second.migrationId)).toMatchObject({
    ok: true,
    remaining: 1,
  });
  const compact = (await readFile(config, 'utf8')).replace(
    JSON.stringify(dir),
    JSON.stringify(out),
  );
  config = path.join(root, 'compact.mjs');
  await writeFile(config, compact);
  expect((await cli('deploy')).ok).toBe(false);
  expect((await cli('transition', '--other', dir, '--preview')).pending).toHaveLength(1);
  expect((await cli('transition', '--other', dir)).applied).toEqual([second.migrationId]);
  expect((await cli('deploy')).applied).toEqual(['zz']);
  expect(db.prepare('select NAME from AUTHOR order by ID').pluck().all()).toEqual(['kept', 'seed']);
  config = path.join(root, 'fresh.mjs');
  await writeFile(config, compact.replace('db.sqlite', 'fresh.sqlite'));
  expect((await cli('deploy', '--strict')).applied).toHaveLength(2);
});
it('merges model fields by AST across files without discarding local methods', async () => {
  db.exec(
    'create table PERSON(ID integer primary key,NAME text);create table TEAM(ID integer primary key);',
  );
  const out = path.join(root, 'models');
  const pull = () =>
    cli('pull', '--merge', '--strategy', 'ast', '--split', '--out', out, '--write');
  expect((await pull()).ok).toBe(true);
  const person = path.join(out, 'Person.mts'),
    team = path.join(out, 'Team.mts');
  const code = (await readFile(person, 'utf8')).replace(
    'class {',
    'class {\n // business\n greet(){return this.name}',
  );
  await writeFile(person, code);
  db.exec('alter table PERSON add column AGE integer;alter table TEAM add column TITLE text');
  expect((await pull()).ok).toBe(true);
  const updated = await readFile(person, 'utf8');
  expect(updated).toContain('age =');
  expect(updated).toContain('// business');
  expect(updated).toContain('greet()');
  const before = await readFile(team, 'utf8');
  await writeFile(person, updated.replace('age =', 'age = custom; other ='));
  db.exec('alter table TEAM add column EXTRA integer;alter table PERSON drop column AGE');
  expect((await pull()).ok).toBe(false);
  expect(await readFile(team, 'utf8')).toBe(before);
});
it('persists ordered composite UUID keys atomically across concurrent retries', async () => {
  expect((await cli('create', '-n', 'init', '--progress-table', '--keys')).ok).toBe(true);
  expect((await cli('deploy')).ok).toBe(true);
  db.exec('create table visited(n integer primary key)');
  const file = path.join(root, 'keys.mts'),
    lock = path.join(root, 'pin');
  await writeFile(lock, 'pin');
  await writeFile(
    file,
    `export default async(db,key)=>{
 const n=key?key[1]+1:1;
 if(n>3)return null;
 await db.query('insert into visited values(?)',[n]);
 return ['b491987e-38ff-42df-93e4-2c1375c3760d',n];
 }`,
  );
  const go = () =>
    cli(
      'data',
      '--keys',
      '--script',
      file,
      '--id',
      'keys',
      '--lockfile',
      lock,
      '--delay-ms',
      '5',
      '--batches',
      '2',
    );
  const runs = await Promise.all([go(), go()]);
  expect(runs.some((r) => r.ok)).toBe(true);
  expect(await go()).toMatchObject({ done: true, metrics: { failures: 0, batches: 2 } });
  expect(db.prepare('select n from visited order by n').pluck().all()).toEqual([1, 2, 3]);
});
it('joins two deployed heads, applying only the missing sibling on each database', async () => {
  const source = await readFile(config, 'utf8');
  const a = config,
    b = path.join(root, 'b.mjs');
  await writeFile(b, source.replace('db.sqlite', 'other.sqlite'));
  const base = 'create table work(id int primary key)';
  const branches = ['001', '002'].map((id, i) => ({
    file: path.join(dir, `${id}.sql`),
    sql: `-- tgm-parents-v1 ["000"]\ninsert into work values(${i + 1});`,
  }));
  await writeFile(path.join(dir, '000.sql'), base);
  await writeFile(branches[0]!.file, branches[0]!.sql);
  expect((await cli('deploy')).applied).toEqual(['000', '001']);
  await rm(branches[0]!.file);
  config = b;
  await writeFile(branches[1]!.file, branches[1]!.sql);
  expect((await cli('deploy')).applied).toEqual(['000', '002']);
  await writeFile(branches[0]!.file, branches[0]!.sql);
  expect((await cli('heads')).heads).toEqual(['001', '002']);
  expect((await cli('deploy')).diagnostic).toBe('dag_invalid');
  const join = await cli('join');
  expect(join.parents).toEqual(['001', '002']);
  expect((await cli('deploy')).applied).toEqual(['001', join.migrationId]);
  config = a;
  expect((await cli('deploy')).applied).toEqual(['002', join.migrationId]);
  expect((await cli('deploy')).applied).toEqual([]);
  const other = new Database(path.join(root, 'other.sqlite'));
  try {
    for (const conn of [db, other])
      expect(conn.prepare('select id from work order by id').pluck().all()).toEqual([1, 2]);
  } finally {
    other.close();
  }
});
it('sorts explicit dependencies and rejects cycles and absent parents', async () => {
  const add = (id: string, p: string) =>
    writeFile(path.join(dir, `${id}.sql`), `-- tgm-parents-v1 ${p}\nselect 1;`);
  await add('a', '["b"]');
  expect((await cli('heads')).ok).toBe(false);
  await add('b', '["a"]');
  expect((await cli('heads')).ok).toBe(false);
  await add('b', '[]');
  expect((await cli('deploy')).applied).toEqual(['b', 'a']);
});
it('compares tenants, stops on a failed canary and retries a selected set without leaking credentials', async () => {
  const a = path.join(root, 'a.sqlite'),
    b = path.join(root, 'b.sqlite');
  const plan = path.join(root, 'review.json');
  const old = await readFile(config, 'utf8');
  const tenants = {
    a: { database: { file: a } },
    b: { database: { file: b } },
    bad: { database: { file: path.join(root, 'secret', 'db') } },
  };
  const cfg = async (policy: string) => {
    config = path.join(root, `${Math.random()}.mjs`);
    await writeFile(
      config,
      `${old.replace('export default ', `export default {tenants:${JSON.stringify(tenants)},deploymentPolicy:${policy},...`)}}`,
    );
  };
  await cfg('undefined');
  await writeFile(a, '');
  await writeFile(b, '');
  await cli('generate', '-n', 'init');
  const { digest } = await cli('plan', '--pending', '--out', plan);
  expect((await cli('verify', '--target', 'memory', '--plan', plan)).ok).toBe(true);
  const fleet = (names: string, ...args: string[]) =>
    cli('fleet', '--tenants', names, '--concurrency', '2', ...args);
  const deploy = ['--require-plan', `${plan}.verified.json`, '--accept-risk', digest];
  const failed = await fleet('bad,b', ...deploy);
  expect(failed.results.map((r: { status: string }) => r.status)).toEqual(['error', 'skipped']);
  expect(JSON.stringify(failed)).not.toContain('secret');
  expect((await fleet('a,b')).results[0].pending).toBe(1);
  const { rollout } = await import('../src/rollout');
  const journal = path.join(root, 'journal');
  const batch = (healthy: boolean, retry = false) =>
    rollout(
      [
        {
          version: 'v1',
          config: { ...awaitConfig, tenants },
          names: ['a', 'b'],
          plan: deploy[1]!,
          acceptRisk: digest,
        },
      ],
      {
        cwd: process.cwd(),
        journal,
        batchSize: 1,
        maxFailures: 1,
        healthy: async () => healthy,
        retry,
      },
    );
  const awaitConfig = JSON.parse(old.slice('export default '.length));
  expect((await batch(false)).retry).toEqual(['a', 'b']);
  expect(await readFile(journal, 'utf8')).not.toContain(root);
  await expect(batch(true)).rejects.toThrow('explicit retry');
  const { execFileSync } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const child = `import {rollout} from ${JSON.stringify(pathToFileURL(path.resolve('dist/index.mjs')).href)};
    const result=await rollout(${JSON.stringify([{ version: 'v1', config: { ...awaitConfig, tenants }, names: ['a', 'b'], plan: deploy[1], acceptRisk: digest }])},{cwd:process.cwd(),journal:${JSON.stringify(journal)},batchSize:1,maxFailures:1,healthy:async()=>true,retry:true});
    console.log(JSON.stringify(result.retry));`;
  expect(
    JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8' }),
    ),
  ).toEqual([]);
  expect((await batch(true)).retry).toEqual([]);
  expect((await fleet('a,b')).retry).toEqual([]);
  const target = new Database(a);
  target.exec('create table extra(n int)');
  target.close();
  expect((await fleet('a,b')).retry).toEqual(['a']);
  await cfg('()=>{throw Error("secret")}');
  expect((await cli('deploy')).diagnostic).toBe('policy_denied');
  await cfg('()=> "true"');
  expect((await cli('deploy')).diagnostic).toBe('policy_denied');
  await cfg('input=>Object.isFrozen(input)&&Object.isFrozen(input.statements)');
  expect((await cli('deploy')).ok).toBe(true);
});

it('escapes object names and relationships and hides SQL literals in schema comparisons', async () => {
  const { schemaChanges } = await import('../src/reports');
  const schema = (type: string) => ({
    tables: [
      {
        name: '<script>',
        columns: [
          {
            name: 'a&b',
            type,
            nullable: true,
            default: "'secret'",
            autoIncrement: false,
            ordinal: 1,
            length: undefined,
            comment: undefined,
          },
        ],
        constraints: [
          {
            kind: 'FOREIGN_KEY' as const,
            columns: ['a&b'],
            name: 'fk',
            referencedTable: '<parent>',
            referencedColumns: ['id'],
            deferrable: false,
            cascade: 'NONE' as const,
            onDelete: 'NO_ACTION' as const,
            implicit: undefined,
          },
        ],
        indexes: [],
      },
    ],
  });
  const first = schemaChanges(undefined, schema('integer'));
  expect(first).toContain('a&amp;b → &lt;parent&gt;');
  expect(first).not.toMatch(/secret|<script>/);
  expect(schemaChanges(schema('integer'), schema('text'))).toContain(
    'integer NULL</td><td>text NULL',
  );
});

it('audits verified plans, failed runs and pinned history without SQL or target labels', async () => {
  const file = path.join(root, 'audit.ndjson'),
    plan = path.join(root, 'review.json');
  const inspect = async (...args: string[]) => {
    const logs: string[] = [];
    await run(['audit', '--file', file, '--json', ...args], root, { log: (s) => logs.push(s) });
    return JSON.parse(logs[0]!);
  };
  vi.stubEnv('TGM_AUDIT_FILE', file);
  try {
    await cli('generate', '-n', 'init');
    const { digest } = await cli('plan', '--pending', '--out', plan);
    await cli('verify', '--target', 'memory', '--plan', plan);
    const result = await cli(
      'deploy',
      '--require-plan',
      `${plan}.verified.json`,
      '--accept-risk',
      digest,
    );
    expect(result).toMatchObject({
      ok: true,
      metrics: { migrations: 1, failures: 0, lockWaitMs: expect.any(Number) },
    });
    const initial = await inspect();
    expect(initial.records[2]).toMatchObject({ state: 'succeeded', approved: true, plan: digest });
    const original = await readFile(file, 'utf8');
    await writeFile(
      path.join(dir, 'zzz.sql'),
      "insert into private_name values('private-literal');",
    );
    expect((await cli('deploy')).metrics.failures).toBe(1);
    const latest = await inspect();
    expect(latest.records.at(-1).state).toBe('failed');
    expect(JSON.stringify(latest)).not.toMatch(/private|sqlite|INSERT/i);
    expect((await inspect('--digest', latest.head)).ok).toBe(true);
    await writeFile(file, original);
    expect((await inspect('--digest', latest.head)).diagnostic).toBe('audit_invalid');
    await writeFile(file, original.replace('succeeded', 'failed'));
    expect((await inspect()).diagnostic).toBe('audit_invalid');
    expect((await cli('deploy')).diagnostic).toBe('audit_invalid');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps a join and subsequent migrations after alphabetically named branches', async () => {
  await writeFile(path.join(dir, 'base.sql'), 'create table work (n integer);');
  for (const name of ['left', 'right'])
    await writeFile(path.join(dir, `${name}.sql`), '-- tgm-parents-v1 ["base"]\nselect 1;');
  const join = await cli('join');
  expect((await cli('heads')).heads).toEqual([join.migrationId]);
  const created = await cli('create', '-n', 'followup');
  expect(created.ok).toBe(true);
  const history = await cli('heads');
  expect(history.parents[history.heads[0]]).toEqual([join.migrationId]);
});

it('deploys only the missing sibling with a verified non-prefix plan and rolls back to a branch', async () => {
  const { FileMigrationStore, checksumOf } = await import('../src/store');
  const { checkpoint, publishCheckpoint } = await import('../src/checkpoints');
  await cli('generate', '-n', 'base');
  const store = new FileMigrationStore(dir, 'sqlite');
  const { files, points } = await store.loadHistory();
  const base = files[0]!;
  async function sibling(id: string) {
    const sql = `-- tgm-parents-v1 ${JSON.stringify([base.id])}\nselect 1;`;
    const file = { id, sortKey: id, sql, checksum: checksumOf(sql) };
    await publishCheckpoint(dir, checkpoint([...files, file], 'sqlite', points.get(base.id)!), sql);
  }
  await sibling('right');
  expect((await cli('deploy')).applied).toEqual([base.id, 'right']);
  await sibling('left');
  const join = await cli('join');
  expect(join.ok).toBe(true);
  expect(await cli('diff')).toMatchObject({ ok: true, appliedHead: 'right' });
  const plan = path.join(root, 'branch.json');
  const { digest, reviews } = await cli('plan', '--pending', '--out', plan);
  expect(reviews.map((v: { id: string }) => v.id)).toEqual(['left', join.migrationId]);
  expect((await cli('verify', '--target', 'memory', '--plan', plan)).ok).toBe(true);
  const deploy = () =>
    cli('deploy', '--require-plan', `${plan}.verified.json`, '--accept-risk', digest);
  expect((await deploy()).applied).toEqual(['left', join.migrationId]);
  expect((await deploy()).diagnostic).toBe('plan_changed');
  await mkdir(path.join(dir, 'rollback'));
  for (const id of ['left', join.migrationId])
    await writeFile(path.join(dir, 'rollback', `${id}.sql`), 'select 1;');
  const undo = await cli('rollback', '--to', 'right', '--preview');
  expect((await cli('rollback', '--to', 'right', '--digest', undo.digest)).rolledBack).toEqual([
    join.migrationId,
    'left',
  ]);
  expect((await cli('diff')).appliedHead).toBe('right');
});

it('starts twice from the same image, skips applied files and blocks startup on drift or changed history', async () => {
  const { migrateOnStart } = await import('../src/index');
  await cli('generate', '-n', 'initial');
  const plan = path.join(root, 'startup.json');
  const { digest } = await cli('plan', '--pending', '--out', plan);
  await cli('verify', '--target', 'memory', '--plan', plan);
  const start = () =>
    migrateOnStart({ config, requirePlan: `${plan}.verified.json`, acceptRisk: digest });
  expect((await start()).applied).toHaveLength(1);
  expect(await start()).toMatchObject({ applied: [], skipped: 1 });
  db.exec('create table extra(n int)');
  await expect(start()).rejects.toThrow(/drift/i);
  db.exec('drop table extra');
  await writeFile(path.join(dir, 'z.sql'), 'select 1;');
  await expect(start()).rejects.toThrow();
  expect((await migrateOnStart({ config })).applied).toEqual(['z']);
  await writeFile(path.join(dir, 'z.sql'), 'select 2;');
  await expect(start()).rejects.toThrow();
});

it('preflights existing rows without deploying or exposing SQL', async () => {
  const first = await cli('preflight');
  expect(first).toMatchObject({ ok: true, checks: [] });
  expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([]);
  await cli('generate', '-n', 'init');
  await cli('deploy');
  expect((await cli('preflight')).ok).toBe(true);
});

it('reviews only pending SQL even with no model delta and validates applied checksums', async () => {
  await cli('generate', '-n', 'base');
  await cli('deploy');
  const file = path.join(dir, 'z.sql');
  await writeFile(file, '-- sensitive-value\nDELETE FROM AUTHOR;\nselect 1;');
  const check = await cli('preflight');
  expect(check).toMatchObject({
    ok: false,
    checks: [],
    reviewRequired: 1,
    reviews: [{ id: 'z', lines: [2, 3], statements: ['data-change', 'unknown'] }],
  });
  expect(JSON.stringify(check)).not.toContain('sensitive-value');
  expect((await cli('deploy')).applied).toEqual(['z']);
  expect(await cli('preflight')).toMatchObject({ ok: true, reviews: [], reviewRequired: 0 });
  await writeFile(file, 'select 2;');
  expect(await cli('preflight')).toMatchObject({ ok: false, reason: 'history_error' });
});

it('refuses a foreign or drifted startup database before recording or applying SQL', async () => {
  const { migrateOnStart } = await import('../src/index');
  await cli('generate', '-n', 'base');
  db.exec('create table foreign_table(n integer)');
  const names = () =>
    db.prepare("select name from sqlite_master where type='table' order by name").all();
  await expect(migrateOnStart({ config })).rejects.toMatchObject({ key: 'plan_drift' });
  expect(names()).toEqual([{ name: 'foreign_table' }]);
  db.exec('drop table foreign_table');
  const verifyTarget = vi.fn(async () => false);
  await expect(migrateOnStart({ config, verifyTarget })).rejects.toMatchObject({
    key: 'startup_target',
  });
  expect(names()).toEqual([]);
  await migrateOnStart({
    config,
    verifyTarget: async (db) => (await db.query('select 1 as valid')).rows[0]?.valid === 1,
  });
  await expect(migrateOnStart({ config, verifyTarget })).rejects.toMatchObject({
    key: 'startup_target',
  });
  db.exec('create table unexpected(n int)');
  await writeFile(path.join(dir, 'z.sql'), 'drop table unexpected;');
  await expect(migrateOnStart({ config })).rejects.toMatchObject({ key: 'plan_drift' });
  expect(names()).toContainEqual({ name: 'unexpected' });
});

it('does not provision a missing pinned SQLite database or initialize empty history on no-op startup', async () => {
  const { migrateOnStart } = await import('../src/index');
  const file = path.join(root, 'missing.sqlite');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  await expect(
    migrateOnStart({ config: { ...settings, database: { file } }, verifyTarget: async () => true }),
  ).rejects.toThrow();
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
  db.exec('create table foreign_table(n integer)');
  await expect(migrateOnStart({ config })).rejects.toMatchObject({ key: 'startup_drift' });
  expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([
    { name: 'foreign_table' },
  ]);
});

it('stops at a data boundary and rejects the now stale startup approval', async () => {
  const { migrateOnStart } = await import('../src/index');
  await cli('generate', '-n', 'base');
  const id = (await cli('history')).history[0].id;
  await writeFile(
    path.join(dir, 'z.sql'),
    `-- tgm:requires-data fill ${'f'.repeat(64)}\nselect 1;`,
  );
  expect((await cli('verify', '--target', 'memory', '--init-snapshot')).ok).toBe(true);
  const plan = path.join(root, 'p.json');
  const { digest } = await cli('plan', '--pending', '--out', plan);
  await cli('verify', '--target', 'memory', '--plan', plan);
  const start = () =>
    migrateOnStart({ config, requirePlan: `${plan}.verified.json`, acceptRisk: digest });
  await expect(start()).rejects.toMatchObject({
    recovery: { state: 'WAITING_FOR_DATA', job: 'fill', committed: [id] },
  });
  await expect(start()).rejects.toMatchObject({
    key: 'plan_changed',
    recovery: { state: 'WAITING_FOR_APPROVAL', committed: [] },
  });
});
it('reports a committed prefix and refuses to retry an unresolved attempt', async () => {
  const { migrateOnStart } = await import('../src/index');
  await writeFile(path.join(dir, '001.sql'), 'create table t(n int);');
  await writeFile(path.join(dir, '002.sql'), 'insert into missing values(1);');
  await expect(migrateOnStart({ config })).rejects.toMatchObject({
    recovery: { state: 'PARTIALLY_APPLIED', committed: ['001'], current: '002' },
  });
  await expect(migrateOnStart({ config })).rejects.toMatchObject({
    recovery: { state: 'UNKNOWN', committed: [] },
  });
});
it('does not classify a lost job connection as unfinished backfill', async () => {
  const { requireData } = await import('../src/data');
  const { deploymentFailure } = await import('../src/recovery');
  const lost = new Error('connection lost');
  await expect(
    requireData(
      {
        query: async () => {
          throw lost;
        },
      },
      'sqlite',
      { id: 'job', digest: 'a'.repeat(64) },
    ),
  ).rejects.toBe(lost);
  expect(deploymentFailure(lost, ['001'])).toMatchObject({ state: 'UNKNOWN', committed: ['001'] });
});

it('rehearses data preservation and assertions without touching the configured database', async () => {
  await cli('generate', '-n', 'base');
  const id = (await cli('history')).history[0].id;
  const fixture = path.join(root, 'seed.sql'),
    check = path.join(root, 'assert.sql'),
    upgrade = path.join(dir, 'z.sql');
  const run = (target = 'memory') =>
    cli('rehearse', '--target', target, '--through', id, '--fixture', fixture, '--assert', check);
  await writeFile(fixture, "insert into AUTHOR(ID,NAME) values(1,'sample');");
  await writeFile(check, "select count(*) as ok from AUTHOR where NAME='updated';");
  await writeFile(upgrade, "update AUTHOR set NAME='updated';");
  expect(await run()).toMatchObject({ ok: true, applied: ['z'], driftCount: 0, changed: [] });
  expect((await run('file')).ok).toBe(false);
  await writeFile(check, 'select 0 as ok;');
  expect((await run()).ok).toBe(false);
  await writeFile(check, 'select 1 as ok;');
  await writeFile(upgrade, 'delete from AUTHOR;');
  expect(await run()).toMatchObject({ ok: false, changed: ['AUTHOR'] });
  await writeFile(upgrade, `-- tgm:requires-data fill ${'b'.repeat(64)}\nselect 1;`);
  expect(await run()).toMatchObject({ ok: false, diagnostic: 'data_required' });
  await writeFile(fixture, "attach database 'unwanted' as ext;");
  expect(await run()).toMatchObject({ ok: false, diagnostic: 'rehearsal_invalid' });
  await writeFile(fixture, 'delete from _migrations;');
  expect((await run()).ok).toBe(false);
  expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([]);
});

it('denies every CLI write path before importing jobs or changing history, but permits previews', async () => {
  const original = await readFile(config, 'utf8');
  await writeFile(
    config,
    `${original.replace('export default ', 'export default {seed:{command:"never-run"},writePolicy:()=>{throw Error("private")},...')}}`,
  );
  for (const args of [
    ['deploy'],
    ['push', '--force'],
    ['dev', '--force'],
    ['resolve', '--applied', '001'],
    ['baseline'],
    ['data'],
    ['seed'],
    ['rollback', '--steps', '1', '--digest', 'a'.repeat(64)],
  ]) {
    const status = await cli(...args);
    expect(status, args.join(' ')).toMatchObject({ ok: false, diagnostic: 'policy_denied' });
    expect(JSON.stringify(status)).not.toContain('private');
  }
  expect((await cli('validate')).ok).toBe(true);
  expect((await cli('push', '--dry-run')).ok).toBe(true);
  expect((await cli('generate', '-n', 'base')).ok).toBe(true);
  expect((await cli('verify', '--target', 'memory')).ok).toBe(true);
  expect((await cli('bundle')).diagnostic).toBe('policy_denied');
  expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([]);
});

it('pins policy to the operation and verifies identity before SDK and startup writes', async () => {
  const { createRuntime, migrateOnStart, deployBundle } = await import('../src/index');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  const writePolicy = vi.fn(async () => false);
  const runtime = await createRuntime({ ...settings, writePolicy }, process.cwd());
  try {
    await expect(runtime.migrator.deploy()).rejects.toMatchObject({ key: 'policy_denied' });
    expect(writePolicy).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'deploy', source: 'sdk' }),
    );
    const opts = { dryRun: true };
    const preview = runtime.migrator.push(opts);
    opts.dryRun = false;
    await preview;
  } finally {
    await runtime.close();
  }
  await expect(migrateOnStart({ config: { ...settings, writePolicy } })).rejects.toMatchObject({
    key: 'policy_denied',
  });
  expect(writePolicy).toHaveBeenCalledWith(expect.objectContaining({ source: 'startup' }));
  await writeFile(
    path.join(root, 'target.json'),
    JSON.stringify({ dialect: 'sqlite', model: { tables: [] } }),
  );
  await writeFile(path.join(root, 'checksums.json'), '{}');
  await expect(
    deployBundle(root, settings.database, undefined, { writePolicy }),
  ).rejects.toMatchObject({ key: 'policy_denied' });
  expect(writePolicy).toHaveBeenCalledWith(expect.objectContaining({ source: 'bundle' }));
  const pinned = await createRuntime(
    { ...settings, verifyTarget: async () => false },
    process.cwd(),
  );
  try {
    await expect(
      pinned.migrator.resolve({ action: 'applied', migration: '001' }),
    ).rejects.toMatchObject({ key: 'startup_target' });
  } finally {
    await pinned.close();
  }
  expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([]);
});

it('binds a signed approval to the exact verified plan, actor, target and policy before any write', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { migrateOnStart, approvalPayload, createRuntime } = await import('../src/index');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  await cli('generate', '-n', 'base');
  const plan = path.join(root, 'signed.json');
  const { digest } = await cli('plan', '--pending', '--out', plan);
  expect((await cli('verify', '--target', 'memory', '--plan', plan)).ok).toBe(true);
  const scope = {
    project: 'app',
    environment: 'prod',
    target: 'db1',
    actor: 'owner',
    policyVersion: '3',
    planFile: `${plan}.verified.json`,
    approvalFile: path.join(root, 'grant.json'),
    publicKey: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
  const grant = (value: string, expiresAt = Date.now() + 60000) =>
    writeFile(
      scope.approvalFile,
      JSON.stringify({
        digest: value,
        expiresAt,
        signature: sign(
          null,
          Buffer.from(approvalPayload(scope, value, expiresAt)),
          privateKey,
        ).toString('base64'),
      }),
    );
  const start = (change = {}) =>
    migrateOnStart({
      config: {
        ...settings,
        verifyTarget: async () => true,
        signedApproval: { ...scope, ...change },
      },
    });
  await grant(digest, Date.now() - 1);
  await expect(start()).rejects.toMatchObject({ key: 'approval_invalid' });
  await grant('0'.repeat(64));
  await expect(start()).rejects.toMatchObject({ key: 'approval_invalid' });
  await grant(digest);
  for (const field of ['project', 'environment', 'target', 'actor', 'policyVersion', 'publicKey'])
    await expect(start({ [field]: 'substituted' })).rejects.toMatchObject({
      key: 'approval_invalid',
    });
  const runtime = await createRuntime({ ...settings, signedApproval: scope }, process.cwd());
  try {
    await expect(runtime.migrator.deploy(async () => {})).rejects.toMatchObject({
      key: 'approval_invalid',
    });
    await expect(runtime.migrator.push()).rejects.toMatchObject({ key: 'approval_invalid' });
  } finally {
    await runtime.close();
  }
  expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual([]);
  expect((await start()).applied).toHaveLength(1);
  expect((await start()).applied).toEqual([]);
  await writeFile(path.join(dir, 'z.sql'), 'select 1;');
  await expect(start()).rejects.toMatchObject({ key: 'plan_changed' });
});
it('tracks incomplete runs, external audit delivery and partial versus uncertain outcomes', async () => {
  const { telemetry, audit } = await import('../src/telemetry');
  const file = path.join(root, 'audit.log');
  vi.stubEnv('TGM_AUDIT_FILE', file);
  vi.stubEnv('TGM_AUDIT_ACTOR', 'private-user');
  vi.stubEnv('TGM_AUDIT_TARGET', 'private-db');
  try {
    const sink = vi.fn(async () => {});
    const observer = telemetry(root, null, sink);
    await observer.track('deploy', async () => {
      expect((await audit(file, undefined)).incomplete).toHaveLength(1);
    });
    expect(sink).toHaveBeenCalledTimes(2);
    await writeFile(path.join(dir, '001.sql'), 'create table items(id int);');
    await writeFile(path.join(dir, '002.sql'), 'insert into missing values(1);');
    await cli('deploy');
    await cli('deploy');
    const { records, incomplete } = await audit(file, undefined);
    expect(incomplete).toEqual([]);
    expect(records.filter((r) => r.state === 'failed').map((r) => r.outcome)).toEqual([
      'partial',
      'unknown',
    ]);
    expect(records[0]).toMatchObject({
      actor: expect.stringMatching(/^[a-f0-9]{64}$/),
      target: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(JSON.stringify(records)).not.toContain('private-');
    const work = vi.fn(async () => {});
    await expect(
      telemetry(root, null, async () => {
        throw Error('down');
      }).track('deploy', work),
    ).rejects.toMatchObject({ key: 'audit_invalid' });
    expect(work).not.toHaveBeenCalled();
    expect((await audit(file, undefined)).incomplete).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
it('serializes startup replicas, rereads history and bounds contention without retrying SQL', async () => {
  const { migrateOnStart } = await import('../src/index');
  const { acquireProcessLock } = await import('../src/lock');
  await cli('generate', '-n', 'base');
  const held = await acquireProcessLock(path.join(root, 'lock'));
  try {
    await expect(migrateOnStart({ config, lockRetries: 1 })).rejects.toMatchObject({
      key: 'lock_busy',
    });
    await expect(migrateOnStart({ config, lockRetries: -1 })).rejects.toMatchObject({
      key: 'lock_retries',
    });
  } finally {
    await held.release();
  }
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  const results = await Promise.all(
    [1, 2, 3].map((i) =>
      migrateOnStart({
        config: { ...settings, lockPath: path.join(root, `replica${i}`) },
        lockRetries: 5,
      }),
    ),
  );
  expect(results.map((r) => r.applied.length).sort()).toEqual([0, 0, 1]);
  const probe = vi.fn(async () => false);
  await expect(
    migrateOnStart({ config, lockRetries: 3, verifyTarget: probe }),
  ).rejects.toMatchObject({ key: 'startup_target' });
  expect(probe).toHaveBeenCalledTimes(1);
});

it('allows old application reads and writes only on a pinned compatible expansion and gates contraction', async () => {
  const { checkRollingCompatibility, migrateOnStart } = await import('../src/index');
  const { checkpoint, publishCheckpoint } = await import('../src/checkpoints');
  const { FileMigrationStore, checksumOf } = await import('../src/store');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  await cli('generate', '-n', 'base');
  await cli('deploy');
  const store = new FileMigrationStore(dir, 'sqlite');
  const { files, points } = await store.loadHistory();
  const base = points.get(files[0]!.id)!;
  const sql = 'alter table AUTHOR add column NEW_NAME text;';
  const expanded = {
    tables: base.tables.map((t) =>
      t.name !== 'AUTHOR'
        ? t
        : {
            ...t,
            columns: [
              ...t.columns,
              {
                ...t.columns[1]!,
                name: 'NEW_NAME',
                type: 'text',
                length: undefined,
                nullable: true,
                ordinal: 4,
              },
            ],
          },
    ),
  };
  const next = [...files, { id: 'x', sortKey: 'x', sql, checksum: checksumOf(sql) }];
  const point = checkpoint(next, 'sqlite', expanded);
  await publishCheckpoint(dir, point, sql);
  await expect(checkRollingCompatibility(settings, point.digest)).rejects.toMatchObject({
    key: 'rolling_incompatible',
  });
  await cli('deploy');
  await expect(checkRollingCompatibility(settings, point.digest)).resolves.toMatchObject({
    compatible: true,
  });
  db.exec("insert into AUTHOR(ID,NAME) values(1,'old')");
  expect(db.prepare('select NAME from AUTHOR').get()).toEqual({ NAME: 'old' });
  await expect(checkRollingCompatibility(settings, 'a'.repeat(64))).rejects.toMatchObject({
    key: 'rolling_incompatible',
  });
  const contract = 'alter table AUTHOR drop column NEW_NAME;';
  await publishCheckpoint(
    dir,
    checkpoint(
      [...next, { id: 'z', sortKey: 'z', sql: contract, checksum: checksumOf(contract) }],
      'sqlite',
      base,
    ),
    contract,
  );
  const start = (retired: boolean) =>
    migrateOnStart({ config, rolling: { retired: async () => retired } });
  await expect(start(false)).rejects.toMatchObject({ key: 'rolling_incompatible' });
  expect((await start(true)).applied).toEqual(['z']);
  expect(db.prepare('select NAME from AUTHOR').get()).toEqual({ NAME: 'old' });
});

it('plans a staged rename and requires an explicit expansion checksum during a rollout', async () => {
  const { migrateOnStart } = await import('../src/index');
  await cli('generate', '-n', 'base');
  const [{ id, checksum }] = (await cli('history')).history;
  const rolling = { retired: async () => false };
  await expect(migrateOnStart({ config, rolling })).rejects.toMatchObject({
    key: 'rolling_incompatible',
  });
  await migrateOnStart({ config, rolling: { ...rolling, expansions: { [id]: checksum } } });
  db.exec('alter table AUTHOR rename column NAME to OLD_NAME');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  config = path.join(root, 'rename.mjs');
  await writeFile(
    config,
    `export default ${JSON.stringify({ ...settings, renames: [{ table: 'AUTHOR', from: 'OLD_NAME', to: 'NAME' }] })}`,
  );
  expect(await cli('plan')).toMatchObject({
    rolling: {
      requiresRetirement: true,
      renames: [
        {
          from: 'OLD_NAME',
          to: 'NAME',
          steps: [
            'expand',
            'dual-write',
            'backfill',
            'validate',
            'retire-old-instances',
            'contract',
          ],
        },
      ],
    },
  });
});

it('orders immutable data intents across generation and refuses duplicate edits and cycles', async () => {
  const file = path.join(root, 'changes.json');
  const save = (changes: unknown[]) => writeFile(file, JSON.stringify({ version: 1, changes }));
  const generate = () => cli('generate', '--intents', file);
  const seed = { id: 'seed', phase: 'after', sql: "insert into AUTHOR(ID,NAME) values(1,'old');" };
  const change = {
    id: 'fill',
    phase: 'after',
    dependsOn: ['seed'],
    sql: "update AUTHOR set NAME='kept' where ID=1;",
  };
  await save([change, seed]);
  expect(await generate()).toMatchObject({ intents: ['seed', 'fill'], changed: true });
  expect((await generate()).changed).toBe(false);
  await save([{ ...seed, sql: 'select 1;' }]);
  expect((await generate()).diagnostic).toBe('intent_invalid');
  await save([
    { ...change, id: 'a', dependsOn: ['b'] },
    { ...change, id: 'b', dependsOn: ['a'] },
  ]);
  expect((await generate()).diagnostic).toBe('intent_invalid');
  await save([
    {
      id: 'age',
      phase: 'before',
      sql: 'update AUTHOR set AGE=42 where ID=1;',
      dependsOn: ['fill'],
    },
  ]);
  expect(await generate()).toMatchObject({ intents: ['age'] });
  expect((await cli('verify', '--target', 'memory')).ok).toBe(true);
  expect((await cli('deploy')).applied).toHaveLength(2);
  expect(db.prepare('select NAME,AGE from AUTHOR').get()).toEqual({ NAME: 'kept', AGE: 42 });
});

it('rebuilds a disposable development model and reconciles a pulled history without changing local data', async () => {
  const fixture = path.join(root, 'seed.sql'),
    check = path.join(root, 'check.sql');
  await writeFile(fixture, "insert into AUTHOR(ID,NAME) values(1,'test');");
  await writeFile(check, 'select count(*) as ok from AUTHOR;');
  const sandbox = () =>
    cli('sandbox', '--target', 'memory', '--fixture', fixture, '--assert', check);
  expect(await sandbox()).toMatchObject({ ok: true, isolated: true });
  expect(await sandbox()).toMatchObject({ ok: true, isolated: true });
  expect((await cli('history')).history).toEqual([]);
  expect(await cli('reconcile')).toMatchObject({ ok: false, localChanges: 0, unpublished: 4 });
  await cli('generate', '-n', 'base');
  expect(await cli('reconcile')).toMatchObject({
    ok: false,
    unpublished: 0,
    requiresReview: false,
  });
  await cli('deploy');
  expect((await cli('reconcile')).ok).toBe(true);
  db.exec(
    "alter table AUTHOR add column LOCAL_ONLY text;insert into AUTHOR(ID,NAME,LOCAL_ONLY) values(1,'local','keep');",
  );
  await writeFile(path.join(dir, 'z.sql'), 'select 1;');
  await cli('verify', '--target', 'memory', '--init-snapshot');
  expect(await cli('reconcile')).toMatchObject({ ok: false, requiresReview: true, pending: ['z'] });
  expect(db.prepare('select LOCAL_ONLY from AUTHOR').get()).toEqual({ LOCAL_ONLY: 'keep' });
});

it('reads historical fields after model changes and persists backfill controls across runtimes', async () => {
  const { createRuntime, dataStatus, historicalSchema, runShards } = await import('../src/index');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  const { migrationId } = await cli('generate', '-n', 'old');
  await cli('deploy');
  db.exec(
    "insert into AUTHOR(ID,NAME) values(1,'kept'); create table tgm_progress(job_id text primary key,digest text,position_value integer,finished integer)",
  );
  const historical = await historicalSchema(dir, 'sqlite', migrationId);
  expect(historical.declaration).toContain('"AUTHOR"');
  const open = () => createRuntime({ ...settings, models: ['./removed.ts'] }, process.cwd());
  const job = {
    id: 'fill',
    digest: 'a'.repeat(64),
    limit: 3,
    batch: async (_: unknown, n: number) => (n === 2 ? null : n + 1),
  };
  const first = await open();
  try {
    const past = historical.connect(first.executor);
    expect(await past.select('AUTHOR', ['NAME'], { ID: 1 })).toEqual([{ NAME: 'kept' }]);
    await expect(past.select('AUTHOR', ['NEW'], { ID: 1 })).rejects.toThrow();
    await first.migrator.data({ ...job, limit: 1 });
    await first.migrator.data({ ...job, control: 'pause' });
  } finally {
    await first.close();
  }
  const second = await open();
  try {
    expect(await dataStatus(second.executor, 'sqlite', 'fill', 2)).toMatchObject({
      state: 'paused',
      fraction: 0.5,
    });
    expect(await second.migrator.data(job)).toMatchObject({ state: 'paused' });
    await expect(
      second.migrator.data({ ...job, control: 'resume', verify: async () => false }),
    ).rejects.toThrow();
    expect((await second.migrator.data({ ...job, control: 'resume' })).done).toBe(true);
    await second.migrator.data({ ...job, id: 'cancel', control: 'cancel' });
    expect((await second.migrator.data({ ...job, id: 'cancel', control: 'resume' })).state).toBe(
      'cancelled',
    );
    const part = { migrator: second.migrator, job };
    expect((await runShards([part], 1, async () => false)).verified).toBe(false);
    await expect(runShards([part, part], 2, async () => true)).rejects.toThrow();
  } finally {
    await second.close();
  }
});
it('pins backups, scripts and row assertions before recovery', async () => {
  const { checksumOf } = await import('../src/store');
  const forward = 'create table recovered(n integer);insert into recovered values(1);';
  const restore = 'delete from recovered;';
  await writeFile(path.join(dir, 'one.sql'), forward);
  await cli('deploy');
  const base = path.join(dir, 'rollback');
  await mkdir(base);
  await writeFile(path.join(base, 'one.sql'), restore);
  await writeFile(path.join(base, 'copy'), 'data');
  await writeFile(
    path.join(base, 'one.recovery.json'),
    JSON.stringify({
      backup: 'copy',
      sha256: checksumOf('data'),
      forward: checksumOf(forward),
      restore: checksumOf(restore),
      verify: 'select count(*) = 1 as ok from recovered',
    }),
  );
  const { digest } = await cli('rollback', '--preview', '--recovery');
  expect(digest).toHaveLength(64);
  const apply = () => cli('rollback', '--recovery', '--digest', digest);
  await writeFile(path.join(base, 'copy'), 'other');
  expect((await apply()).ok).toBe(false);
  await writeFile(path.join(base, 'copy'), 'data');
  expect((await apply()).ok).toBe(false);
  expect(db.prepare('select * from recovered').all()).toEqual([{ n: 1 }]);
});
it('refuses unresolved generated references before publishing any file', async () => {
  const { writeModels } = await import('../src/model-merge');
  const generated =
    "export const A=model('A','id',class {id=prop.i32();owner=prop.m2o(Missing)},m=>m.table('A'));";
  await expect(writeModels(root, generated, true, true, () => {})).rejects.toThrow();
  await expect(readFile(path.join(root, 'A.mts'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it('discovers guarded workflows and cancels between SDK migrations without losing history', async () => {
  expect((await cli('guide', '--flow', 'recover')).steps.join(' ')).not.toContain('tgm resolve');
  expect((await cli('guide', '--flow', 'recover', '--outcome', 'bad')).ok).toBe(false);
  expect(
    (await cli('guide', '--flow', 'recover', '--outcome', 'applied')).steps,
  ).toMatchInlineSnapshot(`
   [
     "tgm status",
     "tgm validate",
     "tgm resolve --applied ID",
     "tgm validate",
     "tgm plan --pending --out review.json",
   ]
 `);
  for (const shell of ['bash', 'zsh', 'fish'])
    expect((await cli('completion', '--shell', shell)).script).toContain('central-history');
  const { migrationWorkflow } = await import('../src/sdk');
  await writeFile(path.join(dir, 'a.sql'), 'create table first(n integer);');
  await writeFile(path.join(dir, 'b.sql'), 'create table second(n integer);');
  const control = new AbortController();
  const result = await migrationWorkflow('deploy', ['--config', config], {
    signal: control.signal,
    onProgress: (e) => {
      if (e.kind === 'migration-applied') control.abort();
    },
  });
  expect(result.report.applied).toEqual(['a']);
  expect(result.exitCode).toBe(1);
  expect((await cli('deploy')).applied).toEqual(['b']);
});
it('keeps CLI discovery in both help pages', async () => {
  for (const lang of ['en', 'zh-CN']) {
    const lines: string[] = [];
    await run(['help', '--lang', lang], root, { log: (s) => lines.push(s) });
    expect(
      lines
        .join('\n')
        .split('\n')
        .filter((line) => /^ {2}(guide --interactive|completion|central-history) /.test(line))
        .map((line) => line.trim().split(/\s{2,}/)[0]),
    ).toEqual([
      'guide --interactive | --flow adopt|prepare|recover',
      'completion --shell bash|zsh|fish',
      'central-history',
    ]);
  }
});
it('links entity and dependency navigation and compares selected versions offline', async () => {
  const { migrationId } = await cli('generate');
  const file = path.join(root, 'er.html');
  expect(
    (await cli('graph', '--left', migrationId, '--right', migrationId, '--out', file)).ok,
  ).toBe(true);
  const page = await readFile(file, 'utf8');
  expect(page).toContain('Entity relationships');
  expect(page).toContain('No schema changes');
  expect(page).not.toContain('<script');
  expect((await cli('graph', '--left', 'missing', '--right', migrationId, '--out', file)).ok).toBe(
    false,
  );
});
it('bounds metric labels and isolates optional export errors', async () => {
  const { telemetry, prometheusSink } = await import('../src/telemetry');
  const lost = vi.fn();
  const outputs: string[] = [];
  const sink = prometheusSink(async (body) => {
    outputs.push(body);
    throw Error('secret');
  }, lost);
  for (const tenant of ['one', 'two'])
    await telemetry(root, null, sink, tenant).track('deploy', async () => true);
  expect(lost).toHaveBeenCalledTimes(2);
  expect(outputs.join('')).not.toMatch(/one|two|secret|target|actor|tenant/);
  expect(outputs[0]).toContain('tgm_last_duration_seconds{operation="deploy"}');
});
it('uses the database collation for keyed batches and notices late writes on verification', async () => {
  const { createRuntime } = await import('../src/index');
  const settings = JSON.parse((await readFile(config, 'utf8')).slice('export default '.length));
  db.exec(
    "create table tgm_progress(job_id text primary key,digest text,position_value integer,finished integer,position_key text);create table source(k text collate nocase primary key,seen integer default 0);insert into source(k) values ('a'),('B')",
  );
  const runtime = await createRuntime(settings, process.cwd());
  const delays: number[] = [];
  try {
    const job: import('../src/data').DataJob = {
      id: 'ordered',
      keyed: true,
      limit: 2,
      digest: 'b'.repeat(64),
      batch: async (tx, key) => {
        const rows = (
          await tx.query('select k from source where k>? order by k limit 1', [key?.[0] ?? ''])
        ).rows;
        if (!rows.length) return null;
        await tx.query('update source set seen=1 where k=?', [rows[0]!.k]);
        return [String(rows[0]!.k)];
      },
      ordered: async (tx, prev, next) =>
        (await tx.query('select ? collate nocase < ? as ok', [prev[0], next[0]])).rows[0]?.ok === 1,
      delay: (_, n) => {
        delays.push(n);
        return 0;
      },
      verify: async (tx) => !(await tx.query('select 1 from source where seen=0')).rows.length,
    };
    expect((await runtime.migrator.data(job)).cursor).toBe(2);
    expect(delays).toEqual([1]);
    db.exec("insert into source(k) values ('0')");
    await expect(runtime.migrator.data(job)).rejects.toThrow();
    expect(db.prepare('select finished from tgm_progress').get()).toEqual({ finished: 0 });
    db.exec('update source set seen=1 where seen=0');
    expect((await runtime.migrator.data(job)).done).toBe(true);
  } finally {
    await runtime.close();
  }
});
