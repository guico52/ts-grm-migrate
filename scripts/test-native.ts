// Invoke through npm run to use npm's own JS entry on Windows as well as Unix.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const npm = process.env.npm_execpath;
assert(npm && /npm-cli\.js$/.test(npm), 'Use npm run test:native');
const cwd = await mkdtemp(path.join(tmpdir(), 'tgm native 中文 '));
const run = (...args: string[]) =>
  execFileSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 180000 });
try {
  const packed = execFileSync(
    process.execPath,
    [npm, 'pack', '--ignore-scripts', '--json', '--pack-destination', cwd],
    { encoding: 'utf8' },
  );
  const archive = JSON.parse(packed)[0].filename;
  await writeFile(
    path.join(cwd, 'package.json'),
    JSON.stringify({
      private: true,
      type: 'module',
      dependencies: {
        'ts-grm-migrate': `file:./${archive}`,
        'old-migrate': 'npm:ts-grm-migrate@0.1.0-alpha.11',
        '@ts-grm/core': '0.0.13',
        '@ts-grm/sql': '0.0.13',
        'better-sqlite3': '13.0.3',
      },
    }),
  );
  run(npm, 'install', '--no-fund', '--no-audit');
  const current = path.join('node_modules', 'ts-grm-migrate', 'dist', 'bin.mjs');
  const old = path.join('node_modules', 'old-migrate', 'dist', 'bin.mjs');
  const model = '模型 # %.mts';
  await writeFile(
    path.join(cwd, model),
    "import {model,prop} from '@ts-grm/core';export const Item=model('Item','id',class {id=prop.i32(); name=prop.text();});",
  );
  await writeFile(
    path.join(cwd, 'ts-grm-migrate.config.mjs'),
    `export default {dialect:'sqlite',database:{file:'./app.db'},models:['./${model}'],migrationsDir:'./history'}`,
  );
  run(old, 'dev', '-n', 'initial');
  const dir = path.join(cwd, 'history');
  const first = path.join(dir, (await readdir(dir))[0]!);
  const bytes = await readFile(first);
  run(
    '--input-type=module',
    '-e',
    `import DB from 'better-sqlite3';new DB('app.db').exec("insert into ITEM(ID,NAME) values(1,'keep')")`,
  );
  run(current, 'verify', '--target', 'memory', '--init-snapshot');
  assert.equal(JSON.parse(run(current, 'doctor', '--json')).ok, true);
  assert.deepEqual(JSON.parse(run(current, 'deploy', '--strict', '--json')).applied, []);
  run(current, 'diff');
  assert.deepEqual(await readFile(first), bytes);
  run(
    '--input-type=module',
    '-e',
    `import DB from 'better-sqlite3';if(new DB('app.db').prepare('select NAME from ITEM where ID=1').pluck().get()!=='keep')process.exit(1)`,
  );
  console.log(
    process.platform,
    process.version,
    'PASS clean install, native model paths, SQLite upgrade and data preservation',
  );
} finally {
  await rm(cwd, { recursive: true, force: true });
}
