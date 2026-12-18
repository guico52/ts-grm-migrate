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
          typeof index.name !== 'string' ||
          !index.name.trim() ||
          !Array.isArray(index.columns) ||
          new Set(index.columns).size !== index.columns.length ||
          (index.unique !== undefined && typeof index.unique !== 'boolean') ||
          (index.predicate !== undefined &&
            (typeof index.predicate !== 'string' || !index.predicate.trim())) ||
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
        if (
          typeof m.comments?.[key] !== 'string' ||
          !columns.has(key) ||
          !['postgres', 'mysql'].includes(config.dialect ?? 'postgres')
        )
          throw diagnostic('flow_schema_metadata_4', t.name, key);
      }
      // MySQL reports a UNIQUE INDEX as a UNIQUE constraint in information_schema.
      const constraints = [...t.constraints];
      const indexes = (m.indexes ?? []).filter((index) => {
        if (config.dialect !== 'mysql' || !index.unique) return true;
        if (
          constraints.some(
            (c) =>
              c.kind === 'UNIQUE' && JSON.stringify(c.columns) === JSON.stringify(index.columns),
          )
        )
          throw diagnostic('flow_schema_metadata_2', t.name, index.name);
        constraints.push({
          kind: 'UNIQUE',
          name: index.name,
          columns: index.columns,
          implicit: undefined,
        });
        return false;
      });
      return {
        ...t,
        constraints,
        columns: t.columns.map((c) =>
          m.comments && Object.hasOwn(m.comments, c.name)
            ? { ...c, comment: m.comments[c.name] }
            : c,
        ),
        indexes: indexes.map((i) => ({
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
