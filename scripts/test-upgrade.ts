// Test real published history against the local binary, without touching the workspace database.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cwd = await mkdtemp(path.join(tmpdir(), 'tgm-upgrade-'));
const current = path.join(cwd, 'dist/bin.mjs');
const run = (bin: string, ...args: string[]) =>
  execFileSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
try {
  await cp(fileURLToPath(new URL('../dist/', import.meta.url)), path.join(cwd, 'dist'), {
    recursive: true,
  });
  await writeFile(
    path.join(cwd, 'package.json'),
    JSON.stringify({ private: true, type: 'module' }),
  );
  execFileSync(
    'npm',
    [
      'install',
      '--no-fund',
      '--no-audit',
      'ts-grm-migrate@0.1.0-alpha.11',
      'proper-lockfile',
      'picomatch',
      '@ts-grm/core@0.0.13',
      '@ts-grm/sql@0.0.13',
      'better-sqlite3@13.0.3',
    ],
    { cwd },
  );
  const old = path.join(cwd, 'node_modules/.bin/tgm');
  const model = path.join(cwd, 'model.ts');
  const file = path.join(cwd, 'ts-grm-migrate.config.mjs');
  await writeFile(
    model,
    "import {model,prop} from '@ts-grm/core'; export const Item=model('Item','id',class {id=prop.i32(); name=prop.text();});",
  );
  for (const mode of ['dev', 'baseline']) {
    await writeFile(
      file,
      `export default {dialect:'sqlite',database:{file:'./${mode}.db'},models:['./model.ts'],migrationsDir:'./${mode}'}`,
    );
    if (mode === 'baseline') run(old, 'push');
    run(old, mode);
    const folder = path.join(cwd, mode);
    const first = path.join(folder, (await readdir(folder))[0]!);
    const bytes = await readFile(first);
    assert.match(run(current, 'verify', '--target', 'memory', '--init-snapshot'), /Verified 1/);
    assert.deepEqual(await readFile(first), bytes);
    assert.deepEqual(JSON.parse(run(current, 'deploy', '--strict', '--json')).applied, []);
    run(current, 'diff');

    const sql = (statement: string) =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import Database from 'better-sqlite3';const db=new Database('${mode}.db');db.exec(${JSON.stringify(statement)});db.close();`,
        ],
        { cwd },
      );
    // A conflicting application row blocks a data migration until reconciled.
    const id = 'zz_seed';
    sql("insert into ITEM(ID,NAME) values (1,'conflict')");
    await writeFile(path.join(folder, `${id}.sql`), "insert into ITEM(ID,NAME) values (1,'seed');");
    assert.throws(() => run(current, 'deploy', '--strict'));
    sql('update ITEM set ID=2 where ID=1');
    assert.throws(() => run(current, 'deploy', '--strict'));
    run(current, 'resolve', '--rolled-back', id);
    const results = await Promise.all(
      [1, 2].map(async () => {
        try {
          const result = await promisify(execFile)(
            process.execPath,
            [current, 'deploy', '--strict', '--json'],
            { cwd },
          );
          return JSON.parse(result.stdout).applied as string[];
        } catch (error) {
          const report = JSON.parse((error as { stdout: string }).stdout);
          assert.equal(report.diagnostic, 'lock_busy');
          return [];
        }
      }),
    );
    assert.deepEqual(results.flat(), [id]);
    assert.deepEqual(JSON.parse(run(current, 'deploy', '--strict', '--json')).applied, []);
    run(current, 'verify', '--target', 'memory', '--init-snapshot');
    run(current, 'diff');
    assert.deepEqual(await readFile(first), bytes);
  }
  // Exercise database-first onboarding in a new process to avoid sharing entity registries.
  await writeFile(
    file,
    "export default {dialect:'sqlite',database:{file:'./pull.db'},models:['./pulled.ts'],migrationsDir:'./pulled'}",
  );
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import Database from 'better-sqlite3';const db=new Database('pull.db');db.exec("create table ITEM(ID integer not null primary key,NAME text not null);insert into ITEM values (1,'keep')");db.close();`,
    ],
    { cwd },
  );
  run(current, 'pull', '--out', 'pulled.ts', '--write');
  run(current, 'baseline');
  run(current, 'verify', '--target', 'memory', '--init-snapshot');
  const out = path.join(cwd, 'pulled.ts');
  await writeFile(
    out,
    (await readFile(out, 'utf8')).replace(
      'name = prop.text();',
      'name = prop.text(); age = prop.i32().nullable();',
    ),
  );
  run(current, 'generate', '-n', 'age');
  run(current, 'deploy', '--strict');
  run(current, 'check');
  run(current, 'verify', '--target', 'memory');
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import Database from 'better-sqlite3';const db=new Database('pull.db');if(db.prepare('select name from item where id=1').pluck().get()!=='keep')process.exit(1);db.close();`,
    ],
    { cwd },
  );
  await appendFile(out, '\n// custom');
  assert.throws(() => run(current, 'pull', '--out', 'pulled.ts', '--write'), /Refusing/);
  console.log(
    'PASS: alpha.11 SQL history, baseline, recovery, concurrent deploy, offline generation and pull with data preservation',
  );
} finally {
  await rm(cwd, { recursive: true, force: true });
}
