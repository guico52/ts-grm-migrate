import { createHash } from 'node:crypto';
import { link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { constraintName } from './ddl.js';
import { ancestry, dependencyGraph } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { constraintIdentity } from './differ.js';
import { mysqlName } from './mysql/sql.js';
import type { Schema } from './schema/model.js';
import { ServerSql } from './server/sql.js';
import { fromSnapshot, toSnapshot } from './snapshot.js';
import type { MigrationFile } from './store.js';

// Offline DROP operations need the physical names from the preceding migration.
// A table/column rename leaves named constraints unchanged on the server.
export function bindConstraintNames(from: Schema, model: Schema, dialect: DialectName): Schema {
  if (dialect === 'sqlite') return model;
  const server =
    dialect === 'mssql' || dialect === 'oracle' ? new ServerSql(dialect, '') : undefined;
  return {
    tables: model.tables.map((t) => {
      const old = from.tables.find((x) => x.name === t.name);
      const names = new Map(
        old?.constraints.map((c) => [constraintIdentity(c, old, dialect), c.name]),
      );
      const constraints = t.constraints.map((c, i) => {
        const existing = names.get(constraintIdentity(c, t, dialect));
        if (existing) return { ...c, name: existing };
        const raw = constraintName(t.name, c, i + 1);
        const name =
          dialect === 'mysql'
            ? c.kind === 'PRIMARY_KEY'
              ? 'PRIMARY'
              : mysqlName(raw)
            : (server?.name(raw) ?? raw);
        return { ...c, name };
      });
      const columns = t.columns.map((c) => {
        if (dialect !== 'mssql' || !c.default) return c;
        const previous = old?.columns.find((x) => x.name === c.name);
        return {
          ...c,
          defaultConstraint: previous?.defaultConstraint ?? server!.name(`${t.name}_df_${c.name}`),
        };
      });
      return { ...t, columns, constraints };
    }),
  };
}

export interface Checkpoint {
  version: 1 | 2;
  dialect: DialectName;
  id: string;
  parent: string | null | string[];
  prefix: string;
  snapshot: ReturnType<typeof parseSnapshot>;
  digest: string;
}
function parseSnapshot(schema: Schema): { formatVersion: 1; schema: Schema } {
  return JSON.parse(toSnapshot(schema));
}
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function byName(a: { name: string }, b: { name: string }) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
function graphPrefix(graph: ReturnType<typeof dependencyGraph>, id: string) {
  const path = ancestry(graph.parents, [id]);
  return hash(
    graph.files
      .filter((f) => path.has(f.id))
      .map((f) => [f.id, f.checksum])
      .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
  );
}
export function checkpoint(
  files: readonly MigrationFile[],
  dialect: DialectName,
  schema: Schema,
): Checkpoint {
  const file = files.at(-1);
  if (!file) throw diagnostic('flow_checkpoints_1');
  const sorted = {
    tables: [...schema.tables]
      .sort(byName)
      .map((t) => ({ ...t, indexes: [...t.indexes].sort(byName) })),
  };
  const graph = dependencyGraph(files);
  const body: Omit<Checkpoint, 'digest'> = {
    version: graph.explicit ? 2 : 1,
    dialect,
    id: file.id,
    parent: graph.explicit ? graph.parents.get(file.id)! : (files.at(-2)?.id ?? null),
    prefix: graph.explicit
      ? graphPrefix(graph, file.id)
      : hash(files.map((f) => [f.id, f.checksum])),
    snapshot: parseSnapshot(sorted),
  };
  return { ...body, digest: hash(body) };
}

export async function readCheckpoints(
  dir: string,
  files: readonly MigrationFile[],
  dialect?: DialectName,
) {
  const points = new Map<string, Schema>();
  const graph = dependencyGraph(files);
  const prefix = createHash('sha256').update('[');
  for (const [i, file] of files.entries()) {
    if (i) prefix.update(',');
    prefix.update(JSON.stringify([file.id, file.checksum]));
    if (!file.snapshotPath) continue;
    const json = await readFile(path.join(dir, file.snapshotPath), 'utf8');
    let point: Checkpoint;
    try {
      point = JSON.parse(json);
    } catch {
      throw diagnostic('flow_checkpoints_3', file.id);
    }
    if (!point || typeof point !== 'object') throw diagnostic('flow_checkpoints_3', file.id);
    const { digest, ...body } = point;
    if (body.version === 2) {
      if (!graph.explicit || hash(body.parent) !== hash(graph.parents.get(file.id)))
        throw diagnostic('dag_conflict');
    } else if (
      body.parent !== (files[i - 1]?.id ?? null) ||
      (graph.explicit && ancestry(graph.parents, [file.id]).size !== i + 1)
    )
      throw diagnostic('flow_checkpoints_2', file.id, files[i - 1]?.id ?? 'root', body.parent);
    if (
      (body.version !== 1 && body.version !== 2) ||
      body.id !== file.id ||
      (dialect && body.dialect !== dialect) ||
      hash(body) !== digest
    )
      throw diagnostic('flow_checkpoints_3', file.id);
    if (
      body.prefix !==
      (body.version === 2 ? graphPrefix(graph, file.id) : prefix.copy().update(']').digest('hex'))
    )
      throw diagnostic('flow_checkpoints_4', file.id);
    points.set(file.id, fromSnapshot(JSON.stringify(body.snapshot)));
  }
  return points;
}

// Publish a complete directory with one rename. Readers ignore unfinished staging directories.
export async function publishCheckpoint(
  dir: string,
  point: Checkpoint,
  sql?: string,
  provenance?: object,
) {
  await mkdir(dir, { recursive: true });
  const tmp = await mkdtemp(path.join(dir, '.tgm-stage-'));
  try {
    const json = path.join(tmp, 'snapshot.json');
    await writeFile(json, `${JSON.stringify(point, null, 2)}\n`, { flag: 'wx' });
    if (sql === undefined) {
      await link(json, path.join(dir, `${point.id}.snapshot.json`));
    } else {
      await writeFile(path.join(tmp, 'migration.sql'), sql, { flag: 'wx' });
      if (provenance)
        await writeFile(path.join(tmp, 'source.json'), `${JSON.stringify(provenance, null, 2)}\n`, {
          flag: 'wx',
        });
      // Windows can replace a regular file when renaming a directory. Check
      // under the workflow lock, including dangling links and empty directories.
      const destination = path.join(dir, `${point.id}.tgm`);
      const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) throw diagnostic('flow_store_1', point.id);
      await rename(tmp, destination);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
