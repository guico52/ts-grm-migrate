import { execFile } from 'node:child_process';
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { inventory, signature } from './artifacts.js';
import type { DatabaseConfig, MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { manifest, matchManifest } from './manifest.js';
import { createRuntime } from './runtime.js';
import type { Schema } from './schema/model.js';
import { checksumOf, FileMigrationStore, type MigrationFile } from './store.js';
import { telemetry } from './telemetry.js';
import { deploymentGuard } from './workflow.js';

const launcher = `import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const load=name=>readFile(new URL(name.split('/').map(encodeURIComponent).join('/'),import.meta.url));
const manifest=await load('checksums.json');
if(hash(manifest)!==process.env.TGM_BUNDLE_SHA)throw Error('Bundle digest mismatch');
for(const [name,digest] of Object.entries(JSON.parse(manifest))){
 if(hash(await load(name))!==digest)throw Error('Bundle content mismatch');
}
const {deployBundle}=await import('./dist/index.mjs');
const result=await deployBundle(import.meta.dirname,JSON.parse(process.env.TGM_DATABASE),process.env.TGM_ACCEPT_RISK);
console.log(JSON.stringify({applied:result.applied,drift:result.drift.map(d=>d.table)}));
if(result.drift.length)process.exitCode=1;
`;
export async function buildBundle(
  config: MigrateConfig,
  output: string,
  input: string,
  files: MigrationFile[],
  points: Map<string, Schema>,
  model: Schema,
  options: { offline: boolean; key?: string } = { offline: false },
) {
  const dialect = config.dialect ?? 'postgres';
  const plan = await matchManifest(input, true, (n) => manifest(config, files, points, n, model));
  const driver = {
    sqlite: 'better-sqlite3',
    postgres: 'pg',
    mysql: 'mysql2',
    mssql: 'mssql',
    oracle: 'oracledb',
  }[dialect];
  const dependencies: Record<string, string> = {};
  for (const pkg of ['@ts-grm/core', '@ts-grm/sql', 'proper-lockfile', 'picomatch', driver]) {
    const location = findPackageJSON(pkg, import.meta.url);
    if (!location) throw diagnostic('bundle_invalid');
    dependencies[pkg] = JSON.parse(await readFile(location, 'utf8')).version;
  }
  const dist = path.resolve(import.meta.dirname, '../dist');
  await mkdir(output);
  const save = (name: string, data: unknown) =>
    writeFile(path.join(output, name), JSON.stringify(data), { flag: 'wx' });
  await mkdir(path.join(output, 'dist'));
  for (const name of await readdir(dist))
    if (name.endsWith('.mjs'))
      await copyFile(path.join(dist, name), path.join(output, 'dist', name));
  await save('package.json', { private: true, type: 'module', dependencies });
  await promisify(execFile)(
    'npm',
    ['install', '--ignore-scripts', '--package-lock-only', '--no-audit', '--no-fund'],
    { cwd: output },
  );
  await writeFile(path.join(output, 'deploy.mjs'), launcher);
  await save('target.json', {
    model,
    dialect,
    schema: config.schema,
    excludeTables: config.excludeTables?.map((x) =>
      typeof x === 'string' ? x : [x.source, x.flags],
    ),
  });
  await copyFile(input, path.join(output, 'review.json'));
  const dir = path.join(output, 'migrations');
  await mkdir(dir);
  const store = new FileMigrationStore(dir, dialect);
  for (const file of files) {
    if (!/^[A-Za-z0-9_.-]+$/.test(file.id)) throw diagnostic('bundle_invalid');
    await store.write(file);
    const point = points.get(file.id);
    if (point) {
      const { checkpoint, publishCheckpoint } = await import('./checkpoints.js');
      await publishCheckpoint(
        dir,
        checkpoint(files.slice(0, files.indexOf(file) + 1), dialect, point),
      );
    }
  }
  const packed = await store.loadHistory();
  await matchManifest(path.join(output, 'review.json'), true, (n) =>
    manifest(config, packed.files, packed.points, n, model),
  );
  const lock = JSON.parse(await readFile(path.join(output, 'package-lock.json'), 'utf8'));
  await save('sbom.json', {
    format: 'tgm-inventory-v1',
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    packages: Object.entries(lock.packages)
      .filter(([name]) => name)
      .map(([name, p]) => ({
        name,
        version: (p as { version: string }).version,
        integrity: (p as { integrity: string }).integrity,
      })),
  });
  if (options.offline) {
    await promisify(execFile)('npm', ['ci', '--no-audit', '--no-fund', '--no-bin-links'], {
      cwd: output,
    });
    await copyFile(process.execPath, path.join(output, path.basename(process.execPath)));
    await writeFile(
      path.join(output, 'Dockerfile'),
      'FROM node:24-bookworm-slim\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["./node","deploy.mjs"]\n',
    );
  }
  const checks = await inventory(output);
  await save('checksums.json', checks);
  if (options.key)
    await writeFile(
      path.join(output, 'signature.ed25519'),
      await signature(options.key, JSON.stringify(checks)),
      { flag: 'wx' },
    );
  return { digest: plan.digest, bundleDigest: checksumOf(JSON.stringify(checks)) };
}

export async function deployBundle(
  dir: string,
  database: DatabaseConfig,
  approval?: string,
  guards: import('./write-policy.js').WriteGuards = {},
) {
  const { model, dialect, schema, excludeTables } = JSON.parse(
    await readFile(path.join(dir, 'target.json'), 'utf8'),
  );
  const config: MigrateConfig = {
    signedApproval: guards.signedApproval,
    writePolicy: guards.writePolicy,
    verifyTarget: guards.verifyTarget,
    models: [],
    database,
    dialect,
    schema,
    migrationsDir: 'migrations',
    lockPath: path.join(tmpdir(), `tgm-bundle-${checksumOf(path.resolve(dir))}`),
    excludeTables: excludeTables?.map((x: string | [string, string]) =>
      typeof x === 'string' ? x : new RegExp(...x),
    ),
  };
  const observer = telemetry(
    process.cwd(),
    checksumOf(await readFile(path.join(dir, 'checksums.json'), 'utf8')),
    guards.auditSink,
  );
  const runtime = await createRuntime(config, dir, {
    signed: observer.signed,
    metrics: observer.metrics,
    source: 'bundle',
    frozenTarget: model,
  });
  try {
    return await observer.track(
      'bundle',
      () =>
        runtime.migrator.deploy(
          deploymentGuard(
            config,
            dir,
            runtime,
            path.join(dir, 'review.json'),
            approval,
            observer.verified,
          ),
        ),
      (result) => result.drift.length > 0,
    );
  } finally {
    await runtime.close();
  }
}
