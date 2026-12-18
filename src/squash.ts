import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { checkpoint, publishCheckpoint } from './checkpoints.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import type { Schema } from './schema/model.js';
import {
  type AppliedMigration,
  checksumOf,
  FileMigrationStore,
  type MigrationFile,
} from './store.js';

const marker = '-- tgm-squash-v1 ';
export function mappedHistory(files: readonly MigrationFile[], rows: readonly AppliedMigration[]) {
  const first = files[0];
  if (files.slice(1).some((f) => f.sql.startsWith(marker))) throw diagnostic('squash_invalid');
  if (!first?.sql.startsWith(marker)) return rows;
  const end = first.sql.indexOf('\n');
  let map: [string, string, number][];
  try {
    map = JSON.parse(first.sql.slice(marker.length, end));
  } catch {
    throw diagnostic('squash_invalid');
  }
  if (!Array.isArray(map) || map.length < 2) throw diagnostic('squash_invalid');
  const keys = new Map<string, string>();
  let offset = end + 1,
    previous = '';
  for (const entry of map) {
    if (!Array.isArray(entry) || entry.length !== 3) throw diagnostic('squash_invalid');
    const [id, hash, size] = entry;
    if (
      typeof id !== 'string' ||
      id <= previous ||
      files.some((f) => f.id === id) ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      checksumOf(first.sql.slice(offset, offset + size)) !== hash ||
      first.sql.slice(offset + size, offset + size + 3) !== '\n;\n'
    )
      throw diagnostic('squash_invalid');
    keys.set(id, hash);
    previous = id;
    offset += size + 3;
  }
  if (offset !== first.sql.length) throw diagnostic('squash_invalid');
  const legacy = rows.filter((row) => keys.has(row.id));
  if (!legacy.length) return rows;
  if (
    legacy.length !== map.length ||
    legacy.some((row) => row.failed || keys.get(row.id) !== row.checksum) ||
    rows.some((row) => row.id === first.id)
  )
    throw diagnostic('squash_invalid');
  return [
    { ...legacy.at(-1)!, id: first.id, checksum: first.checksum },
    ...rows.filter((row) => !keys.has(row.id)),
  ];
}

export async function squash(
  files: MigrationFile[],
  points: Map<string, Schema>,
  dialect: DialectName,
  cwd: string,
  flags: ReadonlyMap<string, string | true>,
) {
  const through = flags.get('through'),
    out = flags.get('out');
  const count = through === undefined ? files.length : files.findIndex((f) => f.id === through) + 1;
  const prefix = files.slice(0, count);
  if (
    count < 2 ||
    prefix.some((f) => !f.sql.trim() || /--\s*tgm:/.test(f.sql) || f.sql.startsWith(marker))
  )
    throw diagnostic('squash_invalid');
  const map = prefix.map((f) => [f.id, f.checksum, f.sql.length]);
  const sql = `${marker + JSON.stringify(map)}\n${prefix.map((f) => `${f.sql}\n;\n`).join('')}`;
  const id = `${files[0]!.id}_squash`;
  if (files.some((f) => f.id === id) || (files[count] && files[count]!.id <= id))
    throw diagnostic('squash_invalid');
  const compact = [{ id, sortKey: id, sql, checksum: checksumOf(sql) }, ...files.slice(count)];
  mappedHistory(compact, []);
  if (!flags.has('preview')) {
    if (typeof out !== 'string' || !out.trim()) throw diagnostic('squash_invalid');
    const dir = path.resolve(cwd, out);
    await mkdir(dir);
    const store = new FileMigrationStore(dir, dialect);
    for (const [i, file] of compact.entries()) {
      await store.write(file);
      const point = points.get(i === 0 ? prefix.at(-1)!.id : file.id);
      if (point) await publishCheckpoint(dir, checkpoint(compact.slice(0, i + 1), dialect, point));
    }
  }
  return {
    id,
    checksum: checksumOf(sql),
    replaces: prefix.map((f) => f.id),
    remaining: files.length - count,
  };
}
