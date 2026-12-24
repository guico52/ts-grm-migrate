import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  applyChangeSet,
  type Catalog,
  emptyCatalog,
  type Operation,
  operationLog,
  ProtocolError,
  parseCatalog,
  queryCatalog,
  replayOperations,
} from '../src/protocol';

const orders = readFileSync(
  new URL('../docs/examples/orders.changeset.json', import.meta.url),
  'utf8',
);
const version = { protocolVersion: 1, kind: 'query', source: 'working' } as const;
function next(catalog: Catalog, ...operations: Operation[]) {
  return applyChangeSet(catalog, { protocolVersion: 1, kind: 'changeset', operations });
}
it('replays normalized operations after serialization and tracks the exact base across name reuse', () => {
  const root = emptyCatalog();
  const created = applyChangeSet(root, orders);
  const changed = next(
    created.catalog,
    { op: 'table.rename', target: 'orders', name: 'sales' },
    { op: 'column.rename', table: 'sales', target: 'user_id', name: 'owner' },
    { op: 'column.rename', table: 'sales', target: 'owner', name: 'customer' },
    { op: 'column.create', table: 'sales', name: 'user_id', definition: { type: 'int64' } },
    { op: 'table.alter', target: 'sales', changes: { comment: 'orders' } },
    { op: 'column.alter', table: 'sales', target: 'amount', changes: { precision: 22 } },
  );
  const log = operationLog(created.catalog, changed);
  const first = replayOperations(root, JSON.stringify(operationLog(root, created)));
  const second = replayOperations(first, JSON.stringify(log));
  expect(second).toEqual(changed.catalog);
  expect(replayOperations(second, log)).toBe(second);
  expect(() =>
    replayOperations(
      next(root, {
        op: 'table.create',
        name: 't',
        definition: { columns: { n: { type: 'text' } } },
      }).catalog,
      log,
    ),
  ).toThrowError(expect.objectContaining({ code: 'stale_revision' }));
  expect(() =>
    replayOperations(first, { ...log, operations: log.operations.slice(1) }),
  ).toThrowError(expect.objectContaining({ code: 'invalid_history' }));
  const removed = next(second, { op: 'table.drop', target: 'sales' });
  expect(replayOperations(second, operationLog(second, removed))).toEqual(removed.catalog);
});
it('binds expressions to identities and queries subsets with dependency traversal', () => {
  const base = applyChangeSet(emptyCatalog(), orders).catalog;
  const { catalog } = next(base, {
    op: 'table.alter',
    target: 'orders',
    operations: [
      {
        op: 'check.create',
        name: 'valid',
        definition: {
          expression: {
            and: [
              { between: [{ mul: [{ column: 'amount' }, 2] }, 0, 500] },
              { in: [{ fn: 'lower', args: [{ column: 'status' }] }, ['pending', 'paid']] },
              { not: { isNull: { column: 'amount' } } },
            ],
          },
        },
      },
      { op: 'column.rename', target: 'amount', name: 'sum' },
    ],
  });
  const check = queryCatalog(catalog, {
    ...version,
    op: 'check.get',
    table: 'orders',
    target: 'valid',
  }).items[0]!;
  expect(
    queryCatalog(catalog, {
      ...version,
      op: 'object.dependencies',
      target: { id: check.id },
      direction: 'outgoing',
    })
      .items.map((i) => i.name)
      .sort(),
  ).toEqual(['orders', 'status', 'sum']);
  expect(
    queryCatalog(catalog, {
      ...version,
      op: 'column.list',
      target: 'orders',
      where: { type: 'decimal', nullable: false },
      select: { name: true, scale: true },
    }).items,
  ).toEqual([{ name: 'sum', scale: 2 }]);
  expect(
    queryCatalog(catalog, { ...version, op: 'foreignKey.list', where: { references: 'users' } })
      .items,
  ).toHaveLength(1);
  expect(parseCatalog(JSON.stringify(catalog))).toEqual(catalog);
  expect(() =>
    next(catalog, {
      op: 'column.alter',
      table: 'orders',
      target: 'status',
      changes: { type: 'int64' },
      unset: ['default'],
    }),
  ).toThrowError(expect.objectContaining({ code: 'invalid_expression' }));
});
it('reports the exact failed child and the full set of direct blockers without partial writes', () => {
  const original = applyChangeSet(emptyCatalog(), orders).catalog;
  const before = JSON.stringify(original);
  let error: unknown;
  try {
    next(original, {
      op: 'table.alter',
      target: 'orders',
      operations: [
        { op: 'column.rename', target: 'user_id', name: 'customer' },
        { op: 'column.drop', target: 'customer' },
      ],
    });
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ProtocolError);
  expect(error).toMatchObject({ code: 'dependency_exists', path: 'operations.0.operations.1' });
  expect((error as ProtocolError).dependencies.map((d) => d.kind).sort()).toEqual([
    'foreignKey',
    'index',
  ]);
  expect(JSON.stringify(original)).toBe(before);
});
it('enforces composite key types and declared column order', () => {
  const def = {
    columns: { b: { type: 'decimal', precision: 6, scale: 1 }, a: { type: 'int32' } },
    columnOrder: ['b', 'a'],
    primaryKey: { columns: ['b', 'a'] },
  } as const;
  const create = (scale: number) =>
    applyChangeSet(emptyCatalog(), {
      protocolVersion: 1,
      kind: 'changeset',
      operations: [
        { op: 'table.create', name: 'p', definition: def },
        {
          op: 'table.create',
          name: 'c',
          definition: {
            columns: { x: { type: 'decimal', precision: 6, scale }, y: { type: 'int32' } },
            foreignKeys: {
              fk: { columns: ['x', 'y'], references: { table: 'p', columns: ['b', 'a'] } },
            },
          },
        },
      ],
    });
  expect(() => create(2)).toThrowError(expect.objectContaining({ code: 'invalid_foreign_key' }));
  const { catalog } = create(1);
  expect(
    queryCatalog(catalog, { ...version, op: 'column.list', target: 'p' }).items.map((i) => i.name),
  ).toEqual(['b', 'a']);
});
it('cancels create/drop, protects immutable history and rejects malformed saved catalogs', () => {
  const { catalog } = next(
    emptyCatalog(),
    { op: 'table.create', name: 't', definition: { columns: { x: { type: 'int32' } } } },
    { op: 'table.drop', target: 't' },
  );
  expect(catalog.objects).toEqual([]);
  const broken = JSON.parse(JSON.stringify(applyChangeSet(emptyCatalog(), orders).catalog));
  broken.objects.find((item: { kind: string }) => item.kind === 'foreignKey').dependencies = [];
  expect(() => parseCatalog(broken)).toThrowError(ProtocolError);
});
