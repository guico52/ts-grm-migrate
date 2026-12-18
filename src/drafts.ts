import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { manifest } from './manifest.js';
import type { Schema } from './schema/model.js';
import { checksumOf, FileMigrationStore, type MigrationFile } from './store.js';

export function draftBase(
  config: MigrateConfig,
  files: readonly MigrationFile[],
  points: Map<string, Schema>,
  id: string,
) {
  return JSON.stringify({
    id,
    parent: manifest(config, files, points, files.length, { tables: [] }).digest,
  });
}

export async function saveDraft(dir: string, id: string, base: string, sql: string) {
  const folder = path.join(dir, '.drafts', id);
  await mkdir(path.dirname(folder), { recursive: true });
  await mkdir(folder);
  await writeFile(path.join(folder, 'base.json'), base, { flag: 'wx' });
  await writeFile(path.join(folder, 'migration.sql'), sql, { flag: 'wx' });
}

export async function loadDraft(
  dir: string,
  id: unknown,
  config: MigrateConfig,
  files: readonly MigrationFile[],
  points: Map<string, Schema>,
) {
  if (
    typeof id !== 'string' ||
    !/^\d{17}(?:_[a-z0-9_]+)?$/.test(id) ||
    id <= (files.at(-1)?.id ?? '')
  )
    throw diagnostic('draft_invalid');
  const folder = path.join(dir, '.drafts', id);
  if (
    (await readFile(path.join(folder, 'base.json'), 'utf8')) !==
    draftBase(config, files, points, id)
  )
    throw diagnostic('draft_invalid');
  const sql = await readFile(path.join(folder, 'migration.sql'), 'utf8');
  if (!sql.trim()) throw diagnostic('draft_invalid');
  return { id, sortKey: id, sql, checksum: checksumOf(sql) };
}

// Replay only the exact SQL bytes selected under the project lock.
export async function withDraftFiles<T>(
  files: readonly MigrationFile[],
  run: (dir: string) => Promise<T>,
) {
  const temporary = await mkdtemp(path.join(tmpdir(), 'tgm-draft-'));
  try {
    const store = new FileMigrationStore(temporary);
    for (const file of files) await store.write(file);
    return await run(temporary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
