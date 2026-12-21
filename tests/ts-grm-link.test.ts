import { describe, expect, it } from 'vitest';
import { createSchema, newSqlClient, type SqlClient } from '../src/vendor/ts-grm';

/** 验证安装的 npm peer 经适配层可用；历史版本矩阵见 scripts/test-compatibility.ts。 */
describe('ts-grm 引用', () => {
  it('适配层可解析且导出可调用', () => {
    expect(typeof newSqlClient).toBe('function');
  });
});

describe('upstream metadata contract', () => {
  const column = { name: 'id', type: { kind: 'I32' }, nullable: false };
  const table = { name: 'item', columns: [column], constraints: [] };
  const read = (tableDefs: unknown) =>
    createSchema({ createSchema: async () => ({ tableDefs }) } as unknown as SqlClient);

  it.each([
    { defs: [{ ...table, columns: [{ ...column, type: { kind: 'OTHER' } }] }] },
    { defs: [{ ...table, constraints: [{ kind: 'PRIMARY_KEY', columns: [column, column] }] }] },
    ...['missing', 'item'].map((name) => ({
      defs: [
        {
          ...table,
          constraints: [
            {
              kind: 'FOREIGN_KEY',
              cascade: 'NONE',
              columns: [column],
              referencedColumns: [
                { name: name === 'item' ? 'absent' : 'id', declaringTable: { name } },
              ],
            },
          ],
        },
      ],
    })),
    { defs: undefined },
    { defs: {} },
    { defs: [null] },
    { defs: [table, table] },
    { defs: [{ ...table, columns: [column, column] }] },
    { defs: [{ ...table, constraints: [{ kind: 'UNIQUE', columns: [{ name: 'missing' }] }] }] },
    {
      defs: [
        {
          ...table,
          constraints: [
            {
              kind: 'FOREIGN_KEY',
              columns: [column],
              referencedColumns: [{ ...column, declaringTable: table }],
              cascade: 'OTHER',
            },
          ],
        },
      ],
    },
    { defs: [{ ...table, columns: [] }] },
    { defs: [{ ...table, columns: [{ name: 'id' }] }] },
    { defs: [{ ...table, constraints: [{ kind: 'UNKNOWN' }] }] },
    {
      defs: [
        {
          ...table,
          constraints: [{ kind: 'FOREIGN_KEY', columns: [column], referencedColumns: [] }],
        },
      ],
    },
  ])('rejects malformed metadata before diffing ($defs)', async ({ defs }) => {
    await expect(read(defs)).rejects.toThrow(
      /tableDefs.*@ts-grm\/core@0\.0\.\d+.*@ts-grm\/sql@0\.0\.\d+/,
    );
  });

  it('validates forward references after collecting all tables', async () => {
    const child = {
      ...table,
      name: 'child',
      constraints: [
        {
          kind: 'FOREIGN_KEY',
          cascade: 'NONE',
          columns: [column],
          referencedColumns: [{ ...column, declaringTable: table }],
        },
      ],
    };
    expect(await read([child, table])).toEqual([child, table]);
  });

  it('accepts a deliberately empty model registry', async () => {
    expect(await read([])).toEqual([]);
  });
});
