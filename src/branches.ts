import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { SchemaDiffer } from './differ.js';
import { draftBase, saveDraft, withDraftFiles } from './drafts.js';
import { nextMigrationId } from './migrator.js';
import { replayTarget } from './replay.js';
import { sqlTokens } from './schema/checks.js';
import type { Schema } from './schema/model.js';
import { DEFAULT_HISTORY_TABLE, FileMigrationStore, type MigrationFile } from './store.js';

export async function branchPlan(
  config: MigrateConfig,
  cwd: string,
  dir: string,
  files: MigrationFile[],
  points: Map<string, Schema>,
  flags: ReadonlyMap<string, true | string>,
  rebase: boolean,
) {
  const other = flags.get('other'),
    dialect = config.dialect ?? 'postgres';
  if (typeof other !== 'string' || !other.trim()) throw diagnostic('branch_invalid');
  const right = await new FileMigrationStore(path.resolve(cwd, other), dialect).listFiles();
  if (!right.length) throw diagnostic('branch_invalid');
  let common = 0;
  while (
    common < files.length &&
    files[common]!.id === right[common]?.id &&
    files[common]!.checksum === right[common]?.checksum
  )
    common++;
  const a = files.slice(common),
    b = right.slice(common),
    prefix = files.slice(0, common);
  const conflicts = new Set<string>();
  function touches(list: readonly MigrationFile[]) {
    const writes = new Set<string>(),
      reads = new Set<string>();
    for (const file of list) {
      const tokens = sqlTokens(file.sql, dialect);
      if (/--\s*tgm:|\/\*!/.test(file.sql)) conflicts.add(`policy:${file.id}`);
      let start = true;
      for (const [i, t] of tokens.entries()) {
        if (t === ';') {
          start = true;
          continue;
        }
        if (start && !/^(create|alter|drop)$/i.test(t)) conflicts.add(`unknown:${file.id}`);
        if (start && !/^(table|index|unique)$/i.test(tokens[i + 1] ?? ''))
          conflicts.add(`unknown:${file.id}`);
        start = false;
        if (/^(select|execute|call|rename|attach|vacuum)$/i.test(t))
          conflicts.add(`unknown:${file.id}`);
        if (!/^(table|index|references|on)$/i.test(t)) continue;
        let j = i + 1;
        while (/^(if|not|exists|concurrently)$/i.test(tokens[j] ?? '')) j++;
        if (/^on$/i.test(t) && /^(update|delete)$/i.test(tokens[j] ?? '')) continue;
        if (tokens[j + 1] === '.') j += 2;
        const name = tokens[j]?.replace(/^["\x60[]|["\x60\]]$/g, '').toLowerCase();
        if (name) (/^references$/i.test(t) ? reads : writes).add(name);
      }
    }
    return { reads, writes };
  }
  const left = touches(a),
    incoming = touches(b);
  for (const key of left.writes)
    if (incoming.writes.has(key) || incoming.reads.has(key)) conflicts.add(key);
  for (const key of incoming.writes) if (left.reads.has(key)) conflicts.add(key);
  for (const file of b) if (a.some((f) => f.id === file.id)) conflicts.add(`id:${file.id}`);
  const summary = {
    ancestor: prefix.at(-1)?.id ?? null,
    local: a.map((f) => f.id),
    incoming: b.map((f) => f.id),
    conflicts: [...conflicts],
  };
  if (!rebase || conflicts.size) return summary;
  if (!flags.has('unpublished') || !b.length) throw diagnostic('branch_invalid');
  const replay = async (order: readonly MigrationFile[]) => {
    const ordered = order.map((file, i) => ({ ...file, id: String(i).padStart(10, '0') }));
    if (
      dialect === 'sqlite' &&
      ordered.some((f) => sqlTokens(f.sql, dialect).some((t) => /^(attach|vacuum)$/i.test(t)))
    )
      throw diagnostic('branch_invalid');
    return withDraftFiles(ordered, async (migrationsDir) =>
      replayTarget(
        { ...config, migrationsDir, lockPath: path.join(migrationsDir, 'lock') },
        cwd,
        flags.get('target'),
        async (runtime) => {
          await runtime.migrator.deploy();
          return runtime.introspector.introspect({ excludeTables: [DEFAULT_HISTORY_TABLE] });
        },
      ),
    );
  };
  const first = await replay([...prefix, ...a, ...b]),
    second = await replay([...prefix, ...b, ...a]);
  const differ = new SchemaDiffer(dialect);
  if (differ.diff(first, second).changes.length || differ.diff(second, first).changes.length)
    throw diagnostic('branch_invalid');
  const id = nextMigrationId(files, 'rebase');
  if (id <= (files.at(-1)?.id ?? '')) throw diagnostic('branch_invalid');
  await saveDraft(dir, id, draftBase(config, files, points, id), b.map((f) => f.sql).join('\n;\n'));
  return { ...summary, migrationId: id };
}
