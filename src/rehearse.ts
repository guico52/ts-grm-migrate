import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { replayRequirements } from './data.js';
import { quoteIdentifier } from './ddl.js';
import { ancestry, dependencyGraph } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import { withDraftFiles } from './drafts.js';
import { quoteMysqlIdentifier } from './mysql/sql.js';
import { ownership } from './ownership.js';
import { assertQuery } from './policy.js';
import { replayTarget } from './replay.js';
import { sqlTokens } from './schema/checks.js';
import { ServerSql } from './server/sql.js';
import { DEFAULT_HISTORY_TABLE, FileMigrationStore, type MigrationFile } from './store.js';

// The source is a historical revision plus a trusted, sanitized fixture, never a live URL.
export async function rehearse(
  config: MigrateConfig,
  cwd: string,
  files: readonly MigrationFile[],
  flags: ReadonlyMap<string, string | true>,
) {
  const dialect = config.dialect ?? 'postgres';
  const argument = (key: string) => {
    const value = flags.get(key);
    if (typeof value !== 'string' || !value.trim()) throw diagnostic('rehearsal_invalid');
    return value;
  };
  const graph = dependencyGraph(files);
  const base = argument('through');
  const selected = ancestry(graph.parents, [base]);
  if (graph.heads.length !== 1 || selected.size === files.length)
    throw diagnostic('rehearsal_invalid');
  const fixture = await readFile(path.resolve(cwd, argument('fixture')), 'utf8');
  const assertion = (await readFile(path.resolve(cwd, argument('assert')), 'utf8'))
    .trim()
    .replace(/;$/, '');
  if (!/^select\s/i.test(assertion) || assertion.includes(';') || !fixture.trim())
    throw diagnostic('rehearsal_invalid');
  if (
    dialect === 'sqlite' &&
    [fixture, assertion, ...files.map((f) => f.sql)].some((sql) =>
      sqlTokens(sql, dialect).some((t) => /^(attach|vacuum|load_extension)$/i.test(t)),
    )
  )
    throw diagnostic('rehearsal_invalid');
  const server =
    dialect === 'mssql' || dialect === 'oracle'
      ? new ServerSql(
          dialect,
          config.schema ??
            (dialect === 'mssql' ? 'dbo' : (config.database.user?.toUpperCase() ?? '')),
        )
      : undefined;
  const q = (name: string) =>
    server
      ? server.table(name)
      : dialect === 'mysql'
        ? quoteMysqlIdentifier(name)
        : quoteIdentifier(name);
  return withDraftFiles(
    files.filter((f) => selected.has(f.id)),
    (migrationsDir) =>
      replayTarget(
        { ...config, migrationsDir, lockPath: path.join(migrationsDir, '.lock') },
        cwd,
        argument('target'),
        async (runtime, priorJobs) => {
          const { executor, migrator } = runtime;
          await migrator.deploy();
          await executor.executeStatements([fixture]);
          const status = await migrator.validate();
          if (status.pending.length || status.applied.length !== selected.size)
            throw diagnostic('rehearsal_invalid');
          // Only the historical baseline is synthetic. Pending jobs must actually be complete.
          replayRequirements.delete(executor);
          const counts = async () => {
            const { tables } = await runtime.introspector.introspect({
              excludeTables: [DEFAULT_HISTORY_TABLE, ...(ownership(config) ?? [])],
            });
            const result = new Map<string, string>();
            for (const t of tables) {
              const row = (await executor.query(`select count(*) as n from ${q(t.name)}`)).rows[0];
              const n = String(row?.n ?? row?.N);
              if (!/^\d+$/.test(n)) throw diagnostic('rehearsal_invalid');
              result.set(t.name, n);
            }
            return result;
          };
          const before = await counts();
          if (![...before.values()].some((n) => n !== '0')) throw diagnostic('rehearsal_invalid');
          const store = new FileMigrationStore(migrationsDir, dialect);
          for (const f of files) if (!selected.has(f.id)) await store.write(f);
          const result = await migrator.deploy();
          if ((await migrator.validate(files)).pending.length)
            throw diagnostic('rehearsal_invalid');
          const after = await counts();
          const changed = [...before]
            .filter(([name, n]) => {
              const target = config.renames?.find((r) => !r.table && r.from === name)?.to ?? name;
              return n !== after.get(target);
            })
            .map(([name]) => name);
          await assertQuery(executor, assertion, 'rehearsal');
          return {
            base,
            dialect,
            target: argument('target'),
            applied: result.applied,
            checkedTables: before.size,
            changed,
            driftCount: result.drift.length,
            unverifiedBaseJobs: [...priorJobs],
          };
        },
      ),
  );
}
