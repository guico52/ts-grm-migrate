import path from 'node:path';
import { checkpoint } from './checkpoints.js';
import type { MigrateConfig } from './config.js';
import { dependencyGraph, historyState } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import type { Diff } from './diff/types.js';
import { SchemaDiffer } from './differ.js';
import { stateSnapshot } from './graph-snapshot.js';
import { assertFiles } from './manifest.js';
import type { Rename } from './rename.js';
import { createRuntime, DEFAULT_MIGRATIONS_DIR } from './runtime.js';
import { FileMigrationStore, type MigrationFile } from './store.js';
import { actual, managed } from './workflow.js';
import { verifyDatabase } from './write-policy.js';

export function rollingPlan(diff: Diff, renames: readonly Rename[] = []) {
  const compatible =
    !renames.length &&
    diff.changes.every(
      (c) =>
        c.kind === 'CREATE_TABLE' ||
        (c.kind === 'ALTER_TABLE' &&
          !c.constraints.length &&
          !c.indexes.length &&
          c.columns.every(
            (x) =>
              x.kind === 'ADD_COLUMN' &&
              x.column.nullable &&
              !x.column.generated &&
              !x.column.autoIncrement &&
              x.column.default == null,
          )),
    );
  return {
    requiresRetirement: !compatible,
    renames: renames.map((r) => ({
      ...r,
      steps: ['expand', 'dual-write', 'backfill', 'validate', 'retire-old-instances', 'contract'],
    })),
  };
}

export interface RollingPolicy {
  /** Explicitly pin reviewed expansions. A snapshot alone cannot prove data compatibility. */
  expansions?: Readonly<Record<string, string>>;
  /** Confirm that every old writer/reader is gone before a contract or opaque step. */
  retired: (migration: string) => Promise<boolean>;
}
export async function checkRollout(
  config: MigrateConfig,
  cwd: string,
  files: readonly MigrationFile[],
  ids: readonly string[],
  policy: RollingPolicy,
) {
  const dialect = config.dialect ?? 'postgres';
  const history = await new FileMigrationStore(
    path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR),
    dialect,
  ).loadHistory();
  assertFiles(files, history.files);
  const applied = [...ids];
  const differ = new SchemaDiffer(dialect);
  let before = stateSnapshot(files, history.points, applied);
  for (const file of historyState(files, ids).pending) {
    applied.push(file.id);
    const after = stateSnapshot(files, history.points, applied);
    const diff = before && after ? differ.diff(before, after) : undefined;
    if (
      policy.expansions?.[file.id] !== file.checksum ||
      !diff?.changes.length ||
      rollingPlan(diff).requiresRetirement
    ) {
      if ((await policy.retired(file.id)) !== true) throw diagnostic('rolling_incompatible');
    }
    before = after;
  }
}

// Old application images mount the trusted newer migration directory read-only.
// Never deploy or downgrade from this check.
export async function checkRollingCompatibility(
  config: MigrateConfig,
  expectedDigest: string,
  cwd = process.cwd(),
) {
  const dialect = config.dialect ?? 'postgres';
  const history = await new FileMigrationStore(
    path.resolve(cwd, config.migrationsDir ?? DEFAULT_MIGRATIONS_DIR),
    dialect,
  ).loadHistory();
  const { files, points } = history;
  const heads = dependencyGraph(files).heads;
  const expected = points.get(heads[0] ?? '');
  if (
    !expected ||
    heads.length !== 1 ||
    checkpoint(files, dialect, expected).digest !== expectedDigest
  )
    throw diagnostic('rolling_incompatible');
  const runtime = await createRuntime(config, cwd, { readOnly: true });
  try {
    return await runtime.migrator.inspectLocked(async () => {
      await verifyDatabase(config.verifyTarget, runtime.executor);
      const status = await runtime.migrator.validate(files);
      const differ = new SchemaDiffer(dialect);
      const live = await actual(runtime, config);
      if (
        status.pending.length ||
        differ.diff(live, managed(expected, config)).changes.length ||
        rollingPlan(differ.diff(managed(await runtime.targetSchema(), config), live))
          .requiresRetirement
      )
        throw diagnostic('rolling_incompatible');
      return { compatible: true, head: heads[0]! };
    });
  } finally {
    await runtime.close();
  }
}
