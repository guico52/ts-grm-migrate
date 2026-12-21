import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const { run }: typeof import('../src/cli') = await import(
  new URL('../dist/index.mjs', import.meta.url).href
);
const root = await mkdtemp(path.join(tmpdir(), 'tgm-scale-'));
const db = new Database(path.join(root, 'scale.db'));
const dir = path.join(root, 'history');
const config = path.join(root, 'config.mjs');
const script = path.join(root, 'batch.mts');
const timings: Record<string, number> = {};
async function cli(label: string, ...args: string[]) {
  const logs: string[] = [];
  const start = performance.now();
  const code = await run([...args, '--json', '--config', config], process.cwd(), {
    log: (line) => logs.push(line),
  });
  timings[label] = Math.round(performance.now() - start);
  assert.equal(code, 0, logs[0]);
  return JSON.parse(logs[0]!);
}
try {
  await mkdir(dir);
  await writeFile(
    config,
    'export default ' +
      JSON.stringify({
        dialect: 'sqlite',
        database: { file: db.name },
        models: ['./tests/model/model.ts'],
        migrationsDir: dir,
        lockPath: path.join(root, 'lock'),
      }),
  );
  db.exec(
    'create table items(id integer primary key,n integer not null);with recursive seq(i) as(values(1) union all select i+1 from seq where i<1000000) insert into items select i,0 from seq; create table log(id integer primary key)',
  );
  for (let i = 1; i <= 1000; i++)
    await writeFile(
      path.join(dir, String(i).padStart(4, '0') + '.sql'),
      `insert into log values(${i});`,
    );
  await cli('prepare', 'create', '-n', 'progress', '--progress-table');
  assert.equal((await cli('deploy', 'deploy')).applied.length, 1001);
  assert.equal((await cli('validate', 'validate')).pending.length, 0);
  assert.equal((await cli('redeploy', 'deploy')).applied.length, 0);
  assert.equal(db.prepare('select count(*) from log').pluck().get(), 1000);
  await writeFile(
    script,
    `export default async(db,cursor)=>{
 if(cursor===1000000)return null;
 await db.query("update items set n=n+1 where id>? and id<=?",[cursor,cursor+10000]);
 return cursor+10000;
 }`,
  );
  const data = [
    'data',
    '--id',
    'scale',
    '--script',
    script,
    '--lockfile',
    'yarn.lock',
    '--batches',
  ];
  assert.equal((await cli('partial', ...data, '50')).cursor, 500000);
  assert.equal((await cli('resume', ...data, '51')).done, true);
  assert.equal((await cli('retry', ...data, '1')).batches, 0);
  assert.equal(db.prepare('select count(*) from items where n=1').pluck().get(), 1000000);
  console.log(
    JSON.stringify({
      timingsMs: timings,
      maxRssKiB: process.resourceUsage().maxRSS,
      rows: 1000000,
      files: 1001,
    }),
  );
} finally {
  db.close();
  await rm(root, { recursive: true, force: true });
}
