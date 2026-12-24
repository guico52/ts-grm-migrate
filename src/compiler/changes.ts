import type { Member, Table } from '../protocol/catalog.js';
import { canonical } from '../protocol/input.js';
import type { ColumnDefinition } from '../protocol/language.js';
import { type Renderer, unsupported } from './render.js';

type Column = Member<'column'>;
export function same(a: unknown, b: unknown) {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b ?? null));
}
export function typeChanged(a: ColumnDefinition, b: ColumnDefinition) {
  const shape = ({ comment, default: initial, nullable, ...rest }: ColumnDefinition) => rest;
  return !same(shape(a), shape(b));
}
export function rebuildColumn(a: ColumnDefinition, b: ColumnDefinition) {
  return (
    typeChanged(a, b) ||
    !!a.nullable !== !!b.nullable ||
    (a.default === undefined) !== (b.default === undefined) ||
    !same(a.default, b.default)
  );
}
export function dropColumn(r: Renderer, t: Table, col: Column) {
  const alter = `alter table ${r.qualified(t)} drop`;
  const sql: string[] = [];
  if (r.mssql) {
    if (col.definition.default !== undefined)
      sql.push(`${alter} constraint ${r.q(r.defaultName(col))}`);
    if (['enum', 'json'].includes(col.definition.type))
      sql.push(`${alter} constraint ${r.q(r.guardName(col))}`);
  }
  return [...sql, `${alter} column ${r.q(col.name)}`];
}
export function addColumn(r: Renderer, t: Table, col: Column) {
  const d = col.definition;
  if (r.mysql && 'identity' in d && d.identity)
    unsupported('Add AUTO_INCREMENT together with its key when creating the table');
  if (
    r.sqlite &&
    ((!d.nullable && d.default == null) ||
      (d.default && typeof d.default === 'object' && 'fn' in d.default))
  )
    unsupported('SQLite ADD COLUMN requires a constant default or nullable column');
  const add = r.oracle || r.mssql ? 'add' : 'add column';
  return [
    `alter table ${r.qualified(t)} ${add} ${r.column(col)}`,
    ...(d.comment === undefined ? [] : r.comments(t, col)),
  ];
}
export function alterColumn(r: Renderer, t: Table, before: Column, after: Column) {
  const a = before.definition,
    b = after.definition;
  const name = r.q(after.name);
  const alter = `alter table ${r.qualified(t)}`;
  const prefix = `${alter} alter column ${name}`;
  const sql: string[] = [];
  const changing = typeChanged(a, b);
  const nullable = !!a.nullable !== !!b.nullable;
  const defaults =
    (a.default === undefined) !== (b.default === undefined) || !same(a.default, b.default);
  if (
    !same('identity' in a ? a.identity : null, 'identity' in b ? b.identity : null) ||
    (changing && 'identity' in a && a.identity)
  )
    unsupported('Changing identity columns');
  if (
    changing &&
    (a.type === 'enum' ||
      b.type === 'enum' ||
      ((r.mssql || r.oracle) && (a.type === 'json' || b.type === 'json')) ||
      ((r.oracle || r.mysql) && (a.type === 'boolean' || b.type === 'boolean')))
  )
    unsupported('Changing a type with an implicit CHECK');
  if (changing) r.warnings.add('Column type conversions can fail or round existing values.');
  if (r.sqlite) {
    if (rebuildColumn(a, b)) unsupported(`SQLite column.alter requires rebuilding ${t.name}`);
  } else if (r.mysql) {
    // MODIFY repeats column attributes. The existing CHECK is a separate object.
    if (!same(a, b)) sql.push(`${alter} modify column ${r.serverColumn(after, false)}`);
  } else if (r.oracle) {
    const parts = [name];
    if (changing) parts.push(r.type(b));
    if (defaults) parts.push('default', r.defaultSql(b) ?? 'null');
    if (nullable) parts.push(b.nullable ? 'null' : 'not null');
    if (parts.length > 1) sql.push(`${alter} modify (${parts.join(' ')})`);
  } else if (r.mssql) {
    const constraint = r.q(r.defaultName(after));
    if ((changing || defaults) && a.default !== undefined)
      sql.push(`${alter} drop constraint ${constraint}`);
    if (changing || nullable)
      sql.push(`${prefix} ${r.type(b)} ${b.nullable ? 'null' : 'not null'}`);
    if ((changing || defaults) && b.default !== undefined)
      sql.push(`${alter} add constraint ${constraint} default ${r.defaultSql(b)} for ${name}`);
  } else {
    if (changing) {
      if (a.default !== undefined) sql.push(`${prefix} drop default`);
      sql.push(`${prefix} type ${r.type(b)}`);
    }
    if (b.default !== undefined && (changing || defaults))
      sql.push(`${prefix} set default ${r.literal(b.default)}`);
    if (!changing && defaults && b.default === undefined) sql.push(`${prefix} drop default`);
    if (nullable) sql.push(`${prefix} ${b.nullable ? 'drop' : 'set'} not null`);
  }
  if (a.comment !== b.comment) sql.push(...r.comments(t, after));
  return sql;
}
