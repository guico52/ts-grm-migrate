import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  applyChangeSet,
  type Catalog,
  type ChangeSet,
  changeSetSchema,
  emptyCatalog,
  type Operation,
  ProtocolError,
  parseChangeSet,
  parseQuery,
  queryCatalog,
  querySchema,
} from '../src/protocol';

const source = readFileSync(
  new URL('../docs/examples/orders.changeset.json', import.meta.url),
  'utf8',
);
const initial = () => applyChangeSet(emptyCatalog(), source);
const query = { protocolVersion: 1, kind: 'query', source: 'working' } as const;
const change = (...operations: Operation[]): ChangeSet => ({
  protocolVersion: 1,
  kind: 'changeset',
  operations,
});
const members = (c: Catalog, table = 'orders') =>
  queryCatalog(c, { ...query, op: 'table.get', target: table }).items;
function fails(fn: () => unknown, code: string) {
  expect(fn).toThrowError(ProtocolError);
  expect(fn).toThrowError(expect.objectContaining({ code }));
}

describe('operation protocol v1', () => {
  it('expands the published order example and binds names and self to IDs', () => {
    const { catalog, operations } = initial();
    expect(operations).toHaveLength(17);
    expect(new Set(operations.map((o) => o.id)).size).toBe(17);
    const orders = members(catalog);
    const find = (n: string) => orders.find((o) => o.name === n)!;
    const parent = members(catalog, 'users').find((o) => o.name === 'id')!;
    expect(find('user_id')).toMatchObject({ definition: { type: 'int64', nullable: false } });
    expect(find('user_id')).not.toHaveProperty('definition.identity');
    expect(find('fk_orders_user')).toMatchObject({
      definition: {
        columns: [{ id: find('user_id').id }],
        references: { columns: [{ id: parent.id }] },
      },
    });
    expect(find('ck_orders_amount')).toMatchObject({
      definition: { expression: { gte: [{ column: { id: find('amount').id } }, 0] } },
    });
    expect(find('idx_orders_status_time')).toMatchObject({
      definition: { columns: [{ order: 'asc' }, { order: 'desc' }] },
    });
    expect(
      queryCatalog(catalog, { ...query, op: 'object.list', table: 'orders', objectKind: 'index' })
        .items,
    ).toHaveLength(2);
  });
  it('keeps all references during consecutive renames and name reuse', () => {
    const { catalog } = initial();
    const old = members(catalog);
    const user = old.find((o) => o.name === 'user_id')!;
    const result = applyChangeSet(
      catalog,
      change(
        { op: 'table.rename', target: 'orders', name: 'purchases' },
        {
          op: 'table.rename',
          target: { schema: 'public', table: 'purchases' },
          name: 'sales_orders',
        },
        {
          op: 'table.alter',
          target: 'sales_orders',
          operations: [
            { op: 'column.rename', target: 'user_id', name: 'buyer_id' },
            { op: 'column.rename', target: 'buyer_id', name: 'member_id' },
            { op: 'column.create', name: 'user_id', definition: { type: 'int32' } },
            { op: 'column.rename', target: 'amount', name: 'total_amount' },
            { op: 'index.rename', target: 'idx_orders_user', name: 'idx_member' },
          ],
        },
        { op: 'table.rename', target: 'users', name: 'members' },
        { op: 'column.rename', target: { table: 'members', column: 'id' }, name: 'key' },
      ),
    );
    const after = members(result.catalog, 'sales_orders');
    expect(after.find((o) => o.name === 'member_id')!.id).toBe(user.id);
    expect(after.find((o) => o.name === 'user_id')!.id).not.toBe(user.id);
    expect(after.find((o) => o.kind === 'foreignKey')).toEqual(
      old.find((o) => o.kind === 'foreignKey'),
    );
    expect(after.find((o) => o.kind === 'check')).toEqual(old.find((o) => o.kind === 'check'));
    expect(result.operations.slice(2, 4).map((o) => o.target.id)).toEqual([user.id, user.id]);
    const refs = queryCatalog(result.catalog, {
      ...query,
      op: 'object.dependencies',
      target: { table: 'sales_orders', column: 'member_id' },
    });
    expect(refs.items.map((o) => o.name).sort()).toEqual(['fk_orders_user', 'idx_member']);
    expect(members(catalog)).toEqual(old);
  });
  it('changes constraints, checks, columns and indexes and guards destructive operations', () => {
    const { catalog } = initial();
    const before = JSON.stringify(catalog);
    fails(
      () => applyChangeSet(catalog, change({ op: 'table.drop', target: 'users' })),
      'dependency_exists',
    );
    fails(
      () =>
        applyChangeSet(
          catalog,
          change({
            op: 'table.alter',
            target: 'orders',
            operations: [
              { op: 'column.rename', target: 'amount', name: 'total' },
              { op: 'column.drop', target: 'user_id' },
            ],
          }),
        ),
      'dependency_exists',
    );
    expect(JSON.stringify(catalog)).toBe(before);
    const { catalog: next } = applyChangeSet(
      catalog,
      change({
        op: 'table.alter',
        target: 'orders',
        changes: { comment: 'Sales' },
        operations: [
          { op: 'column.alter', target: 'status', changes: { length: 64 }, unset: ['default'] },
          {
            op: 'column.create',
            name: 'discount',
            definition: { type: 'decimal', precision: 18, scale: 2 },
          },
          {
            op: 'check.create',
            name: 'valid_discount',
            definition: {
              expression: {
                and: [
                  { gte: [{ column: 'discount' }, 0] },
                  { lte: [{ column: 'discount' }, { column: 'amount' }] },
                ],
              },
            },
          },
          { op: 'index.alter', target: 'idx_orders_status_time', changes: { columns: ['status'] } },
          { op: 'foreignKey.drop', target: 'fk_orders_user' },
          { op: 'index.drop', target: 'idx_orders_user' },
          { op: 'column.drop', target: 'user_id' },
        ],
      }),
    );
    expect(members(next).find((o) => o.name === 'status')).not.toHaveProperty('definition.default');
    expect(members(next).find((o) => o.name === 'user_id')).toBeUndefined();
    expect(members(next).find((o) => o.name === 'valid_discount')!.dependencies).toHaveLength(3);
    const replacement = applyChangeSet(
      next,
      change(
        { op: 'table.drop', target: 'orders' },
        { op: 'table.create', name: 'orders', definition: { columns: { n: { type: 'int32' } } } },
      ),
    );
    expect(members(replacement.catalog)[0]!.id).not.toBe(members(next)[0]!.id);
  });
  it('replays serialized changes, retries once and rejects stale or conflicting IDs', () => {
    const { catalog, changeset, operations } = initial();
    expect(applyChangeSet(emptyCatalog(), JSON.stringify(changeset))).toEqual({
      catalog,
      changeset,
      operations,
    });
    expect(applyChangeSet(catalog, source).operations).toEqual([]);
    const auto = applyChangeSet(
      catalog,
      change({ op: 'table.rename', target: 'orders', name: 'new' }),
    );
    expect(applyChangeSet(auto.catalog, auto.changeset).operations).toEqual([]);
    expect(applyChangeSet(catalog, auto.changeset)).toEqual(auto);
    fails(() => applyChangeSet(catalog, { ...changeset, title: 'changed' }), 'id_conflict');
    fails(() => applyChangeSet(catalog, { ...changeset, id: 'stale' }), 'stale_revision');
  });
  it('refuses to bind a name or ID outside its scope', () => {
    const { catalog } = initial();
    const id = members(catalog, 'users').find((o) => o.name === 'id')!.id;
    fails(
      () =>
        applyChangeSet(
          catalog,
          change({
            op: 'table.alter',
            target: 'orders',
            operations: [{ op: 'column.drop', target: { id } }],
          }),
        ),
      'unknown_object',
    );
    fails(
      () =>
        applyChangeSet(catalog, change({ op: 'table.rename', target: 'orders', name: 'users' })),
      'duplicate_name',
    );
    fails(
      () =>
        applyChangeSet(
          catalog,
          change({
            op: 'column.alter',
            target: { id },
            changes: { nullable: true },
            unset: ['identity'],
          }),
        ),
      'invalid_primary_key',
    );
  });
  it.each([
    [{ type: 'int16', default: 32768 }, 'invalid_default'],
    [{ type: 'int64', identity: true, nullable: true }, 'invalid_identity'],
    [{ type: 'decimal', precision: 2, scale: 3 }, 'invalid_type'],
    [{ type: 'string', length: 1, default: 'abc' }, 'invalid_default'],
    [{ type: 'enum', values: ['a', 'a'] }, 'invalid_type'],
    [{ type: 'int64', check: { eq: [{ self: true }, 'string'] } }, 'invalid_expression'],
    [{ type: 'int32', force: true }, 'invalid_document'],
    [{ type: 'int64', default: 9007199254740992 }, 'invalid_document'],
  ] as const)('rejects invalid column %j', (field, code) => {
    fails(
      () =>
        applyChangeSet(emptyCatalog(), {
          protocolVersion: 1,
          kind: 'changeset',
          operations: [{ op: 'table.create', name: 't', definition: { columns: { n: field } } }],
        }),
      code,
    );
  });
  it('rejects duplicate JSON keys, unsupported versions, unknown options and non-working sources', () => {
    fails(() => parseChangeSet('{"name":"a","\\u006eame":"b"}'), 'duplicate_key');
    fails(() => parseChangeSet({ ...JSON.parse(source), protocolVersion: 2 }), 'invalid_document');
    fails(() => parseChangeSet({ ...JSON.parse(source), force: true }), 'invalid_document');
    fails(
      () => parseQuery({ ...query, op: 'object.list', source: 'database' }),
      'invalid_document',
    );
    expect(JSON.stringify(changeSetSchema())).toContain('table.create');
    expect(JSON.stringify(querySchema())).toContain('object.dependencies');
  });
  it('bundles the standalone protocol in a browser without an ORM or driver', async () => {
    const result = await build({
      entryPoints: ['src/protocol.ts'],
      platform: 'browser',
      bundle: true,
      write: false,
      metafile: true,
    });
    expect(Object.keys(result.metafile.inputs).join(' ')).not.toMatch(
      /@ts-grm|better-sqlite3|src[\\/]runtime/,
    );
  });
});
