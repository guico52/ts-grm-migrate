import type { MigrateConfig } from '../config.js';
import { diagnostic } from '../diagnostics/error.js';
import type { Schema } from './model.js';

export interface ModelMetadata {
  native?: Readonly<
    Record<
      string,
      { pgType?: string; generated?: string; using?: string; enum?: string | readonly string[] }
    >
  >;
  expressions?: Readonly<Record<string, string>>;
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
      const dialect = config.dialect ?? 'postgres';
      const fragment = (s: string) => typeof s === 'string' && s.trim() && !/;|--|\/\*/.test(s);
      for (const [name, spec] of Object.entries(m.native ?? {})) {
        const col = t.columns.find((c) => c.name === name);
        if (
          !col ||
          (spec.pgType !== undefined &&
            (dialect !== 'postgres' ||
              spec.enum !== undefined ||
              !/^([a-z_][a-z0-9_]*)(\[\])?$/.test(spec.pgType))) ||
          !['postgres', 'mysql'].includes(dialect) ||
          (spec.generated !== undefined &&
            (!fragment(spec.generated) || col.autoIncrement || col.default !== undefined)) ||
          (spec.using !== undefined && (dialect !== 'postgres' || !fragment(spec.using))) ||
          (spec.enum !== undefined &&
            (dialect === 'postgres'
              ? typeof spec.enum !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(spec.enum)
              : !Array.isArray(spec.enum) ||
                !spec.enum.length ||
                spec.enum.some((v) => typeof v !== 'string') ||
                new Set(spec.enum).size !== spec.enum.length))
        )
          throw diagnostic('native_unsupported', name);
      }
      const expressions = Object.entries(m.expressions ?? {}).map(([name, expression]) => {
        if (!name.trim() || !fragment(expression) || !['mysql', 'postgres'].includes(dialect))
          throw diagnostic('native_unsupported', name);
        indexNames.add(name);
        return { name, expression, columns: [], unique: false, predicate: undefined };
      });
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
        columns: t.columns.map((c) => {
          const spec = m.native?.[c.name];
          const type =
            spec?.pgType ??
            (!spec?.enum
              ? c.type
              : typeof spec.enum === 'string'
                ? spec.enum
                : `enum(${spec.enum.map((v) => `'${v.replaceAll("'", "''")}'`).join(',')})`);
          return {
            ...c,
            type,
            ...(spec?.generated ? { generated: spec.generated } : {}),
            ...(spec?.using ? { using: spec.using } : {}),
            ...(m.comments && Object.hasOwn(m.comments, c.name)
              ? { comment: m.comments[c.name] }
              : {}),
          };
        }),
        indexes: [
          ...expressions,
          ...indexes.map((i) => ({
            name: i.name,
            columns: i.columns,
            unique: i.unique ?? false,
            predicate: i.predicate,
          })),
        ],
        indexesManaged: !!m.indexes || !!m.expressions,
        managedIndexNames: [...indexNames],
      };
    }),
  };
}
