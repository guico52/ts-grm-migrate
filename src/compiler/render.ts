import { columnSql, indexKeys, referentialActionSql } from '../ddl.js';
import { type CatalogObject, children, type Member, type Table } from '../protocol/catalog.js';
import { ProtocolError, requireThat } from '../protocol/input.js';
import type {
  ColumnDefinition,
  Expression,
  Operand,
  Reference,
  TableReference,
} from '../protocol/language.js';
import { DialectSql, unsupported } from './dialect.js';

export { type CompileDialect, unsupported } from './dialect.js';

const comparisons = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=', like: 'like' };
const arithmetic = { add: '+', sub: '-', mul: '*', div: '/' };
const actions = {
  cascade: 'CASCADE',
  noAction: 'NO_ACTION',
  restrict: 'RESTRICT',
  setNull: 'SET_NULL',
  setDefault: 'SET_DEFAULT',
} as const;

export class Renderer extends DialectSql {
  type(d: ColumnDefinition): string {
    if (this.mysql || this.oracle || this.mssql) return this.serverType(d);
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
    if (typeof value === 'boolean')
      return this.sqlite || this.mssql || this.oracle ? String(Number(value)) : String(value);
    if (typeof value === 'number') return String(value);
    if ('fn' in value)
      return this.mysql
        ? 'current_timestamp(6)'
        : this.mssql
          ? 'sysdatetime()'
          : 'current_timestamp';
    return 'decimal' in value ? value.decimal : value.int64;
  }
  defaultSql(d: ColumnDefinition) {
    const v = d.default;
    if (v === undefined) return undefined;
    if (this.oracle && typeof v === 'string') {
      if (!v) unsupported('Oracle treats empty strings as NULL');
      if (d.type === 'date') return `date ${this.string(v)}`;
      if (d.type === 'timestamp') {
        const text = v.replace('T', ' ').replace(/Z$/, '+00:00');
        const mask = `YYYY-MM-DD HH24:MI:SS${text.includes('.') ? '.FF' : ''}${d.timezone ? 'TZH:TZM' : ''}`;
        return `${d.timezone ? 'to_timestamp_tz' : 'to_timestamp'}(${this.string(text)}, '${mask}')`;
      }
    }
    if (
      this.mssql &&
      d.type === 'timestamp' &&
      d.timezone &&
      typeof v === 'object' &&
      v &&
      'fn' in v
    )
      return 'sysdatetimeoffset()';
    const sql = this.literal(v);
    return this.mysql && (d.type === 'text' || d.type === 'json') ? `(${sql})` : sql;
  }
  serverColumn(col: Member<'column'>, includeCheck = true) {
    const d = col.definition;
    const name = this.q(col.name);
    const identity = 'identity' in d ? d.identity : undefined;
    let sql = `${name} ${this.type(d)}`;
    if (identity) {
      const start = identity === true ? 1 : (identity.start ?? 1);
      const step = identity === true ? 1 : (identity.increment ?? 1);
      const always = identity !== true && identity.strategy === 'always';
      if (this.mysql) {
        if (start !== 1 || step !== 1 || always) unsupported('MySQL AUTO_INCREMENT options');
        sql += ' auto_increment';
      } else if (this.mssql) {
        if (!always)
          this.warnings.add('SQL Server requires IDENTITY_INSERT for explicit identity values.');
        sql += ` identity(${start}, ${step})`;
      } else
        sql += ` generated ${always ? 'always' : 'by default'} as identity (start with ${start} increment by ${step})`;
    }
    const def = this.defaultSql(d);
    if (this.oracle && def !== undefined) sql += ` default ${def}`;
    if (!this.oracle || !identity) sql += d.nullable ? ' null' : ' not null';
    if (!this.oracle && def !== undefined) {
      if (this.mssql) sql += ` constraint ${this.q(this.defaultName(col))}`;
      sql += ` default ${def}`;
    }
    if (this.mysql && d.comment !== undefined) sql += ` comment ${this.string(d.comment)}`;
    let check = '';
    if (d.type === 'enum') {
      if (this.oracle && d.values.includes('')) unsupported('Oracle empty enum value');
      check = `${name} in (${d.values.map((v) => this.string(v)).join(', ')})`;
    }
    if (d.type === 'boolean' && !this.mssql) check = `${name} in (0, 1)`;
    if (d.type === 'json' && !this.mysql)
      check = this.oracle ? `${name} is json` : `isjson(${name}) = 1`;
    if (check && includeCheck) {
      if (this.mssql) sql += ` constraint ${this.q(this.guardName(col))}`;
      sql += ` check (${check})`;
    }
    return sql;
  }
  column(col: Member<'column'>, inlinePrimary?: string) {
    if (this.oracle || this.mysql || this.mssql) return this.serverColumn(col);
    const q = this.q;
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
    const q = this.q;
    const text = c ? c.definition.comment : t.comment;
    if (this.mysql)
      return c ? [] : [`alter table ${this.qualified(t)} comment = ${this.string(text ?? '')}`];
    if (this.mssql) {
      this.warnings.add('SQL Server comments are catalog metadata only.');
      return [];
    }
    if (this.sqlite) {
      this.warnings.add('SQLite comments are catalog metadata only.');
      return [];
    }
    const target = c ? `column ${this.qualified(t)}.${q(c.name)}` : `table ${this.qualified(t)}`;
    return [
      `comment on ${target} is ${text == null ? (this.oracle ? "''" : 'null') : this.string(text)}`,
    ];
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
  private keyName = (ref: Reference) => {
    const c = this.lookup(ref);
    const r = this.renderer;
    if (
      c.kind === 'column' &&
      (r.oracle || r.mysql || r.mssql) &&
      ['text', 'json'].includes(c.definition.type)
    )
      unsupported(`A bounded key column is required for ${c.name}`);
    return c.name;
  };
  private value = (arg: Operand): string => {
    if (typeof arg !== 'object' || arg === null || 'decimal' in arg || 'int64' in arg)
      return this.renderer.literal(arg);
    if ('column' in arg) return this.renderer.q(this.name(arg.column));
    if ('self' in arg) throw new ProtocolError('unbound_reference', 'self');
    if ('fn' in arg) {
      const fn =
        arg.fn === 'length'
          ? this.renderer.mysql
            ? 'char_length'
            : this.renderer.mssql
              ? 'len'
              : 'length'
          : arg.fn;
      return `${fn}(${arg.args.map(this.value).join(', ')})`;
    }
    const op = Object.keys(arg)[0] as keyof typeof arithmetic;
    const [left, right] = Object.values(arg)[0]!;
    return `(${this.value(left)} ${arithmetic[op]} ${this.value(right)})`;
  };
  expr = (e: Expression): string => {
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
    const r = this.renderer,
      q = r.q,
      name = item.name;
    const prefix = `constraint ${q(name)}`;
    if (item.kind === 'check') return `${prefix} check (${this.expr(item.definition.expression)})`;
    const columns = item.definition.columns.map(this.keyName);
    if (item.kind === 'foreignKey') {
      const { references, onDelete = 'noAction', onUpdate = 'noAction' } = item.definition;
      const parent = this.lookup(references.table);
      requireThat(parent.kind === 'table', 'unknown_table', parent.name);
      const local = columns.map(q).join(', ');
      const remote = references.columns.map(this.name).map(q).join(', ');
      if (
        r.oracle &&
        (onUpdate !== 'noAction' || !['noAction', 'cascade', 'setNull'].includes(onDelete))
      )
        unsupported('Oracle foreign key action');
      if (r.mysql && [onDelete, onUpdate].includes('setDefault')) unsupported('MySQL SET DEFAULT');
      if (r.mssql && [onDelete, onUpdate].includes('restrict'))
        unsupported('SQL Server RESTRICT, use noAction');
      const deletion = referentialActionSql('delete', actions[onDelete]);
      const update = referentialActionSql('update', actions[onUpdate]);
      return `constraint ${q(name)} foreign key (${local}) references ${this.renderer.qualified(parent)} (${remote})${deletion}${update}`;
    }
    const key = item.kind === 'unique' ? 'unique' : 'primary key';
    return `${prefix} ${key} (${columns.map(q).join(', ')})`;
  }
  index(t: Table, index: Member<'index'>) {
    const { columns, unique = false } = index.definition;
    const keys = columns.map((k) =>
      typeof k === 'object' && 'column' in k ? k : { column: k, order: 'asc' as const },
    );
    const sql = indexKeys(
      {
        name: index.name,
        unique,
        columns: keys.map((k) => this.keyName(k.column)),
        orders: keys.map((k) => k.order),
        predicate: undefined,
      },
      this.renderer.q,
    );
    return `create ${unique ? 'unique ' : ''}index ${this.renderer.oracle ? this.renderer.qualified(t, index.name) : this.renderer.q(index.name)} on ${this.renderer.qualified(t)} (${sql})`;
  }
  create(t: Table, physicalName = t.name) {
    const members = children(this.objects, t.id);
    const pk = members.find((o) => o.kind === 'primaryKey');
    const columns = members.filter((o) => o.kind === 'column');
    const identity = this.renderer.sqlite
      ? columns.find((c) => 'identity' in c.definition && c.definition.identity)
      : undefined;
    if (this.renderer.mysql) {
      for (const col of columns)
        if ('identity' in col.definition && col.definition.identity) {
          const indexed = members.some(
            (o) =>
              (o.kind === 'primaryKey' || o.kind === 'unique') &&
              this.name(o.definition.columns[0]!) === col.name,
          );
          if (!indexed) unsupported('AUTO_INCREMENT needs a leading primary or unique key column');
        }
    }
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
    const sql = `create table ${this.renderer.qualified(t, physicalName)} (\n  ${parts.join(',\n  ')}\n)${this.renderer.mysql ? ' engine=InnoDB' : ''}`;
    return { statements: [sql, ...tail], foreign };
  }
}
