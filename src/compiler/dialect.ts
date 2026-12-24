import { quoteIdentifier } from '../ddl.js';
import type { DialectName } from '../dialect.js';
import { quoteMysqlIdentifier, quoteMysqlLiteral } from '../mysql/sql.js';
import type { CatalogObject, Member, Table } from '../protocol/catalog.js';
import { ProtocolError, requireThat } from '../protocol/input.js';
import type { ColumnDefinition } from '../protocol/language.js';
import { ServerSql } from '../server/sql.js';
import { utf8ByteLength } from '../support/sha256.js';

export type CompileDialect = DialectName;
export function unsupported(detail: string): never {
  throw new ProtocolError('unsupported_ddl', detail);
}
type Column = Member<'column'>;
type Constraint = Member<'primaryKey' | 'unique' | 'foreignKey' | 'check'>;

export class DialectSql {
  readonly warnings = new Set<string>();
  readonly q: (name: string) => string;
  constructor(readonly dialect: CompileDialect) {
    requireThat(
      ['postgres', 'sqlite', 'mysql', 'mssql', 'oracle'].includes(dialect),
      'unsupported_dialect',
      String(dialect),
    );
    if (dialect === 'mssql' || dialect === 'oracle') {
      const server = new ServerSql(dialect, '');
      this.q = (name) => server.identifier(name);
    } else this.q = this.mysql ? quoteMysqlIdentifier : quoteIdentifier;
  }
  get sqlite() {
    return this.dialect === 'sqlite';
  }
  get mysql() {
    return this.dialect === 'mysql';
  }
  get oracle() {
    return this.dialect === 'oracle';
  }
  get mssql() {
    return this.dialect === 'mssql';
  }
  schema(t: Table) {
    if (t.schema !== 'public' || this.dialect === 'postgres') return t.schema;
    return this.mssql ? 'dbo' : '';
  }
  qualified(t: Table, name = t.name) {
    const schema = this.schema(t);
    return schema ? `${this.q(schema)}.${this.q(name)}` : this.q(name);
  }
  string(value: string) {
    requireThat(!value.includes('\0'), 'invalid_literal', 'NUL in SQL string');
    if (this.mysql) {
      // Quoting a backslash is ambiguous unless the connection's sql_mode is known.
      if (value.includes('\\')) unsupported('MySQL backslash literals require a known SQL mode');
      return quoteMysqlLiteral(value);
    }
    const escaped = value.replaceAll("'", "''");
    if (this.dialect === 'postgres' && escaped.includes('\\'))
      return `E'${escaped.replaceAll('\\', '\\\\')}'`;
    return `${this.mssql ? 'N' : ''}'${escaped}'`;
  }
  private identifier(name: string) {
    if (this.dialect === 'postgres' && utf8ByteLength(name) > 63)
      unsupported(`PostgreSQL identifier exceeds 63 bytes: ${name}`);
    if (this.oracle && (utf8ByteLength(name) > 128 || name.includes('"') || name === 'ROWID'))
      unsupported(`Oracle identifier: ${name}`);
    if (this.mssql && (name.length > 128 || name.endsWith(' ')))
      unsupported(`SQL Server identifier: ${name}`);
    if (
      this.mysql &&
      (name.length > 64 || name.endsWith(' ') || /[\u{10000}-\u{10ffff}]/u.test(name))
    )
      unsupported(`MySQL identifier: ${name}`);
  }
  validate(objects: readonly CatalogObject[]) {
    const names = new Set<string>();
    const key = (s: string) =>
      this.mysql || this.mssql
        ? s.toLowerCase()
        : this.sqlite
          ? s.replace(/[A-Z]/g, (c) => c.toLowerCase())
          : s;
    const claim = (scope: string, owner: string, name: string) => {
      this.identifier(name);
      const k = JSON.stringify([scope, key(owner), key(name)]);
      requireThat(!names.has(k), 'physical_name_conflict', name);
      names.add(k);
    };
    const tables = new Map(objects.filter((o) => o.kind === 'table').map((t) => [t.id, t]));
    const identities = new Set<string>();
    for (const item of objects) {
      const t = item.kind === 'table' ? item : tables.get(item.tableId)!;
      const schema = this.schema(t);
      if (this.sqlite && schema) unsupported('SQLite supports only the default logical namespace');
      this.identifier(item.name);
      this.identifier(schema);
      const name = item.name;
      if (this.sqlite && /^sqlite_/i.test(name) && (item.kind === 'table' || item.kind === 'index'))
        unsupported(name);
      if (this.mysql && item.kind === 'table' && /[./\\]/.test(name + schema))
        unsupported('MySQL table or schema name');
      if (item.kind === 'table') claim('relation', schema, name);
      else if (item.kind === 'column') {
        claim('column', t.id, name);
        if (
          (this.mysql || this.mssql) &&
          'identity' in item.definition &&
          item.definition.identity
        ) {
          if (identities.has(t.id)) unsupported('Only one identity per table');
          identities.add(t.id);
        }
        if (this.mssql && item.definition.default !== undefined)
          claim('relation', schema, this.defaultName(item));
        if (this.mssql && ['enum', 'json'].includes(item.definition.type))
          claim('relation', schema, this.guardName(item));
      } else if (item.kind === 'index') {
        if (this.mysql && name.toUpperCase() === 'PRIMARY') unsupported(name);
        if (this.mysql || this.mssql) claim('index', t.id, name);
        else claim(this.oracle ? 'index' : 'relation', schema, name);
      } else {
        const keyConstraint = item.kind === 'primaryKey' || item.kind === 'unique';
        if (this.mssql) claim('relation', schema, name);
        else if (this.oracle) claim('constraint', schema, name);
        else if (this.mysql && !keyConstraint) claim(item.kind, schema, name);
        else claim('constraint', t.id, name);
        if (keyConstraint) {
          if (this.dialect === 'postgres') claim('relation', schema, name);
          if (this.oracle) claim('index', schema, name);
          if (this.mssql || this.mysql)
            claim('index', t.id, this.mysql && item.kind === 'primaryKey' ? 'PRIMARY' : name);
        }
      }
    }
  }
  defaultName(c: Column) {
    return `df_${c.id}`;
  }
  guardName(c: Column) {
    return `ck_${c.id}`;
  }
  serverType(d: ColumnDefinition) {
    const pick = (mysql: string, mssql: string, oracle: string) =>
      this.mysql ? mysql : this.mssql ? mssql : oracle;
    switch (d.type) {
      case 'int16':
        return pick('smallint', 'smallint', 'number(5)');
      case 'int32':
        return pick('int', 'int', 'number(10)');
      case 'int64':
        return pick('bigint', 'bigint', 'number(19)');
      case 'boolean':
        return pick('boolean', 'bit', 'number(1)');
      case 'float32':
        return pick('float', 'real', 'binary_float');
      case 'float64':
        return pick('double', 'float(53)', 'binary_double');
      case 'decimal':
        if (d.precision > (this.mysql ? 65 : 38) || (this.mysql && d.scale > 30))
          unsupported('Decimal precision or scale');
        return `${this.oracle ? 'number' : 'decimal'}(${d.precision}, ${d.scale})`;
      case 'enum':
      case 'string':
      case 'fixedString': {
        const width =
          d.type === 'enum' ? d.values.reduce((n, v) => Math.max(n, [...v].length), 1) : d.length;
        const fixed = d.type === 'fixedString';
        if (width > (this.mysql ? (fixed ? 255 : 16383) : this.oracle && fixed ? 2000 : 4000))
          unsupported('Character length');
        return pick(
          `${fixed ? 'char' : 'varchar'}(${width})`,
          `${fixed ? 'nchar' : 'nvarchar'}(${width})`,
          `${fixed ? 'char' : 'varchar2'}(${width} char)`,
        );
      }
      case 'date':
        return 'date';
      case 'time':
        if (this.oracle) unsupported('Oracle has no TIME column type');
        return 'time(6)';
      case 'timestamp':
        if (this.mysql && d.timezone) unsupported('MySQL timezone-aware timestamp');
        return pick(
          'datetime(6)',
          d.timezone ? 'datetimeoffset(6)' : 'datetime2(6)',
          d.timezone ? 'timestamp with time zone' : 'timestamp',
        );
      case 'text':
        return pick('longtext', 'nvarchar(max)', 'clob');
      case 'uuid':
        return pick('char(36)', 'uniqueidentifier', 'varchar2(36 char)');
      case 'json':
        return pick('json', 'nvarchar(max)', 'clob');
    }
  }
  rename(t: Table, item: CatalogObject, to: string): string[] {
    const q = this.q,
      table = this.qualified(t),
      name = q(item.name),
      next = q(to);
    const alter = `alter table ${table}`;
    if (this.mssql) {
      const member = item.kind === 'column' || item.kind === 'index';
      const full = member ? `${table}.${name}` : this.qualified(t, item.name);
      const kind = member ? item.kind.toUpperCase() : 'OBJECT';
      return [`exec sys.sp_rename ${this.string(full)}, ${this.string(to)}, N'${kind}'`];
    }
    if (item.kind === 'table')
      return [`${alter} rename to ${this.mysql ? this.qualified(t, to) : next}`];
    if (item.kind === 'column') return [`${alter} rename column ${name} to ${next}`];
    if (this.mysql) {
      if (item.kind === 'primaryKey') {
        this.warnings.add(
          'MySQL stores the primary key under PRIMARY. Its logical rename changes only catalog metadata.',
        );
        return [];
      }
      if (item.kind === 'index' || item.kind === 'unique')
        return [`${alter} rename index ${name} to ${next}`];
      unsupported('MySQL CHECK and foreign keys must be replaced');
    }
    const index = `alter index ${this.qualified(t, item.name)} rename to ${next}`;
    if (item.kind === 'index') return [index];
    const sql = `${alter} rename constraint ${name} to ${next}`;
    return this.oracle && (item.kind === 'unique' || item.kind === 'primaryKey')
      ? [sql, index]
      : [sql];
  }
  dropIndex(t: Table, name: string) {
    return this.mysql || this.mssql
      ? `drop index ${this.q(name)} on ${this.qualified(t)}`
      : `drop index ${this.qualified(t, name)}`;
  }
  dropConstraint(t: Table, c: Constraint) {
    const prefix = `alter table ${this.qualified(t)} drop`;
    if (this.mysql) {
      if (c.kind === 'primaryKey') return `${prefix} primary key`;
      const kind =
        c.kind === 'unique' ? 'index' : c.kind === 'foreignKey' ? 'foreign key' : 'check';
      return `${prefix} ${kind} ${this.q(c.name)}`;
    }
    return `${prefix} constraint ${this.q(c.name)}`;
  }
}
