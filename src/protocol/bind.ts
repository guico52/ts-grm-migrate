import {
  type CatalogObject,
  children,
  type Member,
  resolveMember,
  resolveTable,
  type Table,
} from './catalog.js';
import { canonical, requireThat } from './input.js';
import type { ColumnDefinition, Expression, Operand, Reference } from './language.js';

function family(type: ColumnDefinition['type']) {
  switch (type) {
    case 'int16':
    case 'int32':
    case 'int64':
    case 'decimal':
    case 'float32':
    case 'float64':
      return 'numeric';
    case 'string':
    case 'fixedString':
    case 'text':
    case 'enum':
    case 'uuid':
      return 'string';
    default:
      return type;
  }
}
function checkColumn(d: ColumnDefinition) {
  if (d.type === 'decimal')
    requireThat(d.scale <= d.precision, 'invalid_type', 'scale exceeds precision');
  if (d.type === 'enum')
    requireThat(new Set(d.values).size === d.values.length, 'invalid_type', 'Duplicate enum value');
  if ('identity' in d && d.identity)
    requireThat(
      !d.nullable && d.default === undefined,
      'invalid_identity',
      'An identity must be required and have no explicit default',
    );
  if ('identity' in d && d.identity && d.identity !== true) {
    const max =
      d.type === 'int16' ? 32767 : d.type === 'int32' ? 2147483647 : Number.MAX_SAFE_INTEGER;
    requireThat(
      (d.identity.start ?? 1) <= max && (d.identity.increment ?? 1) <= max,
      'invalid_identity',
      'Identity parameters exceed the column range',
    );
  }
  const v = d.default;
  if (v === undefined) return;
  if (v === null) {
    requireThat(d.nullable, 'invalid_default', 'NULL on a required column');
    return;
  }
  if (typeof v === 'object' && 'fn' in v) {
    requireThat(d.type === 'timestamp', 'invalid_default', v.fn);
    return;
  }
  const t = family(d.type);
  if (t === 'numeric') {
    requireThat(typeof v === 'number' || typeof v === 'object', 'invalid_default', d.type);
    if (d.type === 'int16' || d.type === 'int32' || d.type === 'int64') {
      requireThat(
        typeof v === 'number' ? Number.isSafeInteger(v) : 'int64' in v,
        'invalid_default',
        d.type,
      );
      const value = BigInt(typeof v === 'number' ? v : 'int64' in v ? v.int64 : 0);
      const bound = 2n ** (BigInt(d.type.slice(3)) - 1n);
      requireThat(value >= -bound && value < bound, 'invalid_default', d.type);
    }
    if (d.type === 'decimal') {
      const text = typeof v === 'number' ? String(v) : 'decimal' in v ? v.decimal : v.int64;
      const [whole, frac = ''] = text.replace(/^-/, '').split('.');
      requireThat(
        !/[eE]/.test(text) &&
          whole!.replace(/^0+/, '').length <= d.precision - d.scale &&
          frac.length <= d.scale,
        'invalid_default',
        'Decimal exceeds precision or scale',
      );
    }
  } else if (t === 'boolean') requireThat(typeof v === 'boolean', 'invalid_default', d.type);
  else {
    requireThat(typeof v === 'string', 'invalid_default', d.type);
    if (d.type === 'uuid')
      requireThat(
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v),
        'invalid_default',
        d.type,
      );
    if (d.type === 'json') {
      let valid = true;
      try {
        JSON.parse(v);
      } catch {
        valid = false;
      }
      requireThat(valid, 'invalid_default', d.type);
    }
    if (d.type === 'date' || d.type === 'timestamp') {
      const date = v.slice(0, 10);
      const parsed = new Date(`${date}T00:00:00Z`);
      requireThat(
        /^\d{4}-\d\d-\d\d$/.test(date) &&
          !Number.isNaN(parsed.valueOf()) &&
          parsed.toISOString().slice(0, 10) === date,
        'invalid_default',
        d.type,
      );
      if (d.type === 'date') requireThat(date === v, 'invalid_default', d.type);
    }
    if (d.type === 'time' || d.type === 'timestamp') {
      const time = d.type === 'time' ? v : v.slice(11);
      const match =
        /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(Z|[+-](?:0\d|1[0-4]):[0-5]\d)?$/.exec(time);
      requireThat(
        match &&
          (d.type === 'time'
            ? !match[1]
            : /[T ]/.test(v[10] ?? '') && !!('timezone' in d && d.timezone) === !!match[1]),
        'invalid_default',
        d.type,
      );
    }
    if (d.type === 'enum') requireThat(d.values.includes(v), 'invalid_default', v);
    if ('length' in d)
      requireThat([...v].length <= d.length, 'invalid_default', 'String exceeds length');
  }
}

type ColumnLookup = (ref: Reference) => Member<'column'>;
function bindExpression(expr: Expression, get: ColumnLookup, self?: string): Expression {
  function infer(value: Operand): { value: Operand; type: string } {
    if (value === null) return { value, type: 'null' };
    if (typeof value !== 'object')
      return { value, type: typeof value === 'number' ? 'numeric' : typeof value };
    if ('decimal' in value || 'int64' in value) return { value, type: 'numeric' };
    if ('column' in value || 'self' in value) {
      const ref = 'column' in value ? value.column : self;
      requireThat(ref, 'missing_self', 'self is only valid in field checks');
      const col = get(ref);
      return { value: { column: { id: col.id } }, type: family(col.definition.type) };
    }
    if ('fn' in value) {
      const args = value.args.map(infer);
      const type = args.find((a) => a.type !== 'null')?.type;
      if (value.fn === 'coalesce')
        requireThat(
          type && args.length >= 2 && args.every((a) => a.type === type || a.type === 'null'),
          'invalid_expression',
          value.fn,
        );
      else
        requireThat(
          args.length === 1 && type === (value.fn === 'abs' ? 'numeric' : 'string'),
          'invalid_expression',
          value.fn,
        );
      return {
        value: { fn: value.fn, args: args.map((a) => a.value) },
        type: value.fn === 'length' ? 'numeric' : type!,
      };
    }
    const op = Object.keys(value)[0]!;
    const args = (Object.values(value)[0] as Operand[]).map(infer);
    requireThat(
      args.every((a) => a.type === 'numeric'),
      'invalid_expression',
      `${op} expects numbers`,
    );
    return { value: { [op]: args.map((a) => a.value) } as Operand, type: 'numeric' };
  }
  if ('and' in expr) return { and: expr.and.map((e) => bindExpression(e, get, self)) };
  if ('or' in expr) return { or: expr.or.map((e) => bindExpression(e, get, self)) };
  if ('not' in expr) return { not: bindExpression(expr.not, get, self) };
  if ('isNull' in expr) return { isNull: infer(expr.isNull).value };
  if ('isNotNull' in expr) return { isNotNull: infer(expr.isNotNull).value };
  const op = Object.keys(expr)[0]!;
  const list = 'in' in expr ? expr.in : 'notIn' in expr ? expr.notIn : undefined;
  const values: Operand[] = list ? [list[0], ...list[1]] : Object.values(expr)[0];
  const args = values.map(infer);
  const type = args[0]!.type;
  requireThat(
    type !== 'null' && args.every((a) => a.type === type) && (op !== 'like' || type === 'string'),
    'invalid_expression',
    `Incompatible operands for ${op}`,
  );
  return { [op]: list ? [args[0]!.value, list[1]] : args.map((a) => a.value) } as Expression;
}

function typeSignature(d: ColumnDefinition) {
  const { comment: _comment, nullable: _nullable, default: _default, ...type } = d;
  if ('identity' in type) delete type.identity;
  if (type.type === 'timestamp') type.timezone ??= false;
  return JSON.stringify(canonical(type));
}

export function bindMember(
  objects: readonly CatalogObject[],
  table: Table,
  item: Member,
  self?: string,
): Member {
  const dependencies = new Set([table.id]);
  const lookup =
    (tableId: string): ColumnLookup =>
    (ref) => {
      const c = resolveMember(objects, 'column', ref, tableId);
      dependencies.add(c.id);
      return c;
    };
  const get = lookup(table.id);
  const keys = (refs: Reference[], find = get) => {
    const ids = refs.map((r) => find(r).id);
    requireThat(new Set(ids).size === ids.length, 'duplicate_column', item.name);
    return ids.map((id) => ({ id }));
  };
  function bind(): Member {
    switch (item.kind) {
      case 'column': {
        checkColumn(item.definition);
        return {
          ...item,
          definition: { ...item.definition, nullable: item.definition.nullable ?? false },
        };
      }
      case 'primaryKey':
      case 'unique': {
        const columns = keys(item.definition.columns);
        if (item.kind === 'primaryKey')
          requireThat(
            columns.every((c) => !get(c).definition.nullable),
            'invalid_primary_key',
            item.name,
          );
        return { ...item, definition: { columns } };
      }
      case 'index': {
        const entries = item.definition.columns.map((c) =>
          typeof c === 'object' && 'column' in c ? c : { column: c, order: 'asc' as const },
        );
        const columns = keys(entries.map((c) => c.column)).map((column, i) => ({
          column,
          order: entries[i]!.order,
        }));
        return { ...item, definition: { columns, unique: item.definition.unique ?? false } };
      }
      case 'check':
        return {
          ...item,
          definition: { expression: bindExpression(item.definition.expression, get, self) },
        };
      case 'foreignKey': {
        const {
          references,
          columns,
          onDelete = 'noAction',
          onUpdate = 'noAction',
        } = item.definition;
        const target = resolveTable(objects, references.table, table.schema);
        dependencies.add(target.id);
        const local = keys(columns),
          remote = keys(references.columns, lookup(target.id));
        requireThat(local.length === remote.length, 'invalid_foreign_key', item.name);
        for (const [i, c] of local.entries()) {
          const a = get(c).definition,
            b = lookup(target.id)(remote[i]!).definition;
          requireThat(
            typeSignature(a) === typeSignature(b),
            'invalid_foreign_key',
            'Mismatched column types',
          );
          if ([onDelete, onUpdate].includes('setNull'))
            requireThat(a.nullable, 'invalid_foreign_key', 'SET NULL needs a nullable column');
          if ([onDelete, onUpdate].includes('setDefault'))
            requireThat(
              a.default !== undefined,
              'invalid_foreign_key',
              'SET DEFAULT needs a default',
            );
        }
        const candidate = children(objects, target.id).find(
          (k) =>
            (k.kind === 'primaryKey' || k.kind === 'unique') &&
            k.definition.columns.length === remote.length &&
            k.definition.columns.every((c, i) => typeof c !== 'string' && c.id === remote[i]!.id),
        );
        requireThat(candidate, 'invalid_foreign_key', 'Referenced columns must form a key');
        dependencies.add(candidate.id);
        return {
          ...item,
          definition: {
            columns: local,
            references: { table: { id: target.id }, columns: remote },
            onDelete,
            onUpdate,
          },
        };
      }
    }
  }
  const result = bind();
  return { ...result, dependencies: [...dependencies] };
}
