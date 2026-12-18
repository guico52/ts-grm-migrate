/**
 * 隔离安装验证：只安装 ts-grm-migrate，不安装 @ts-grm/*，
 * 证明 `ts-grm-migrate/ddl` 既能通过类型检查，也能在运行时生成 SQL。
 *
 * 这是 issue #1 验收标准里“只装新入口”的用例。与 test-package.ts 不同，
 * 这里故意不提供 @ts-grm/core 与 @ts-grm/sql：只要 DDL 子路径的 .d.mts
 * 或运行时图重新引用上游，这个脚本就会失败。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(path.join(tmpdir(), 'tgm-ddl-package-'));

function run(command: string, args: readonly string[], cwd: string = dir): string {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

try {
  // 固定先构建：pack 里的 dist 必须来自当前源码，而不是上一次留下的产物。
  run('corepack', ['yarn', 'build'], root);
  const archive = path.join(dir, 'migrate.tgz');
  console.log(run('corepack', ['yarn', 'pack', '--out', archive], root));

  const app = path.join(dir, 'consumer');
  await mkdir(app);
  await writeFile(
    path.join(app, 'package.json'),
    JSON.stringify({
      name: 'ddl-consumer',
      private: true,
      type: 'module',
      dependencies: { 'ts-grm-migrate': `file:${archive}` },
      devDependencies: { typescript: '5.9.3' },
    }),
  );
  // 普通安装：@ts-grm/* 已标记为 optional peer，npm 7+ 不会自动安装它们。
  // 这里不再使用 --legacy-peer-deps，确保验证的是默认安装体验。
  console.log(run('npm', ['install', '--no-audit', '--no-fund'], app));
  assert.equal(
    await exists(path.join(app, 'node_modules/@ts-grm')),
    false,
    'optional peers must not be installed by default',
  );
  const lock = JSON.parse(await readFile(path.join(app, 'package-lock.json'), 'utf8'));
  const locked = Object.keys(lock.packages ?? {}).filter((name) => name.includes('@ts-grm/'));
  assert.deepEqual(locked, [], 'package-lock must not resolve @ts-grm/*');

  await writeFile(
    path.join(app, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
      include: ['main.ts'],
    }),
  );
  await writeFile(
    path.join(app, 'main.ts'),
    `import { PostgresDdlGenerator, SqliteDdlGenerator, SchemaDiffer, emptySchema, toSnapshot, fromSnapshot, planRisks } from 'ts-grm-migrate/ddl';\nimport type { Column, Schema } from 'ts-grm-migrate/ddl';\n\nconst id: Column = {\n  name: 'ID', type: 'integer', nullable: false, length: undefined, default: undefined,\n  autoIncrement: true, autoIncrementManaged: true, ordinal: 1, comment: undefined,\n};\nconst target: Schema = {\n  tables: [{\n    name: 'USER', columns: [id], indexes: [],\n    constraints: [{ kind: 'PRIMARY_KEY', name: undefined, columns: ['ID'], implicit: undefined }],\n  }],\n};\nconst restored = fromSnapshot(toSnapshot(target));\nconst diff = new SchemaDiffer().diff(emptySchema(), restored);\nconst sqlite = new SqliteDdlGenerator().statements(new SchemaDiffer('sqlite').diff(emptySchema(), restored));\nif (!sqlite.length || planRisks(diff, 'postgres').length) throw new Error('unexpected plan');\nconst sql: ReadonlyArray<string> = new PostgresDdlGenerator().statements(diff);\nif (sql.length === 0) throw new Error('expected SQL');\nconsole.log('consumer ok', sql.length);\n`,
  );

  console.log(
    run(process.execPath, [path.join(app, 'node_modules/typescript/bin/tsc'), '--noEmit'], app),
  );

  // 无 Node 环境 smoke test：以浏览器为目标的打包器必须能解析入口。
  // 任何 node:* / 裸名内建模块都会在这里变成构建错误。
  // 直接调用 esbuild 的 JS API，不依赖 .bin 链接或提升布局。
  await esbuild({
    absWorkingDir: app,
    entryPoints: [path.join(app, 'main.ts')],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    outfile: path.join(app, 'bundle.mjs'),
    logLevel: 'silent',
  });

  // 非 Node 运行时 smoke test（Bun 不在时跳过）。
  try {
    const bunOutput = run('bun', ['run', 'main.ts'], app);
    assert.match(bunOutput, /consumer ok/);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    console.log('bun not found; skipping non-Node runtime smoke test');
  }

  const output = run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import('ts-grm-migrate/ddl').then((m) => {
        const id = { name: 'ID', type: 'integer', nullable: false, length: undefined, default: undefined, autoIncrement: true, autoIncrementManaged: true, ordinal: 1, comment: undefined };
        const target = { tables: [{ name: 'USER', columns: [id], indexes: [], constraints: [{ kind: 'PRIMARY_KEY', name: undefined, columns: ['ID'], implicit: undefined }] }] };
        const diff = new m.SchemaDiffer().diff(m.emptySchema(), target);
        console.log(new m.PostgresDdlGenerator().statements(diff).join('\\n'));
      });`,
    ],
    app,
  );
  assert.match(output, /create table "USER"/);
  assert.match(output, /generated by default as identity/);
  console.log('ddl package isolation: ok');
} finally {
  await rm(dir, { recursive: true, force: true });
}
