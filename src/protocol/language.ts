import { z } from 'zod';

export const PROTOCOL_VERSION = 1 as const;
export const name = z
  .string()
  .regex(/^[^\0]+$/)
  .refine((s) => s.trim().length > 0 && s !== '__proto__');
export const id = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .refine((s) => s !== '__proto__');
const identity = z.strictObject({ id });
const ref = z.union([name, identity]);
const tableRef = z.union([ref, z.strictObject({ schema: name.optional(), table: name })]);
const target = z.union([
  tableRef,
  z.strictObject({ schema: name.optional(), table: name, column: name }),
]);
export type Reference = z.infer<typeof ref>;
export type TableReference = z.infer<typeof tableRef>;

const decimal = z.string().regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/);
const literal = z.union([
  z.string(),
  z.number().refine((n) => !Number.isInteger(n) || Number.isSafeInteger(n)),
  z.boolean(),
  z.null(),
  z.strictObject({ decimal }),
  z.strictObject({
    int64: z
      .string()
      .regex(/^-?(?:0|[1-9]\d*)$/)
      .refine((value) => {
        if (value.length > 20 || !/^-?\d+$/.test(value)) return false;
        const n = BigInt(value);
        return n >= -(2n ** 63n) && n < 2n ** 63n;
      }),
  }),
]);
const defaultValue = z.union([literal, z.strictObject({ fn: z.literal('currentTimestamp') })]);

export type Literal = z.infer<typeof literal>;
type Binary<K extends string, T> = { [P in K]: Record<P, [T, T]> }[K];
export type Operand =
  | Literal
  | { column: Reference }
  | { self: true }
  | { add: [Operand, Operand] }
  | { sub: [Operand, Operand] }
  | { mul: [Operand, Operand] }
  | { div: [Operand, Operand] }
  | { fn: 'abs' | 'lower' | 'upper' | 'length' | 'coalesce'; args: Operand[] };
export type Expression =
  | Binary<'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte' | 'like', Operand>
  | { in: [Operand, Literal[]] }
  | { notIn: [Operand, Literal[]] }
  | { between: [Operand, Operand, Operand] }
  | { isNull: Operand }
  | { isNotNull: Operand }
  | { and: Expression[] }
  | { or: Expression[] }
  | { not: Expression };
const operand: z.ZodType<Operand> = z.lazy(() =>
  z.union([
    literal,
    z.strictObject({ column: ref }),
    z.strictObject({ self: z.literal(true) }),
    z.strictObject({ add: pair }),
    z.strictObject({ sub: pair }),
    z.strictObject({ mul: pair }),
    z.strictObject({ div: pair }),
    z.strictObject({
      fn: z.enum(['abs', 'lower', 'upper', 'length', 'coalesce']),
      args: z.array(operand).min(1),
    }),
  ]),
);
const pair = z.tuple([operand, operand]);
const membership = z.tuple([operand, z.array(literal).min(1)]);
const expression: z.ZodType<Expression> = z.lazy(() =>
  z.union([
    z.strictObject({ like: pair }),
    z.strictObject({ in: membership }),
    z.strictObject({ notIn: membership }),
    z.strictObject({ between: z.tuple([operand, operand, operand]) }),
    z.strictObject({ isNull: operand }),
    z.strictObject({ isNotNull: operand }),
    z.strictObject({ eq: pair }),
    z.strictObject({ ne: pair }),
    z.strictObject({ gt: pair }),
    z.strictObject({ gte: pair }),
    z.strictObject({ lt: pair }),
    z.strictObject({ lte: pair }),
    z.strictObject({ and: z.array(expression).min(2) }),
    z.strictObject({ or: z.array(expression).min(2) }),
    z.strictObject({ not: expression }),
  ]),
);

const positive = z.int().positive();
const common = {
  nullable: z.boolean().optional(),
  comment: z.string().optional(),
  default: defaultValue.optional(),
};
const auto = z.union([
  z.literal(true),
  z.strictObject({
    strategy: z.enum(['always', 'byDefault']),
    start: positive.optional(),
    increment: positive.optional(),
  }),
]);
const types = [
  z.strictObject({
    ...common,
    type: z.enum(['int16', 'int32', 'int64']),
    identity: auto.optional(),
  }),
  z.strictObject({
    ...common,
    type: z.enum(['boolean', 'text', 'date', 'time', 'float32', 'float64', 'uuid', 'json']),
  }),
  z.strictObject({ ...common, type: z.enum(['string', 'fixedString']), length: positive }),
  z.strictObject({
    ...common,
    type: z.literal('decimal'),
    precision: positive,
    scale: z.int().nonnegative(),
  }),
  z.strictObject({ ...common, type: z.literal('timestamp'), timezone: z.boolean().optional() }),
  z.strictObject({ ...common, type: z.literal('enum'), values: z.array(z.string()).min(1) }),
] as const;
const column = z.union(types);
const shortcut = {
  primary: z.boolean().optional(),
  unique: z.boolean().optional(),
  index: z.boolean().optional(),
  check: expression.optional(),
};
const field = z.union([
  types[0].extend(shortcut),
  types[1].extend(shortcut),
  types[2].extend(shortcut),
  types[3].extend(shortcut),
  types[4].extend(shortcut),
  types[5].extend(shortcut),
]);
const columns = z.array(ref).min(1);
const key = z.strictObject({ columns });
const action = z.enum(['noAction', 'restrict', 'cascade', 'setNull', 'setDefault']);
const foreignKey = key.extend({
  references: z.strictObject({ table: tableRef, columns }),
  onDelete: action.optional(),
  onUpdate: action.optional(),
});
const index = z.strictObject({
  columns: z
    .array(z.union([ref, z.strictObject({ column: ref, order: z.enum(['asc', 'desc']) })]))
    .min(1),
  unique: z.boolean().optional(),
});
const check = z.strictObject({ expression });
const relation = z.strictObject({
  kind: z.literal('manyToOne'),
  target: tableRef,
  nullable: z.boolean().optional(),
  join: z.strictObject({ column: name, referencedColumn: name }).optional(),
  index: z.boolean().optional(),
  onDelete: action.optional(),
  onUpdate: action.optional(),
});
const table = z.strictObject({
  comment: z.string().optional(),
  columns: z.record(name, field),
  columnOrder: z.array(name).min(1).optional(),
  primaryKey: key.extend({ name: name.optional() }).optional(),
  foreignKeys: z.record(name, foreignKey).optional(),
  uniques: z.record(name, key).optional(),
  checks: z.record(name, check).optional(),
  indexes: z.record(name, index).optional(),
  relations: z.record(name, relation).optional(),
});
export const definitions = { column, primaryKey: key, unique: key, foreignKey, index, check };
export type ChildKind = keyof typeof definitions;
export type ObjectKind = 'table' | ChildKind;
export type ColumnDefinition = z.infer<typeof column>;
export type TableDefinition = z.infer<typeof table>;
export type Definition<K extends ChildKind> = z.infer<(typeof definitions)[K]>;

function child<K extends ChildKind, T extends z.ZodObject>(kind: K, schema: T) {
  const scoped = z.strictObject({ table: tableRef.optional(), target });
  return z.union([
    z.strictObject({
      op: z.literal(`${kind}.create` as const),
      table: tableRef.optional(),
      name,
      definition: schema,
    }),
    scoped.extend({ op: z.literal(`${kind}.rename` as const), name }),
    scoped.extend({ op: z.literal(`${kind}.alter` as const), changes: schema.partial() }),
    scoped.extend({ op: z.literal(`${kind}.drop` as const) }),
  ]);
}
const scoped = z.strictObject({ table: tableRef.optional(), target });
const childOperation = z.union([
  child('index', index),
  child('primaryKey', key),
  child('unique', key),
  child('foreignKey', foreignKey),
  child('check', check),
  z.strictObject({
    op: z.literal('column.create'),
    table: tableRef.optional(),
    name,
    definition: column,
  }),
  scoped.extend({ op: z.literal('column.rename'), name }),
  scoped.extend({ op: z.literal('column.drop') }),
  scoped.extend({
    op: z.literal('column.alter'),
    changes: z
      .strictObject({
        ...common,
        type: z.string().optional(),
        length: positive.optional(),
        precision: positive.optional(),
        scale: z.int().nonnegative().optional(),
        identity: auto.optional(),
        timezone: z.boolean().optional(),
        values: z.array(z.string()).optional(),
      })
      .optional(),
    unset: z.array(z.enum(['default', 'comment', 'identity'])).optional(),
  }),
]);
const operation = z.union([
  z.strictObject({
    op: z.literal('table.create'),
    schema: name.optional(),
    name,
    definition: table,
  }),
  z.strictObject({ op: z.literal('table.rename'), target: tableRef, name }),
  z.strictObject({ op: z.literal('table.drop'), target: tableRef }),
  z.strictObject({
    op: z.literal('table.alter'),
    target: tableRef,
    changes: z.strictObject({ comment: z.string().nullable() }).optional(),
    operations: z.array(childOperation).optional(),
  }),
  childOperation,
]);
export const changeset = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  kind: z.literal('changeset'),
  id: id.optional(),
  baseRevision: z.int().nonnegative().optional(),
  title: z.string().optional(),
  operations: z.array(operation).min(1),
});
export type ChangeSet = z.infer<typeof changeset>;
export type Operation = z.infer<typeof operation>;
export type ChildOperation = z.infer<typeof childOperation>;

const filter = z.strictObject({
  name: name.optional(),
  type: name.optional(),
  nullable: z.boolean().optional(),
  references: tableRef.optional(),
});
const queryHeader = {
  protocolVersion: z.literal(PROTOCOL_VERSION),
  kind: z.literal('query'),
  source: z.literal('working'),
  select: z.record(name, z.literal(true)).optional(),
};
export const query = z.union([
  z.strictObject({ ...queryHeader, op: z.literal('table.get'), target: tableRef }),
  z.strictObject({
    ...queryHeader,
    op: z.literal('table.find'),
    where: z.strictObject({ name, schema: name.optional() }),
  }),
  z.strictObject({
    ...queryHeader,
    op: z.enum([
      'column.list',
      'index.list',
      'foreignKey.list',
      'unique.list',
      'primaryKey.list',
      'check.list',
      'table.list',
    ]),
    target: tableRef.optional(),
    where: filter.optional(),
  }),
  z.strictObject({
    ...queryHeader,
    op: z.enum([
      'column.get',
      'index.get',
      'foreignKey.get',
      'unique.get',
      'primaryKey.get',
      'check.get',
    ]),
    target,
    table: tableRef.optional(),
  }),
  z.strictObject({
    ...queryHeader,
    op: z.literal('object.dependencies'),
    target,
    direction: z.enum(['incoming', 'outgoing']).optional(),
    recursive: z.boolean().optional(),
  }),
  z.strictObject({
    ...queryHeader,
    op: z.literal('object.list'),
    where: filter.optional(),
    objectKind: z
      .enum(['table', 'column', 'primaryKey', 'unique', 'foreignKey', 'check', 'index'])
      .optional(),
    table: tableRef.optional(),
  }),
]);
export type CatalogQuery = z.infer<typeof query>;
export function querySchema() {
  return z.toJSONSchema(query, { reused: 'ref', io: 'input' });
}

export function changeSetSchema() {
  return z.toJSONSchema(changeset, { reused: 'ref', io: 'input' });
}
