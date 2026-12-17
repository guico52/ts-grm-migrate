import type { MigrateConfig } from '../config.js';
import { diagnostic } from '../diagnostics/error.js';
import type { Schema } from './model.js';

export interface ModelMetadata {
  indexes?: readonly {
    name: string;
    columns: readonly string[];
    unique?: boolean;
    predicate?: string;
  }[];
  comments?: Readonly<Record<string, string>>;
}

export function applyMetadata(model: Schema, config: MigrateConfig): Schema {
  const metadata = config.metadata;
  if (!metadata) return model;
  for (const name of Object.keys(metadata))
    if (!model.tables.some((t) => t.name === name))
      throw diagnostic('flow_schema_metadata_1', name);
  return {
    tables: model.tables.map((t) => {
      if (!Object.hasOwn(metadata, t.name)) return t;
      const m = metadata[t.name]!;
      const columns = new Set(t.columns.map((c) => c.name));
      const indexNames = new Set<string>();
      for (const index of m.indexes ?? []) {
        if (
          !index.name ||
          !index.columns.length ||
          indexNames.has(index.name) ||
          index.columns.some((c) => !columns.has(c))
        )
          throw diagnostic('flow_schema_metadata_2', t.name, index.name);
        if (index.predicate && config.dialect && !['postgres', 'sqlite'].includes(config.dialect))
          throw diagnostic('flow_schema_metadata_3');
        indexNames.add(index.name);
      }
      for (const key of Object.keys(m.comments ?? {})) {
        if (!columns.has(key) || !['postgres', 'mysql'].includes(config.dialect ?? 'postgres'))
          throw diagnostic('flow_schema_metadata_4', t.name, key);
      }
      return {
        ...t,
        columns: t.columns.map((c) =>
          m.comments && Object.hasOwn(m.comments, c.name)
            ? { ...c, comment: m.comments[c.name] }
            : c,
        ),
        indexes: (m.indexes ?? []).map((i) => ({
          name: i.name,
          columns: i.columns,
          unique: i.unique ?? false,
          predicate: i.predicate,
        })),
        indexesManaged: !!m.indexes,
        managedIndexNames: [...indexNames],
      };
    }),
  };
}
