import { diagnostic } from './diagnostics/error.js';
import type { MigrationFile } from './store.js';

export function dependencyGraph(files: readonly MigrationFile[]) {
  if (files.some((f) => /^\s*--\s*tgm-parents/im.test(f.sql)))
    files = [...files].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const parents = new Map<string, string[]>(),
    byId = new Map(files.map((f) => [f.id, f]));
  const heads = new Set(byId.keys());
  let explicit = false;
  const frontier = new Set<string>();
  for (const [i, file] of files.entries()) {
    const header = file.sql.match(/^-- tgm-parents-v1 ([^\r\n]+)\r?\n/);
    let deps: string[] = i ? [files[i - 1]!.id] : [];
    if (/^\s*--\s*tgm-parents/im.test(file.sql)) {
      explicit = true;
      if (!header || /^\s*--\s*tgm-parents/im.test(file.sql.slice(header[0].length)))
        throw diagnostic('dag_invalid');
      try {
        deps = JSON.parse(header[1]!);
      } catch {
        throw diagnostic('dag_invalid');
      }
      if (
        !Array.isArray(deps) ||
        new Set(deps).size !== deps.length ||
        deps.some((id) => typeof id !== 'string' || !byId.has(id))
      )
        throw diagnostic('dag_invalid');
    } else if (explicit) {
      if (frontier.size !== 1) throw diagnostic('dag_invalid');
      deps = [...frontier];
    }
    parents.set(file.id, deps);
    if (heads.has(file.id)) frontier.add(file.id);
    for (const p of deps) {
      heads.delete(p);
      frontier.delete(p);
    }
  }
  if (!explicit) return { files: [...files], heads: [...heads], parents, explicit };
  if (byId.size !== files.length || files.some((f) => f.sql.startsWith('-- tgm-squash-')))
    throw diagnostic('dag_invalid');
  const ordered: MigrationFile[] = [];
  const remaining = new Map(parents);
  const done = new Set<string>();
  while (remaining.size) {
    const start = remaining.size;
    for (const [id, deps] of remaining)
      if (deps.every((p) => done.has(p))) {
        ordered.push(byId.get(id)!);
        done.add(id);
        remaining.delete(id);
      }
    if (remaining.size === start) throw diagnostic('dag_invalid');
  }
  return { files: ordered, heads: [...heads], parents, explicit };
}
export function assertLinearPrefix(
  files: readonly MigrationFile[],
  applied: readonly { id: string }[],
) {
  const ids = new Set(applied.map((a) => a.id));
  if (files.slice(0, ids.size).some((f) => !ids.has(f.id))) throw diagnostic('dag_prefix');
}

export function ancestry(parents: ReadonlyMap<string, string[]>, tips: readonly string[]) {
  const result = new Set<string>(),
    stack = [...tips];
  while (stack.length) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    const deps = parents.get(id);
    if (!deps) throw diagnostic('dag_invalid');
    result.add(id);
    stack.push(...deps);
  }
  return result;
}

export function historyState(files: readonly MigrationFile[], ids: readonly string[]) {
  const graph = dependencyGraph(files);
  const seen = new Set(ids);
  if (seen.size !== ids.length || ancestry(graph.parents, ids).size !== ids.length)
    throw diagnostic('dag_invalid');
  const applied = graph.files.filter((f) => seen.has(f.id));
  const heads = new Set(applied.map((f) => f.id));
  for (const f of applied) for (const parent of graph.parents.get(f.id)!) heads.delete(parent);
  return {
    applied,
    heads: [...heads],
    pending: graph.files.filter((f) => !seen.has(f.id)),
    parents: graph.parents,
  };
}
