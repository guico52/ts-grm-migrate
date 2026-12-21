import { diagnostic } from './diagnostics/error.js';
import type { Rename } from './rename.js';
import type { Column, Schema } from './schema/model.js';
import { checksumOf } from './store.js';

const key = (value: NonNullable<Column['renameFrom']>) => JSON.stringify(value);
function unique(mappings: readonly Rename[]) {
  const result: Rename[] = [];
  for (const m of mappings) {
    const previous = result.find(
      (r) => r.table === m.table && (r.from === m.from || r.to === m.to),
    );
    if (previous) {
      if (previous.from !== m.from || previous.to !== m.to) throw diagnostic('rename_invalid');
      continue;
    }
    result.push(m);
  }
  return result;
}

// Resolve logical names only through a known revision, never a naming heuristic.
export function fieldRenames(source: Schema, target: Schema, configured: readonly Rename[]) {
  const result = [...configured].sort((a, b) => Number(!!a.table) - Number(!!b.table));
  for (const table of target.tables) {
    const before = result.find((m) => !m.table && m.to === table.name)?.from;
    const existing =
      source.tables.find((t) => t.name === before) ??
      source.tables.find((t) => t.name === table.name);
    if (!existing) continue;
    for (const column of table.columns) {
      const hint = column.renameFrom;
      if (!hint) continue;
      const current = existing.columns.find((c) => c.name === column.name);
      const last = current?.renames?.at(-1);
      if (current?.fieldId && last?.to === column.name && last.source === key(hint)) continue;
      const old = existing.columns.filter((c) =>
        typeof hint === 'string' ? c.property === hint : c.name === hint.column,
      );
      if (old.length !== 1) throw diagnostic('rename_invalid');
      const from = old[0]!.name;
      if (from === column.name) continue;
      if (current || table.columns.some((c) => c.name === from)) throw diagnostic('rename_invalid');
      result.push({ table: table.name, from, to: column.name });
    }
  }
  return unique(result);
}

export function recordFields(
  source: Schema,
  target: Schema,
  mappings: readonly Rename[],
  id: string,
): Schema {
  return {
    tables: target.tables.map((table) => {
      const previous = source.tables.find(
        (t) =>
          t.name === (mappings.find((m) => !m.table && m.to === table.name)?.from ?? table.name),
      );
      const moved = mappings.find(
        (m) => !m.table && m.to === table.name && m.from === previous?.name,
      );
      return {
        ...table,
        ...(moved ? { tableRename: { migration: id, from: moved.from } } : {}),
        columns: table.columns.map((column) => {
          const mapping = mappings.find((m) => m.table === table.name && m.to === column.name);
          const old = previous?.columns.find((c) => c.name === (mapping?.from ?? column.name));
          if (!mapping && !column.property && !column.renameFrom && !old?.fieldId) return column;
          const fieldId = old?.fieldId ?? checksumOf(JSON.stringify([id, table.name, column.name]));
          const renames = [...(old?.renames ?? [])];
          const hint = column.renameFrom;
          if (mapping || (hint && (!old || renames.at(-1)?.source !== key(hint)))) {
            renames.push({
              migration: id,
              from: mapping?.from ?? old?.name ?? null,
              to: column.name,
              source: key(hint ?? { column: mapping!.from }),
            });
          }
          return { ...column, fieldId, ...(renames.length ? { renames } : {}) };
        }),
      };
    }),
  };
}
