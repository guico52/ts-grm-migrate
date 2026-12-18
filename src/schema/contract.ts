import type { DdlGenerator } from '../ddl.js';
import { diagnostic } from '../diagnostics/error.js';
import type { DialectName } from '../dialect.js';
import { SchemaDiffer } from '../differ.js';
import { fromSnapshot, toSnapshot } from '../snapshot.js';
import type { Schema } from './model.js';

/** A pure adapter returns a complete schema in the requested dialect's physical names. */
export interface SchemaAdapter<T> {
  readonly version: 1;
  adapt(input: T, dialect: DialectName): Schema;
}
export function adaptSchema<T>(adapter: SchemaAdapter<T>, input: T, dialect: DialectName): Schema {
  if (adapter.version !== 1) throw diagnostic('adapter_invalid');
  const model = fromSnapshot(toSnapshot(adapter.adapt(input, dialect)));
  for (const t of model.tables) {
    if (!t.columns.length || t.constraints.filter((c) => c.kind === 'PRIMARY_KEY').length > 1)
      throw diagnostic('adapter_invalid');
    for (const fk of t.constraints) {
      if (fk.kind !== 'FOREIGN_KEY') continue;
      const parent = model.tables.find((p) => p.name === fk.referencedTable);
      if (
        !parent ||
        fk.referencedColumns.some((name) => !parent.columns.some((c) => c.name === name))
      )
        throw diagnostic('adapter_invalid');
    }
  }
  return model;
}
export function checkAdapter<T>(adapter: SchemaAdapter<T>, input: T, generator: DdlGenerator) {
  const { dialect } = generator;
  const schema = adaptSchema(adapter, input, dialect);
  const snapshot = toSnapshot(schema);
  const repeat = adaptSchema(adapter, input, dialect);
  const differ = new SchemaDiffer(dialect);
  if (snapshot !== toSnapshot(repeat) || differ.diff(schema, repeat).changes.length)
    throw diagnostic('adapter_invalid');
  const statements = generator.createStatements(schema);
  if (
    (schema.tables.length && !statements.length) ||
    statements.some((s) => !s.trim()) ||
    JSON.stringify(statements) !== JSON.stringify(generator.createStatements(repeat))
  )
    throw diagnostic('adapter_invalid');
  return { dialect, schema, snapshot, statements };
}
