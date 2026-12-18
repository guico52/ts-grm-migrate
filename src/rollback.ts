import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { filePolicy } from './policy.js';
import { sqlTokens } from './schema/checks.js';
import { checksumOf, type MigrationFile } from './store.js';

export interface RollbackOptions {
  steps?: number;
  to?: string;
  preview?: boolean;
  digest?: string;
}
export async function rollbackPlan(
  dir: string,
  dialect: DialectName,
  applied: readonly MigrationFile[],
  options: RollbackOptions,
) {
  const { steps, to } = options;
  const boundary =
    to === undefined
      ? applied.length - (steps ?? 1)
      : to === 'root'
        ? 0
        : applied.findIndex((f) => f.id === to) + 1;
  if (
    (steps !== undefined && (to !== undefined || !Number.isSafeInteger(steps) || steps < 1)) ||
    (to !== undefined && to !== 'root' && !boundary) ||
    boundary < 0 ||
    boundary >= applied.length
  )
    throw diagnostic('rollback_range');
  const scripts = [];
  for (const file of applied.slice(boundary).reverse()) {
    if (file.sql.startsWith('-- tgm-squash-v1 ')) throw diagnostic('squash_invalid');
    const sql = await readFile(path.join(dir, 'rollback', `${file.id}.sql`), 'utf8').catch(() => {
      throw diagnostic('rollback_missing', file.id);
    });
    if (!sqlTokens(sql, dialect).some((t) => t !== ';'))
      throw diagnostic('rollback_missing', file.id);
    filePolicy(sql, dialect);
    scripts.push({ ...file, sql, checksum: checksumOf(sql) });
  }
  const keys = (files: readonly MigrationFile[]) => files.map((f) => [f.id, f.checksum]);
  const digest = checksumOf(JSON.stringify([dialect, keys(applied), keys(scripts)]));
  if (options.preview ? options.digest !== undefined : options.digest !== digest)
    throw diagnostic('rollback_digest');
  return { scripts, digest };
}
