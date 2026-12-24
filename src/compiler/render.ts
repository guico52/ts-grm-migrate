import {
  columnSql,
  constraintSql,
  indexKeys,
  quoteIdentifier as q,
  referentialActionSql,
} from '../ddl.js';
import { type CatalogObject, children, type Member, type Table } from '../protocol/catalog.js';
import { ProtocolError, requireThat } from '../protocol/input.js';
import type {
  ColumnDefinition,
  Expression,
  Operand,
  Reference,
  TableReference,
} from '../protocol/language.js';
import { utf8ByteLength } from '../support/sha256.js';

export type CompileDialect = 'postgres' | 'sqlite';
export function unsupported(detail: string): never {
  throw new ProtocolError('unsupported_ddl', detail);
}
const comparisons = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like' };
const arithmetic = { add: '+', sub: '-', mul: '*', div: '/' };
const actions = {
  cascade: 'CASCADE',
  noAction: 'NO_ACTION',
  restrict: 'RESTRICT',
  setNull: 'SET_NULL',
  setDefault: 'SET_DEFAULT',
} as const;

export class Renderer {
  readonly warnings = new Set<string>();
  constructor(readonly dialect: CompileDialect) {
    requireThat(
      dialect === 'postgres' || dialect === 'sqlite',
      'unsupported_dialect',
      String(dialect),
    );
  }
  get sqlite() {
    return this.dialect === 'sqlite';
  }
  // Reject physical collisions that the case-sensitive logical namespace permits.
  validate(objects: readonly CatalogObject[]) {
    const names = new Set<string>();
    const key = (s: string) => (this.sqlite ? s.replace(/[A-Z]/g, (c) => c.toLowerCase()) : s);
    const tables = new Map(objects.filter((o) => o.kind === 'table').map((t) => [t.id, t]));
    for (const item of objects) {
      const t = item.kind === 'table' ? item : tables.get(item.tableId)!;
      if (this.sqlite && t.schema !== 'public')
        unsupported('SQLite supports only the default logical namespace');
      if (!this.sqlite && (utf8ByteLength(item.name) > 63 || utf8ByteLength(t.schema) > 63))
        unsupported(`PostgreSQL identifier exceeds 63 bytes: ${item.name}`);
      if (
        this.sqlite &&
        /^(?:sqlite_)/i.test(item.name) &&
        (item.kind === 'table' || item.kind === 'index')
      )
        unsupported(item.name);
      const relation =
        item.kind === 'table' ||
        item.kind === 'index' ||
        (!this.sqlite && (item.kind === 'primaryKey' || item.kind === 'unique'));
      const scope = relation
        ? ['relation', t.schema]
        : [item.kind === 'column' ? 'column' : 'constraint', t.id];
      const k = JSON.stringify([...scope, key(item.name)]);
      requireThat(!names.has(k), 'physical_name_conflict', item.name);
      names.add(k);
    }
  }
  qualified(t: Table, name = t.name) {
    return this.sqlite ? q(name) : `${q(t.schema)}.${q(name)}`;
  }
  string(value: string) {
    requireThat(!value.includes('\0'), 'invalid_literal', 'NUL in SQL string');
    const escaped = value.replaceAll("'", "''");
    return !this.sqlite && escaped.includes('\\')
      ? `E'${escaped.replaceAll('\\', '\\\\')}'`
      : `'${escaped}'`;
  }
  type(d: ColumnDefinition): string {
    if (this.sqlite) {
      if (d.type === 'decimal')
        this.warnings.add('SQLite NUMERIC affinity does not guarantee fixed-point precision.');
      if (d.type === 'timestamp' && d.timezone) unsupported('SQLite timezone-aware timestamp');
      if (d.type === 'fixedString') unsupported('SQLite fixed-width padding');
      if (['date', 'timestamp', 'time', 'uuid', 'json'].includes(d.type))
        this.warnings.add('SQLite stores dates, times, UUIDs and JSON as text.');
      // INTEGER PRIMARY KEY would implicitly generate rowids for non-identity columns.
      if (d.type === 'boolean' || d.type.startsWith('int')) return 'int';
      if (d.type === 'decimal') return 'numeric';
      if (d.type.startsWith('float')) return 'real';
      return 'text';
    }
    switch (d.type) {
      case 'int16':
        return 'smallint';
      case 'int32':
        return 'integer';
      case 'int64':
        return 'bigint';
      case 'float32':
        return 'real';
      case 'float64':
        return 'double precision';
      case 'string':
      case 'fixedString': {
        if (d.length > 10485760) unsupported('PostgreSQL character length');
        return `${d.type === 'string' ? 'varchar' : 'char'}(${d.length})`;
      }
      case 'decimal':
        if (d.precision > 1000) unsupported('PostgreSQL numeric precision');
        return `numeric(${d.precision}, ${d.scale})`;
      case 'timestamp':
        return d.timezone ? 'timestamptz' : 'timestamp';
      case 'enum':
        return 'text';
      case 'json':
        return 'jsonb';
      default:
        return d.type;
    }
  }
  literal(value: NonNullable<ColumnDefinition['default']> | null) {
    if (value === null) return 'null';
    if (typeof value === 'string') return this.string(value);
    if (typeof value === 'boolean') return this.sqlite ? String(Number(value)) : String(value);
    if (typeof value === 'number') return String(value);
    if ('fn' in value) return 'current_timestamp';
    return 'decimal' in value ? value.decimal : value.int64;
  }
  column(col: Member<'column'>, inlinePrimary?: string) {
    const d = col.definition;
    const type = this.type(d);
    const identity = 'identity' in d ? d.identity : undefined;
    if (this.sqlite && identity) {
      if (
        !inlinePrimary ||
        (identity !== true &&
          (identity.strategy !== 'byDefault' ||
            (identity.start ?? 1) !== 1 ||
            (identity.increment ?? 1) !== 1))
      )
        unsupported('SQLite identity needs a single-column primary key and the default sequence');
      return `${q(col.name)} integer not null constraint ${q(inlinePrimary)} primary key autoincrement`;
    }
    let sql = columnSql(
      {
        name: col.name,
        type,
        autoIncrement: false,
        nullable: !!d.nullable,
        default: d.default === undefined ? undefined : this.literal(d.default),
        ordinal: 1,
        comment: d.comment,
        length: undefined,
      },
      this.dialect,
    );
    if (identity) {
      const options =
        identity === true
          ? ''
          : ` (start with ${identity.start ?? 1} increment by ${identity.increment ?? 1})`;
      const strategy =
        identity !== true && identity.strategy === 'always' ? 'always' : 'by default';
      sql += ` generated ${strategy} as identity${options}`;
    }
    if (d.type === 'enum')
      sql += ` check (${q(col.name)} in (${d.values.map((v) => this.string(v)).join(', ')}))`;
    if (this.sqlite && d.type === 'string') sql += ` check (length(${q(col.name)}) <= ${d.length})`;
    if (this.sqlite && d.type === 'boolean') sql += ` check (${q(col.name)} in (0, 1))`;
    return sql;
  }
  comments(t: Table, c?: Member<'column'>): string[] {
    const text = c ? c.definition.comment : t.comment;
    if (this.sqlite) {
      this.warnings.add('SQLite comments are catalog metadata only.');
      return [];
    }
    const target = c ? `column ${this.qualified(t)}.${q(c.name)}` : `table ${this.qualified(t)}`;
    return [`comment on ${target} is ${text == null ? 'null' : this.string(text)}`];
  }
}

export class Scope {
  private readonly byId: Map<string, CatalogObject>;
  constructor(
    readonly renderer: Renderer,
    readonly objects: readonly CatalogObject[],
  ) {
    this.byId = new Map(objects.map((o) => [o.id, o]));
  }
  private lookup(ref: Reference | TableReference) {
    requireThat(typeof ref === 'object' && 'id' in ref, 'unbound_reference', JSON.stringify(ref));
    const obj = this.byId.get(ref.id);
    requireThat(obj, 'unknown_object', ref.id);
    return obj;
  }
  private name = (ref: Reference) => this.lookup(ref).name;
  private value = (arg: Operand): string => {
    if (typeof arg !== 'object' || arg === null || 'decimal' in arg || 'int64' in arg)
      return this.renderer.literal(arg);
    if ('column' in arg) return q(this.name(arg.column));
    if ('self' in arg) throw new ProtocolError('unbound_reference', 'self');
    if ('fn' in arg) return `${arg.fn}(${arg.args.map(this.value).join(', ')})`;
    const op = Object.keys(arg)[0] as keyof typeof arithmetic;
    const [left, right] = Object.values(arg)[0]!;
    return `(${this.value(left)} ${arithmetic[op]} ${this.value(right)})`;
  };
  private expr = (e: Expression): string => {
    if ('and' in e) return `(${e.and.map(this.expr).join(' and ')})`;
    if ('or' in e) return `(${e.or.map(this.expr).join(' or ')})`;
    if ('not' in e) return `not (${this.expr(e.not)})`;
    if ('isNull' in e) return `${this.value(e.isNull)} is null`;
    if ('isNotNull' in e) return `${this.value(e.isNotNull)} is not null`;
    if ('in' in e || 'notIn' in e) {
      const [v, list] = 'in' in e ? e.in : e.notIn;
      return `${this.value(v)} ${'in' in e ? 'in' : 'not in'} (${list.map(this.value).join(', ')})`;
    }
    if ('between' in e) {
      const [v, lo, hi] = e.between;
      return `${this.value(v)} between ${this.value(lo)} and ${this.value(hi)}`;
    }
    const op = Object.keys(e)[0] as keyof typeof comparisons;
    const [left, right] = Object.values(e)[0]!;
    return `${this.value(left)} ${comparisons[op]} ${this.value(right)}`;
  };
  constraint(item: Member<'unique' | 'primaryKey' | 'check' | 'foreignKey'>) {
    const name = item.name;
    if (item.kind === 'check')
      return constraintSql(
        {
          kind: 'CHECK',
          name,
          expression: this.expr(item.definition.expression),
          values: [],
          implicit: undefined,
        },
        name,
      );
    const columns = item.definition.columns.map(this.name);
    if (item.kind === 'foreignKey') {
      const { references, onDelete = 'noAction', onUpdate = 'noAction' } = item.definition;
      const parent = this.lookup(references.table);
      requireThat(parent.kind === 'table', 'unknown_table', parent.name);
      const local = columns.map(q).join(', ');
      const remote = references.columns.map(this.name).map(q).join(', ');
      const deletion = referentialActionSql('delete', actions[onDelete]);
      const update = referentialActionSql('update', actions[onUpdate]);
      return `constraint ${q(name)} foreign key (${local}) references ${this.renderer.qualified(parent)} (${remote})${deletion}${update}`;
    }
    return constraintSql(
      {
        kind: item.kind === 'unique' ? 'UNIQUE' : 'PRIMARY_KEY',
        name,
        columns,
        implicit: undefined,
      },
      name,
    );
  }
  index(t: Table, index: Member<'index'>) {
    const { columns, unique = false } = index.definition;
    const keys = columns.map((k) =>
      typeof k === 'object' && 'column' in k ? k : { column: k, order: 'asc' as const },
    );
    const sql = indexKeys({
      name: index.name,
      unique,
      columns: keys.map((k) => this.name(k.column)),
      orders: keys.map((k) => k.order),
      predicate: undefined,
    });
    return `create ${unique ? 'unique ' : ''}index ${q(index.name)} on ${this.renderer.qualified(t)} (${sql})`;
  }
  create(t: Table) {
    const members = children(this.objects, t.id);
    const pk = members.find((o) => o.kind === 'primaryKey');
    const columns = members.filter((o) => o.kind === 'column');
    const identity = this.renderer.sqlite
      ? columns.find((c) => 'identity' in c.definition && c.definition.identity)
      : undefined;
    const parts = columns.map((c) => {
      const inline =
        pk?.definition.columns.length === 1 && this.name(pk.definition.columns[0]!) === c.name;
      return this.renderer.column(c, inline ? pk.name : undefined);
    });
    const tail: string[] = [],
      foreign: string[] = [];
    for (const item of members) {
      if (item.kind === 'column') {
        if (item.definition.comment !== undefined) tail.push(...this.renderer.comments(t, item));
      } else if (item.kind === 'index') tail.push(this.index(t, item));
      else if (item.kind === 'foreignKey' && !this.renderer.sqlite)
        foreign.push(`alter table ${this.renderer.qualified(t)} add ${this.constraint(item)}`);
      else if (!(identity && item.kind === 'primaryKey')) parts.push(this.constraint(item));
    }
    if (t.comment !== undefined) tail.push(...this.renderer.comments(t));
    const sql = `create table ${this.renderer.qualified(t)} (\n  ${parts.join(',\n  ')}\n)`;
    return { statements: [sql, ...tail], foreign };
  }
}
