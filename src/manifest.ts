import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { historyState } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import { reviewFile } from './review.js';
import type { Schema } from './schema/model.js';
import { checksumOf, type MigrationFile } from './store.js';

export function manifestPath(cwd: string, value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    !value.endsWith('.json') ||
    value.endsWith('.snapshot.json')
  )
    throw diagnostic('plan_path');
  return path.resolve(cwd, value);
}

export function manifest(
  config: MigrateConfig,
  files: readonly MigrationFile[],
  points: Map<string, Schema>,
  applied: number | readonly string[],
  model: Schema,
) {
  if (typeof applied !== 'number' && !Array.isArray(applied)) throw diagnostic('plan_changed');
  if (
    typeof applied === 'number' &&
    (!Number.isSafeInteger(applied) || applied < 0 || applied > files.length)
  )
    throw diagnostic('plan_changed');
  const state = historyState(
    files,
    typeof applied === 'number' ? files.slice(0, applied).map((f) => f.id) : applied,
  );
  const linear = state.applied.every((f, i) => files[i]?.id === f.id);
  const dialect = config.dialect ?? 'postgres';
  const scope = [
    ...(config.project ? [config.project] : []),
    config.schema ?? (dialect === 'oracle' ? config.database.user?.toUpperCase() : null),
    (config.excludeTables ?? []).map((p) => (typeof p === 'string' ? p : [p.source, p.flags])),
  ];
  const body = {
    version: linear ? 1 : 2,
    dialect,
    applied: linear ? state.applied.length : state.applied.map((f) => f.id),
    scope: checksumOf(JSON.stringify(scope)),
    model: checksumOf(JSON.stringify(model)),
    history: files.map((f) => [
      f.id,
      f.checksum,
      points.has(f.id) ? checksumOf(JSON.stringify(points.get(f.id))) : null,
    ]),
    pending: state.pending.map((f) => reviewFile(f, dialect)),
  };
  return { ...body, digest: checksumOf(JSON.stringify(body)) };
}
export type Manifest = ReturnType<typeof manifest>;
function envelope(plan: Manifest, verified: boolean) {
  return { verified, plan, checksum: checksumOf(JSON.stringify([verified, plan])) };
}
export async function writeManifest(file: string, plan: Manifest, verified: boolean) {
  await writeFile(file, `${JSON.stringify(envelope(plan, verified), null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
}

export async function matchManifest(
  file: string,
  verified: boolean,
  build: (applied: number | readonly string[]) => Manifest,
) {
  const raw = await readFile(file, 'utf8');
  let data: { plan: Manifest };
  try {
    data = JSON.parse(raw);
  } catch {
    throw diagnostic('plan_changed');
  }
  const plan = build(data?.plan?.applied);
  if (JSON.stringify(data) !== JSON.stringify(envelope(plan, verified)))
    throw diagnostic('plan_changed');
  return plan;
}

export function assertFiles(expected: readonly MigrationFile[], actual: readonly MigrationFile[]) {
  if (
    expected.length !== actual.length ||
    expected.some((f, i) => f.id !== actual[i]?.id || f.checksum !== actual[i]?.checksum)
  )
    throw diagnostic('plan_changed');
}
