// Invoke through npm run to use npm's own JS entry on Windows as well as Unix.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const npm = process.env.npm_execpath;
assert(npm && /npm-cli\.js$/.test(npm), 'Use npm run test:native');
// Use the same canonical path as the model loader. Windows TEMP may use an
// 8.3 alias, which can split the ORM registry across two module URLs.
const cwd = await realpath(
  await mkdtemp(path.join(process.env.RUNNER_TEMP || tmpdir(), 'tgm native 中文 ')),
);
let stage = 'pack';
function run(label: string, ...args: string[]) {
  stage = label;
  return execFileSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 180000 });
}
function reportFailure(label: string, error: unknown) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  const failure = error as NodeJS.ErrnoException & { status?: number; stderr?: string };
  const codes =
    String(failure.stderr ?? '').match(/\b(?:ERR_[A-Z_]+|E[A-Z]{3,}|SQLITE_[A-Z_]+)\b/g) ?? [];
  console.error(
    `::error title=Native upgrade::${label} failed (${failure.syscall?.split(' ')[0] ?? 'command'} ${failure.code ?? failure.status ?? 'unknown'}). ${[...new Set(codes)].slice(0, 5).join(', ')}`,
  );
}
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
  run('clean install', npm, 'install', '--no-fund', '--no-audit');
  const current = path.join(cwd, 'node_modules', 'ts-grm-migrate', 'dist', 'bin.mjs');
  const old = path.join(cwd, 'node_modules', 'old-migrate', 'dist', 'bin.mjs');
  const model = '模型 # %.mts';
  await writeFile(
    path.join(cwd, model),
    "import {model,prop} from '@ts-grm/core';export const Item=model('Item','id',class {id=prop.i32(); name=prop.text();});",
  );
  await writeFile(
    path.join(cwd, 'ts-grm-migrate.config.mjs'),
    `export default {dialect:'sqlite',database:{file:'./app.db'},models:['./${model}'],migrationsDir:'./history'}`,
  );
  const output = run('alpha.11 migration', old, 'dev', '-n', 'initial');
  stage = output.includes('_initial') ? 'read generated history' : 'alpha.11 produced no migration';
  const dir = path.join(cwd, 'history');
  const entries = (await readdir(dir)).filter((name) => name.endsWith('_initial.sql'));
  assert.equal(entries.length, 1, output);
  stage = 'read initial SQL';
  const first = path.join(dir, entries[0]!);
  const bytes = await readFile(first);
  run(
    'insert fixture',
    '--input-type=module',
    '-e',
    `import DB from 'better-sqlite3';new DB('app.db').exec("insert into ITEM(ID,NAME) values(1,'keep')")`,
  );
  run('verify', current, 'verify', '--target', 'memory', '--init-snapshot');
  assert.equal(JSON.parse(run('doctor', current, 'doctor', '--json')).ok, true);
  assert.deepEqual(JSON.parse(run('deploy', current, 'deploy', '--strict', '--json')).applied, []);
  run('diff', current, 'diff');
  stage = 'verify history bytes';
  assert.deepEqual(await readFile(first), bytes);
  run(
    'verify preserved row',
    '--input-type=module',
    '-e',
    `import DB from 'better-sqlite3';if(new DB('app.db').prepare('select NAME from ITEM where ID=1').pluck().get()!=='keep')process.exit(1)`,
  );
  console.log(
    process.platform,
    process.version,
    'PASS clean install, native model paths, SQLite upgrade and data preservation',
  );
} catch (error) {
  reportFailure(stage, error);
  throw error;
} finally {
  // Windows may briefly retain handles on freshly installed native modules.
  await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch((error) => {
    reportFailure('cleanup', error);
    throw error;
  });
}
