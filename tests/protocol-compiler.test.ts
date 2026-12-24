import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import Database from 'better-sqlite3';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { type CompileDialect, compileChangeSet, compileOperationLog } from '../src/compiler';
import { PostgresDdlGenerator, SchemaDiffer, SqliteDdlGenerator } from '../src/ddl-entry';
import { SqliteSqlExecutor } from '../src/executor/sqlite';
import { PostgresIntrospector } from '../src/introspector/postgres';
import { SqliteIntrospector } from '../src/introspector/sqlite';
import { emptyCatalog, type Operation, operationLog } from '../src/protocol';
import { fromSnapshot, toSnapshot } from '../src/snapshot';

const orders = readFileSync(
  new URL('../docs/examples/orders.changeset.json', import.meta.url),
  'utf8',
);
const change = (...operations: Operation[]) => ({
  protocolVersion: 1,
  kind: 'changeset',
  operations,
});
const initial = (dialect: CompileDialect) => compileChangeSet(emptyCatalog(), orders, dialect);
const rename = change(
  { op: 'table.rename', target: 'orders', name: 'purchases' },
  { op: 'table.rename', target: 'purchases', name: 'sales' },
  {
    op: 'table.alter',
    target: 'sales',
    operations: [
      { op: 'column.rename', target: 'amount', name: 'total' },
      { op: 'column.rename', target: 'total', name: 'subtotal' },
      { op: 'column.create', name: 'amount', definition: { type: 'text', nullable: true } },
      { op: 'index.rename', target: 'idx_orders_status_time', name: 'sales_times' },
    ],
  },
  { op: 'table.rename', target: 'users', name: 'customers' },
);
it.each(['sqlite', 'postgres'] as const)(
  'executes the documented example and reuses names on %s',
  async (dialect) => {
    const pg = dialect === 'postgres' ? new PGlite() : undefined;
    const db = pg ? undefined : new Database(':memory:');
    db?.pragma('foreign_keys=on');
    const exec = async (sql: string) => {
      if (pg) await pg.exec(sql);
      else db!.exec(sql);
    };
    const query = async (sql: string) => (pg ? (await pg.query(sql)).rows : db!.prepare(sql).all());
    try {
      const first = initial(dialect);
      expect(first.statements.join(' ')).toContain('"status", "created_at" desc');
      expect(
        compileOperationLog(
          emptyCatalog(),
          JSON.stringify(operationLog(emptyCatalog(), first)),
          dialect,
        ).statements,
      ).toEqual(first.statements);
      expect(compileChangeSet(first.catalog, orders, dialect).statements).toEqual([]);
      await exec(first.statements.join(';\n'));
      const introspector = pg
        ? new PostgresIntrospector({
            query: {
              async query(sql, params) {
                return {
                  rows: (await pg.query<Record<string, unknown>>(sql, [...(params ?? [])])).rows,
                };
              },
            },
          })
        : new SqliteIntrospector({ query: new SqliteSqlExecutor(db!) });
      const actual = await introspector.introspect();
      const snapshot = fromSnapshot(toSnapshot(actual));
      expect(
        snapshot.tables
          .find((t) => t.name === 'orders')
          ?.indexes.find((i) => i.name === 'idx_orders_status_time')?.orders,
      ).toEqual(['asc', 'desc']);
      expect(new SchemaDiffer(dialect).diff(actual, snapshot).changes).toEqual([]);
      const ascending = {
        tables: snapshot.tables.map((t) => ({
          ...t,
          indexes: t.indexes.map((index) => ({ ...index, orders: undefined })),
        })),
      };
      const diff = new SchemaDiffer(dialect).diff(ascending, snapshot);
      const generator = pg ? new PostgresDdlGenerator() : new SqliteDdlGenerator();
      const repair = generator.statements(diff, { from: ascending, to: snapshot });
      expect(repair).toHaveLength(2);
      expect(repair[1]).toContain('"created_at" desc');
      await exec(
        "insert into users(username) values ('a');insert into orders(order_no,user_id) values ('x',1)",
      );
      for (const args of ["'x',1,2", "'y',1,-1", "'z',9,0"])
        await expect(
          exec(`insert into orders(order_no,user_id,amount) values (${args})`),
        ).rejects.toThrow();
      const next = compileChangeSet(first.catalog, rename, dialect);
      expect(next.statements.join(' ')).not.toContain('purchases');
      expect(next.drops).toEqual([]);
      const history = operationLog(first.catalog, next);
      expect(compileOperationLog(first.catalog, history, dialect).statements).toEqual(
        next.statements,
      );
      expect(compileOperationLog(next.catalog, history, dialect).statements).toEqual([]);
      expect(() =>
        compileOperationLog(
          first.catalog,
          { ...history, operations: history.operations.slice(1) },
          dialect,
        ),
      ).toThrowError(expect.objectContaining({ code: 'invalid_history' }));
      await exec(next.statements.join(';\n'));
      expect(await query('select order_no,status,amount from sales')).toEqual([
        { order_no: 'x', status: 'pending', amount: null },
      ]);
      await expect(exec('update sales set subtotal=-1')).rejects.toThrow();
      await expect(exec('delete from customers')).rejects.toThrow();
      const edits = change({
        op: 'table.alter',
        target: 'sales',
        operations: [
          { op: 'column.drop', target: 'amount' },
          { op: 'index.alter', target: 'sales_times', changes: { columns: ['created_at'] } },
          ...(pg
            ? [
                {
                  op: 'column.alter',
                  target: 'status',
                  changes: { length: 50, default: "a'b", comment: 'memo' },
                } as const,
                { op: 'check.rename', target: 'ck_orders_amount', name: 'amount_ok' } as const,
              ]
            : []),
        ],
      });
      const modified = compileChangeSet(next.catalog, edits, dialect);
      expect(modified.drops).toMatchObject([{ column: 'amount' }]);
      await exec(modified.statements.join(';\n'));
      if (pg) {
        await exec("insert into sales(order_no,user_id) values('q',1)");
        expect(await query("select status from sales where order_no='q'")).toEqual([
          { status: "a'b" },
        ]);
      }
      const drop = compileChangeSet(
        modified.catalog,
        change({ op: 'table.drop', target: 'sales' }, { op: 'table.drop', target: 'customers' }),
        dialect,
      );
      expect(drop.statements).toHaveLength(2);
      expect(drop.drops).toHaveLength(2);
      await exec(drop.statements.join(';\n'));
      if (pg) {
        const parent = compileChangeSet(
          drop.catalog,
          change({
            op: 'table.create',
            name: 'parent',
            definition: { columns: { id: { type: 'int32', primary: true } } },
          }),
          dialect,
        );
        await exec(parent.statements.join(';\n'));
        const linked = compileChangeSet(
          parent.catalog,
          change(
            {
              op: 'table.create',
              name: 'child',
              definition: {
                columns: { id: { type: 'int32', primary: true } },
                relations: { owner: { kind: 'manyToOne', target: 'parent' } },
              },
            },
            {
              op: 'foreignKey.create',
              table: 'parent',
              name: 'fk_parent',
              definition: { columns: ['id'], references: { table: 'child', columns: ['id'] } },
            },
            { op: 'table.rename', target: 'child', name: 'detail' },
            { op: 'foreignKey.rename', table: 'parent', target: 'fk_parent', name: 'fk_detail' },
          ),
          dialect,
        );
        await exec(linked.statements.join(';\n'));
        await expect(exec('insert into parent values (1)')).rejects.toThrow('fk_detail');
      }
    } finally {
      db?.close();
      await pg?.close();
    }
  },
  30000,
);

it('rejects unsafe SQLite rebuilds and physical name collisions before returning a plan', () => {
  const base = initial('sqlite').catalog;
  for (const op of [
    { op: 'column.alter', table: 'orders', target: 'status', changes: { default: 'new' } },
    { op: 'column.create', table: 'orders', name: 'required', definition: { type: 'text' } },
    { op: 'check.drop', table: 'orders', target: 'ck_orders_amount' },
  ] as const)
    expect(() => compileChangeSet(base, change(op), 'sqlite')).toThrowError(
      expect.objectContaining({ code: 'unsupported_ddl' }),
    );
  expect(() =>
    compileChangeSet(
      base,
      change({ op: 'table.rename', target: 'users', name: 'ORDERS' }),
      'sqlite',
    ),
  ).toThrowError(expect.objectContaining({ code: 'physical_name_conflict' }));
  expect(() =>
    compileChangeSet(
      base,
      change({ op: 'table.rename', target: 'users', name: '表'.repeat(22) }),
      'postgres',
    ),
  ).toThrowError(expect.objectContaining({ code: 'unsupported_ddl' }));
});
it('quotes SQL data and types, including a compound check', () => {
  const db = new Database(':memory:');
  const value = "a'\\b";
  const input = change({
    op: 'table.create',
    name: 't"x',
    definition: {
      columns: {
        code: { type: 'enum', values: [value, 'hello'], default: value },
        count: { type: 'int32', primary: true },
      },
      checks: {
        valid: {
          expression: {
            and: [
              { gte: [{ add: [{ column: 'count' }, 1] }, 1] },
              { in: [{ fn: 'lower', args: [{ column: 'code' }] }, [value, 'hello']] },
            ],
          },
        },
      },
    },
  });
  try {
    db.exec(compileChangeSet(emptyCatalog(), input, 'sqlite').statements.join(';'));
    db.exec('insert into "t""x"(count) values(1)');
    expect(db.prepare('select code from "t""x"').get()).toEqual({ code: value });
    expect(() => db.exec('insert into "t""x"(count) values(-1)')).toThrow();
    expect(() => db.exec('insert into "t""x" default values')).toThrow();
  } finally {
    db.close();
  }
});
it('defers cyclic PostgreSQL foreign keys and folds transient tables', () => {
  const result = compileChangeSet(
    emptyCatalog(),
    change(
      ...['a', 'b', 'gone'].map(
        (name) =>
          ({
            op: 'table.create',
            name,
            definition: { columns: { id: { type: 'int32', primary: true } } },
          }) as const,
      ),
      { op: 'table.drop', target: 'gone' },
      ...['a', 'b'].map(
        (table, i): Operation => ({
          op: 'foreignKey.create',
          table,
          name: `fk${i}`,
          definition: {
            columns: ['id'],
            references: { table: i ? 'a' : 'b', columns: ['id'] },
            onUpdate: 'cascade',
          },
        }),
      ),
    ),
    'postgres',
  );
  expect(result.statements.map((s) => s.split(' ')[0])).toEqual([
    'create',
    'create',
    'alter',
    'alter',
  ]);
  expect(result.statements[2]).toContain('on update cascade');
  expect(result.drops).toEqual([]);
});
it('bundles for browser clients without database drivers', async () => {
  const result = await build({
    entryPoints: ['src/compiler.ts'],
    bundle: true,
    platform: 'browser',
    write: false,
    metafile: true,
  });
  expect(Object.keys(result.metafile.inputs).join(' ')).not.toMatch(
    /pglite|better-sqlite3|src\/executor/,
  );
});

it('preserves swaps through a temporary name, but removes the old data on explicit replacement', () => {
  const db = new Database(':memory:');
  const table = {
    op: 'table.create',
    name: 'pairs',
    definition: { columns: { a: { type: 'text' }, b: { type: 'text' } } },
  } as const;
  try {
    const created = compileChangeSet(emptyCatalog(), change(table), 'sqlite');
    db.exec(created.statements.join(';'));
    db.exec("insert into pairs (a,b) values ('left','right')");
    const swapped = compileChangeSet(
      created.catalog,
      change({
        op: 'table.alter',
        target: 'pairs',
        operations: [
          { op: 'column.rename', target: 'a', name: 'tmp' },
          { op: 'column.rename', target: 'b', name: 'a' },
          { op: 'column.rename', target: 'tmp', name: 'b' },
        ],
      }),
      'sqlite',
    );
    db.exec(swapped.statements.join(';'));
    expect(db.prepare('select a,b from pairs').get()).toEqual({ a: 'right', b: 'left' });
    const replaced = compileChangeSet(
      swapped.catalog,
      change({ op: 'table.drop', target: 'pairs' }, table),
      'sqlite',
    );
    expect(replaced.drops).toHaveLength(1);
    expect(replaced.catalog.objects[0]!.id).not.toBe(created.catalog.objects[0]!.id);
    db.exec(replaced.statements.join(';'));
    expect(db.prepare('select * from pairs').all()).toEqual([]);
  } finally {
    db.close();
  }
});
it('rejects malformed catalog data before rendering identifiers or expressions', () => {
  const { catalog } = initial('postgres');
  const corrupt = JSON.parse(JSON.stringify(catalog));
  corrupt.objects.find((o: { kind: string }) => o.kind === 'column').definition.type =
    'int); drop table orders;--';
  expect(() => compileChangeSet(corrupt, rename, 'postgres')).toThrowError(
    expect.objectContaining({ code: 'invalid_document' }),
  );
  expect(() => compileChangeSet(catalog, { ...rename, id: '__proto__' }, 'postgres')).toThrowError(
    expect.objectContaining({ code: 'invalid_document' }),
  );
});
