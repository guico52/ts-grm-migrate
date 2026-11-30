// 隔离环境下的历史依赖版本检查；绝不改写工作区或 lockfile。

import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const versions = process.argv.slice(2);
if (!versions.length || versions.some((v) => !/^\d+\.\d+\.\d+$/.test(v))) {
  throw new Error('Usage: node scripts/test-compatibility.ts 0.0.12 0.0.13');
}
const scratch = await mkdtemp(path.join(tmpdir(), 'tgm-compat-'));
const patchVersion: string = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  .devDependencies['ts-grm-patches'];

interface Check {
  readonly passed: boolean;
  readonly output: string;
}

interface Result {
  readonly version: string;
  readonly patches?: string;
  readonly sqlCoreDependency?: string;
  readonly types?: Check;
  readonly tests?: Check;
  readonly install?: Check;
}

const results: Array<Result> = [];
const env = { ...process.env };
if (env.COMPAT_DATABASES !== '1') {
  for (const name of ['PG_HOST', 'MYSQL_HOST', 'MSSQL_HOST', 'ORACLE_HOST']) delete env[name];
}
function run(cmd: string, args: readonly string[], cwd: string): Check {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return { passed: r.status === 0, output: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ?? ''}` };
}
try {
  // 构建一次：临时目录会复制 dist，供依赖构建产物的测试（CLI / seed / DDL 入口隔离）使用。
  const built = run('corepack', ['yarn', 'build'], root);
  if (!built.passed) {
    console.error(`build failed\n${built.output}`);
    throw new Error('build failed before compatibility checks');
  }
  for (const version of versions) {
    const cwd = path.join(scratch, version);
    await mkdir(cwd);
    await writeFile(
      path.join(cwd, 'package.json'),
      JSON.stringify({ private: true, type: 'module' }),
    );
    const patches = version === '0.0.13'; // 配套包已发布版本的 peer 范围。
    const install = run(
      'npm',
      [
        'install',
        '--ignore-scripts',
        '--omit=optional',
        '--no-audit',
        '--no-fund',
        `@ts-grm/core@${version}`,
        `@ts-grm/sql@${version}`,
        ...(patches ? [`ts-grm-patches@${patchVersion}`] : []),
      ],
      cwd,
    );
    if (!install.passed) {
      console.error(`${version}: dependency installation failed\n${install.output}`);
      results.push({ version, install });
      continue;
    }
    // 历史版本的 @ts-grm/sql 可能被 npm 装上另一份嵌套的 core，这里如实记录。
    const sql = JSON.parse(
      await readFile(path.join(cwd, 'node_modules/@ts-grm/sql/package.json'), 'utf8'),
    );
    for (const entry of await readdir(path.join(root, 'node_modules'))) {
      if (entry === '@ts-grm' || entry === 'ts-grm-patches' || entry === '.package-lock.json')
        continue;
      try {
        await readFile(path.join(cwd, 'node_modules', entry, 'package.json'));
        continue;
      } catch {
        /* 只链接缺失的测试工具。 */
      }
      try {
        await symlink(
          path.join(root, 'node_modules', entry),
          path.join(cwd, 'node_modules', entry),
          'dir',
        );
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    for (const entry of ['src', 'tests', 'scripts', 'dist', 'tsconfig.json', 'vitest.config.ts']) {
      await cp(path.join(root, entry), path.join(cwd, entry), { recursive: true });
    }
    if (!patches) {
      for (const file of ['patches.test.ts', 'patches-postgres.test.ts', 'patches-mysql.test.ts'])
        await rm(path.join(cwd, 'tests', file));
    }
    const types = run(
      process.execPath,
      [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit'],
      cwd,
    );
    const tests = run(
      process.execPath,
      [
        path.join(root, 'node_modules/vitest/vitest.mjs'),
        'run',
        '--exclude',
        'tests/manual-postgres.test.ts',
      ],
      cwd,
    );
    results.push({
      version,
      patches: patches ? patchVersion : 'outside companion peer range',
      sqlCoreDependency: sql.dependencies?.['@ts-grm/core'],
      types,
      tests,
    });
    console.log(
      `${version}: types=${types.passed ? 'PASS' : 'FAIL'} tests=${tests.passed ? 'PASS' : 'FAIL'} patches=${patches ? patchVersion : 'not supported'}`,
    );
    console.log(
      tests.output
        .split('\n')
        .filter((line) => /Test Files|Tests\s/.test(line))
        .join('\n'),
    );
    if (!types.passed) console.error(types.output);
    if (!tests.passed) console.error(tests.output.slice(-16000));
  }
  const output =
    process.env.COMPAT_REPORT ?? path.join(tmpdir(), `tgm-compatibility-${process.pid}.json`);
  await writeFile(output, JSON.stringify({ node: process.version, results }, null, 2));
  console.log(`Report: ${output}`);
  if (results.some((r) => !r.types?.passed || !r.tests?.passed)) process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
