import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import type { Diff } from './diff/types.js';
import { SchemaDiffer } from './differ.js';
import { withDraftFiles } from './drafts.js';
import { toSqlFile } from './migrator.js';
import { ownership } from './ownership.js';
import { replayTarget } from './replay.js';
import { offlineTools } from './runtime.js';
import { sqlTokens } from './schema/checks.js';
import type { Schema } from './schema/model.js';
import type { SqlQueryable } from './sql.js';
import { DEFAULT_HISTORY_TABLE, type MigrationFile } from './store.js';

export function reversible(diff: Diff, generated: boolean) {
  const reasons = new Set<string>();
  if (!generated) reasons.add('unverified-sql');
  for (const c of diff.changes) {
    if (c.kind !== 'ALTER_TABLE') {
      reasons.add(c.kind);
      continue;
    }
    for (const col of c.columns) reasons.add(col.kind);
    for (const k of c.constraints) if (k.kind === 'DROP_CONSTRAINT') reasons.add(k.kind);
    for (const i of c.indexes)
      if (i.index.unique || i.index.expression || i.index.unsupported) reasons.add('special-index');
  }
  if (!diff.changes.length) reasons.add('no-structural-diff');
  const auto = !reasons.size;
  return {
    schema: auto ? 'reversible' : 'manual',
    data: auto
      ? 'preserved'
      : generated && diff.destructive.some((d) => d.kind !== 'DROP_INDEX')
        ? 'loss-possible'
        : 'unknown',
    manual: !auto,
    reasons: [...reasons],
  };
}

export async function reverse(
  config: MigrateConfig,
  cwd: string,
  dir: string,
  files: MigrationFile[],
  points: Map<string, Schema>,
  target: unknown,
  write: boolean,
) {
  const head = files.at(-1),
    prev = files.at(-2);
  const from = prev ? points.get(prev.id) : { tables: [] },
    to = head && points.get(head.id);
  const dialect = config.dialect ?? 'postgres';
  const differ = new SchemaDiffer(dialect);
  const { ddl } = offlineTools(config, cwd);
  if (!head || !from || !to) {
    if (write) throw diagnostic('reverse_manual');
    return reversible({ changes: [], destructive: [] }, false);
  }
  const forward = differ.diff(from, to);
  const report = reversible(forward, toSqlFile(ddl.statements(forward, { from, to })) === head.sql);
  if (report.manual || !target) {
    if (write) throw diagnostic('reverse_manual');
    return { ...report, verified: false };
  }
  if (
    dialect === 'sqlite' &&
    files.some((f) => sqlTokens(f.sql, dialect).some((t) => /^(attach|vacuum)$/i.test(t)))
  )
    throw diagnostic('reverse_manual');
  const restore = {
    tables: from.tables.map((t) => ({ ...t, indexesManaged: true, managedIndexNames: undefined })),
  };
  const backwards = differ.diff(to, restore);
  const sql = toSqlFile(ddl.statements(backwards, { from: to, to: restore }));
  if (!sql.trim()) throw diagnostic('reverse_manual');
  await withDraftFiles(files, async (migrationsDir) =>
    replayTarget(
      { ...config, migrationsDir, lockPath: path.join(migrationsDir, '.lock') },
      cwd,
      target,
      async (runtime) => {
        await runtime.migrator.deploy();
        async function assertSchema(expected: Schema) {
          const actual = await runtime.introspector.introspect({
            excludeTables: [DEFAULT_HISTORY_TABLE, ...(ownership(config) ?? [])],
          });
          if (
            differ.diff(actual, expected).changes.length ||
            differ.diff(expected, actual).changes.length
          )
            throw diagnostic('reverse_manual');
        }
        await assertSchema(to);
        await runtime.executor.executeStatements([sql]);
        await assertSchema(from);
      },
    ),
  );
  if (write) {
    await mkdir(path.join(dir, 'rollback'), { recursive: true });
    await writeFile(path.join(dir, 'rollback', `${head.id}.sql`), sql, { flag: 'wx' });
  }
  return { ...report, verified: true, written: write, id: head.id, sql };
}

export const versions = {
  postgres: 'show server_version',
  mysql: 'select version() as version',
  sqlite: 'select sqlite_version() as version',
  mssql:
    "select cast(serverproperty('ProductVersion') as varchar(60)) as version,serverproperty('EngineEdition') as edition",
  oracle: "select version from product_component_version where lower(product) like '%database%'",
};
export async function onlinePlan(diff: Diff, dialect: DialectName, db?: SqlQueryable) {
  const info = await db
    ?.query(versions[dialect])
    .then((r) => r.rows[0])
    .catch(() => undefined);
  const raw = String(info?.server_version ?? info?.version ?? info?.VERSION ?? '');
  const version = raw.match(/^\d+(?:\.\d+)*/)?.[0] ?? null;
  const major = Number(version?.split('.')[0]);
  const phases = ['expand', 'dual-write', 'backfill', 'validate', 'contract'].map((phase, i) => ({
    phase,
    requires: [
      'reviewed nullable expansion',
      'both application versions write',
      'pinned job complete',
      'constraints and remaining rows checked',
      'old readers and writers retired',
    ][i],
  }));
  const operations = diff.changes.map((c) => {
    const indexOnly =
      c.kind === 'ALTER_TABLE' &&
      !c.columns.length &&
      !c.constraints.length &&
      c.indexes.length > 0 &&
      c.indexes.every((i) => i.kind === 'ADD_INDEX' && !i.index.expression && !i.index.unsupported);
    let candidate = 'manual';
    if (indexOnly && dialect === 'postgres' && major >= 12) candidate = 'CREATE INDEX CONCURRENTLY';
    if (indexOnly && dialect === 'mysql' && major === 8 && !/mariadb/i.test(raw))
      candidate = 'ALGORITHM=INPLACE, LOCK=NONE';
    if (indexOnly && dialect === 'mssql' && major >= 15 && Number(info?.edition) === 3)
      candidate = 'ONLINE=ON, RESUMABLE=ON';
    if (indexOnly && dialect === 'oracle' && major >= 19) candidate = 'ONLINE (check edition)';
    return {
      table: c.kind === 'CREATE_TABLE' ? c.table.name : c.table,
      candidate,
      lock:
        dialect === 'sqlite'
          ? 'single-writer'
          : candidate === 'manual'
            ? 'unknown'
            : 'metadata-lock-possible',
      rewrite: indexOnly ? 'index-build' : 'possible',
      phases:
        c.kind === 'ALTER_TABLE' &&
        c.columns.some((x) =>
          x.kind === 'ADD_COLUMN'
            ? !x.column.nullable
            : x.kind === 'ALTER_COLUMN' && x.nullable === false,
        )
          ? phases
          : [],
    };
  });
  return { version, operations };
}
