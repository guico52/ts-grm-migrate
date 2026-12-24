import { readFileSync } from 'node:fs';
import { expect } from 'vitest';
import { compileChangeSet, type DdlPlan, inspectDdlPlan } from '../src/compiler';
import { emptyCatalog } from '../src/protocol';
import type { SqlQueryable } from '../src/sql';

/** Reuse each server suite's isolated database or schema, never the default SQL Server schema. */
export async function verifyCompiler(
  db: SqlQueryable,
  dialect: 'mysql' | 'mssql' | 'oracle' | 'postgres',
  schema: string,
) {
  const input = JSON.parse(
    readFileSync(new URL('../docs/examples/orders.changeset.json', import.meta.url), 'utf8'),
  );
  for (const operation of input.operations) operation.schema = schema;
  async function execute(plan: DdlPlan) {
    for (const step of plan.steps) for (const sql of step.statements) await db.query(sql);
  }
  const q = (n: string) =>
    dialect === 'mssql' ? `[${n}]` : dialect === 'mysql' ? `\`${n}\`` : `"${n}"`;
  const table = (n: string) => `${q(schema)}.${q(n)}`;
  const first = compileChangeSet(emptyCatalog(), input, dialect);
  await execute(first);
  await db.query(`insert into ${table('users')} (${q('username')}) values ('alice')`);
  await db.query(
    `insert into ${table('orders')} (${q('order_no')},${q('user_id')}) values ('A',1)`,
  );
  await expect(db.query(`update ${table('orders')} set ${q('amount')}=-1`)).rejects.toThrow();
  await expect(db.query(`delete from ${table('users')}`)).rejects.toThrow();
  const next = compileChangeSet(
    first.catalog,
    {
      protocolVersion: 1,
      kind: 'changeset',
      id: 'rename',
      operations: [
        { op: 'table.rename', target: { schema, table: 'orders' }, name: 'sales' },
        {
          op: 'table.alter',
          target: { schema, table: 'sales' },
          operations: [
            { op: 'column.rename', target: 'status', name: 'state' },
            { op: 'column.alter', target: 'state', changes: { length: 12, default: 'paid' } },
            { op: 'index.rename', target: 'idx_orders_status_time', name: 'idx_state_time' },
          ],
        },
      ],
    },
    dialect,
  );
  const result = await inspectDdlPlan(next, db);
  expect(result.risks.find((r) => r.code === 'narrowing')).toMatchObject({
    level: 'clear',
    count: 0,
  });
  await execute(next);
  await db.query(`insert into ${table('sales')} (${q('order_no')},${q('user_id')}) values ('B',1)`);
  const { rows } = await db.query(
    `select ${q('state')} from ${table('sales')} order by ${q('order_no')}`,
  );
  expect(rows.map((row) => row.state)).toEqual(['pending', 'paid']);
  const drop = compileChangeSet(
    next.catalog,
    {
      protocolVersion: 1,
      kind: 'changeset',
      id: 'drop',
      operations: [
        { op: 'table.drop', target: { schema, table: 'sales' } },
        { op: 'table.drop', target: { schema, table: 'users' } },
      ],
    },
    dialect,
  );
  await execute(drop);
}
