import type { DialectName } from './dialect.js';
import { versions } from './evolution.js';
import { estimateRows } from './planner.js';
import { reviewFile } from './review.js';
import { sqlTokens } from './schema/checks.js';
import type { SqlQueryable } from './sql.js';
import type { MigrationFile } from './store.js';

// Only preflight consults volatile catalog statistics. Signed plan inputs stay deterministic.
export async function reviewPending(
  pending: readonly MigrationFile[],
  dialect: DialectName,
  db: SqlQueryable,
  tables: readonly { name: string }[],
  schema?: string,
) {
  const rows = new Map<string, number | null>();
  let version: number | null = null;
  if (pending.length) {
    const info = await db
      .query(versions[dialect])
      .then((r) => r.rows[0])
      .catch(() => undefined);
    const major = Number.parseInt(
      String(info?.server_version ?? info?.version ?? info?.VERSION),
      10,
    );
    if (Number.isSafeInteger(major)) version = major;
    const indexes = new Set<string>();
    for (const file of pending) {
      const tokens = sqlTokens(file.sql, dialect);
      for (const [i, t] of tokens.entries())
        if (t.toUpperCase() === 'ON' && tokens[i + 1]) indexes.add(tokens[i + 1]!.toUpperCase());
    }
    for (const { name } of tables) {
      const keys = [
        name.toUpperCase(),
        `"${name.toUpperCase()}"`,
        `\`${name.toUpperCase()}\``,
      ].filter((k) => indexes.has(k));
      if (!keys.length) continue;
      const count = await estimateRows(dialect, db, schema, name);
      for (const key of keys) rows.set(key, rows.has(key) ? null : count);
    }
  }
  return { version, reviews: pending.map((f) => reviewFile(f, dialect, { version, rows })) };
}
