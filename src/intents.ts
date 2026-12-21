import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { diagnostic } from './diagnostics/error.js';
import { checksumOf, type MigrationFile } from './store.js';

interface Intent {
  id: string;
  phase: 'before' | 'after';
  sql: string;
  dependsOn?: string[];
}
const validId = (s: unknown): s is string =>
  typeof s === 'string' && /^[A-Za-z][\w-]{0,79}$/.test(s);
const invalid = () => diagnostic('intent_invalid');

export async function planIntents(cwd: string, file: unknown, files: readonly MigrationFile[]) {
  const before: string[] = [],
    after: string[] = [],
    ids: string[] = [];
  if (file === undefined) return { before, after, ids };
  if (typeof file !== 'string' || !file.trim()) throw invalid();
  const consumed = new Map<string, string>();
  for (const migration of files) {
    for (const match of migration.sql.matchAll(/^-- tgm-intent-v1 (\S+) ([a-f0-9]{64})$/gm)) {
      if (!validId(match[1]) || consumed.has(match[1])) throw invalid();
      consumed.set(match[1], match[2]!);
    }
  }
  let data: { version: number; changes: Intent[] };
  try {
    data = JSON.parse(await readFile(path.resolve(cwd, file), 'utf8'));
  } catch {
    throw invalid();
  }
  if (data?.version !== 1 || !Array.isArray(data.changes)) throw invalid();
  const queue = new Map<string, Intent>();
  const seen = new Set<string>();
  for (const change of data.changes as Intent[]) {
    if (
      !validId(change?.id) ||
      seen.has(change.id) ||
      !['before', 'after'].includes(change.phase) ||
      typeof change.sql !== 'string' ||
      !change.sql.trim() ||
      /--\s*tgm[-:]/i.test(change.sql) ||
      Object.keys(change).some((k) => !['id', 'phase', 'sql', 'dependsOn'].includes(k))
    )
      throw invalid();
    const deps = change.dependsOn === undefined ? [] : change.dependsOn;
    if (!Array.isArray(deps) || !deps.every(validId) || new Set(deps).size !== deps.length)
      throw invalid();
    seen.add(change.id);
    const digest = checksumOf(JSON.stringify([change.id, change.phase, change.sql, deps]));
    if (consumed.has(change.id)) {
      if (consumed.get(change.id) !== digest) throw invalid();
      continue;
    }
    queue.set(change.id, {
      ...change,
      sql: `-- tgm-intent-v1 ${change.id} ${digest}\n${change.sql}`,
    });
  }
  for (const phase of ['before', 'after'] as const) {
    while ([...queue.values()].some((c) => c.phase === phase)) {
      const next = [...queue.values()]
        .filter((c) => c.phase === phase && c.dependsOn?.every((d) => consumed.has(d)) !== false)
        .sort((a, b) => (a.id < b.id ? -1 : 1))[0];
      if (!next) throw invalid();
      (phase === 'before' ? before : after).push(next.sql);
      ids.push(next.id);
      consumed.set(next.id, '');
      queue.delete(next.id);
    }
  }
  return { before, after, ids };
}
