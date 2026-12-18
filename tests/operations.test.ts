import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
