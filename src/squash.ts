import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { checkpoint, publishCheckpoint } from './checkpoints.js';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { SchemaDiffer } from './differ.js';
import { withDraftFiles } from './drafts.js';
import { assertFiles } from './manifest.js';
import { toSqlFile } from './migrator.js';
import { replayTarget } from './replay.js';
import { createRuntime, offlineTools } from './runtime.js';

import type { Schema } from './schema/model.js';
import {
  type AppliedMigration,
  checksumOf,
  FileMigrationStore,
  type MigrationFile,
} from './store.js';

const schemaMarker = '-- tgm-squash-v2 ';
function schemaMap(sql: string) {
  const end = sql.indexOf('\n');
  const { map, body } = JSON.parse(sql.slice(schemaMarker.length, end));
  if (body !== checksumOf(sql.slice(end + 1)) || !Array.isArray(map) || map.length < 2)
    throw diagnostic('squash_invalid');
  return map as [string, string, number][];
}

const marker = '-- tgm-squash-v1 ';
export function mappedHistory(files: readonly MigrationFile[], rows: readonly AppliedMigration[]) {
  const first = files[0];
  if (files.slice(1).some((f) => f.sql.startsWith(marker) || f.sql.startsWith(schemaMarker)))
    throw diagnostic('squash_invalid');
  const schema = first?.sql.startsWith(schemaMarker);
  if (!schema && !first?.sql.startsWith(marker)) return rows;
  if (!first) throw diagnostic('squash_invalid');
  const end = first.sql.indexOf('\n');
  let map: [string, string, number][];
  try {
    map = schema ? schemaMap(first.sql) : JSON.parse(first.sql.slice(marker.length, end));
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
      !/^[0-9a-f]{64}$/.test(hash) ||
      (!schema &&
        (checksumOf(first.sql.slice(offset, offset + size)) !== hash ||
          first.sql.slice(offset + size, offset + size + 3) !== '\n;\n'))
    )
      throw diagnostic('squash_invalid');
    keys.set(id, hash);
    previous = id;
    offset += size + 3;
  }
  if (!schema && offset !== first.sql.length) throw diagnostic('squash_invalid');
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
  config: MigrateConfig,
  cwd: string,
  flags: ReadonlyMap<string, string | true>,
) {
  const dialect = config.dialect ?? 'postgres';
  const mode = flags.get('mode') ?? 'sql';
  if (!['sql', 'schema'].includes(String(mode))) throw diagnostic('squash_invalid');
  const through = flags.get('through'),
    out = flags.get('out');
  const count = through === undefined ? files.length : files.findIndex((f) => f.id === through) + 1;
  const prefix = files.slice(0, count);
  if (
    count < 2 ||
    prefix.some(
      (f) =>
        !f.sql.trim() ||
        /--\s*tgm:/.test(f.sql) ||
        f.sql.startsWith(marker) ||
        f.sql.startsWith(schemaMarker),
    )
  )
    throw diagnostic('squash_invalid');
  const map = prefix.map((f) => [f.id, f.checksum, f.sql.length]);
  let sql = `${marker + JSON.stringify(map)}\n${prefix.map((f) => `${f.sql}\n;\n`).join('')}`;
  if (mode === 'schema') {
    const { ddl, targetSchema } = offlineTools(config, cwd);
    if (dialect === 'sqlite') await targetSchema();
    const differ = new SchemaDiffer(dialect);
    let from: Schema = { tables: [] };
    for (const f of prefix) {
      const to = points.get(f.id);
      if (!to || toSqlFile(ddl.statements(differ.diff(from, to), { from, to })) !== f.sql)
        throw diagnostic('squash_invalid');
      from = to;
    }
    const body = toSqlFile(ddl.createStatements(from));
    if (!body.trim()) throw diagnostic('squash_invalid');
    sql = `${schemaMarker + JSON.stringify({ map, body: checksumOf(body) })}\n${body}`;
    const replay = (list: MigrationFile[]) =>
      withDraftFiles(list, (migrationsDir) =>
        replayTarget(
          { ...config, migrationsDir, lockPath: path.join(migrationsDir, '.lock') },
          cwd,
          flags.get('target'),
          async (runtime) => {
            await runtime.migrator.deploy();
            return runtime.introspector.introspect({ excludeTables: ['_migrations'] });
          },
        ),
      );
    const original = await replay(prefix),
      fresh = await replay([
        { id: 'initial', sortKey: 'initial', sql: body, checksum: checksumOf(body) },
      ]);
    for (const [l, r] of [
      [original, fresh],
      [fresh, original],
      [fresh, from],
    ] as const)
      if (differ.diff(l, r).changes.length) throw diagnostic('squash_invalid');
  }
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

// Finish only a verified old prefix, retaining per-file transactions and IDs.
export async function transition(
  config: MigrateConfig,
  cwd: string,
  files: MigrationFile[],
  other: unknown,
  preview: boolean,
) {
  const first = files[0];
  if (typeof other !== 'string' || !other.trim() || !first?.sql.startsWith(schemaMarker))
    throw diagnostic('squash_invalid');
  mappedHistory(files, []);
  const map = schemaMap(first.sql);
  const old = (
    await new FileMigrationStore(path.resolve(cwd, other), config.dialect ?? 'postgres').listFiles()
  ).slice(0, map.length);
  if (
    old.length !== map.length ||
    old.some((f, i) => f.id !== map[i]![0] || f.checksum !== map[i]![1])
  )
    throw diagnostic('squash_invalid');
  return withDraftFiles(old, async (migrationsDir) => {
    const runtime = await createRuntime(
      { ...config, migrationsDir, lockPath: path.join(migrationsDir, '.lock') },
      cwd,
      { source: 'transition', readOnly: preview },
    );
    try {
      const check = (n: number) => {
        if (n < 1 || n >= old.length) throw diagnostic('squash_invalid');
      };
      const status = await runtime.migrator.validate(old);
      check(status.applied.length);
      if (preview) return { pending: status.pending };
      const result = await runtime.migrator.deploy(async (loaded, n) => {
        assertFiles(old, loaded);
        check(n);
      });
      return { applied: result.applied };
    } finally {
      await runtime.close();
    }
  });
}
