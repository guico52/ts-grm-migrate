import {
  type CatalogObject,
  children,
  type Member,
  resolveMember,
  resolveTable,
  type Table,
} from './catalog.js';
import { requireThat } from './input.js';
import type { ColumnDefinition, Expression, Reference } from './language.js';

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
    if (d.type === 'enum') requireThat(d.values.includes(v), 'invalid_default', v);
    if ('length' in d)
      requireThat([...v].length <= d.length, 'invalid_default', 'String exceeds length');
  }
}

type ColumnLookup = (ref: Reference) => Member<'column'>;
function bindExpression(expr: Expression, get: ColumnLookup, self?: string): Expression {
  if ('and' in expr) return { and: expr.and.map((e) => bindExpression(e, get, self)) };
  if ('or' in expr) return { or: expr.or.map((e) => bindExpression(e, get, self)) };
  if ('not' in expr) return { not: bindExpression(expr.not, get, self) };
  const operator = Object.keys(expr)[0]!;
  const pair = Object.values(expr)[0]!;
  const args = pair.map((value: (typeof pair)[number]) => {
    if (value && typeof value === 'object' && ('column' in value || 'self' in value)) {
      const ref = 'column' in value ? value.column : self;
      requireThat(ref, 'missing_self', 'self is only valid in field checks');
      const col = get(ref);
      return { value: { column: { id: col.id } }, type: family(col.definition.type) };
    }
    requireThat(
      value !== null,
      'invalid_expression',
      'NULL cannot be compared with an ordinary operator',
    );
    return {
      value,
      type: typeof value === 'object' || typeof value === 'number' ? 'numeric' : typeof value,
    };
  });
  requireThat(args[0]!.type === args[1]!.type, 'invalid_expression', 'Incompatible operands');
  return { [operator]: args.map((a) => a.value) } as Expression;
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
          requireThat(a.type === b.type, 'invalid_foreign_key', 'Mismatched column types');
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
