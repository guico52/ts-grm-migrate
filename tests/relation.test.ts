import { expect, it } from 'vitest';
import { reversible } from '../src/evolution';
import { fieldRenames, recordFields } from '../src/field-history';
import { relationRenames, renameSchema } from '../src/rename';
import type { Schema } from '../src/schema/model';

it('renames a join table and its FK with the parent key, then consumes the hints', async () => {
  const source = {
    tables: [
      { name: 'person', columns: [{ name: 'id', property: 'id' }], constraints: [], indexes: [] },
      {
        name: 'links',
        columns: [{ name: 'pid' }],
        constraints: [
          {
            kind: 'FOREIGN_KEY',
            columns: ['pid'],
            referencedTable: 'person',
            referencedColumns: ['id'],
          },
        ],
        indexes: [],
      },
    ],
  } as unknown as Schema;
  const target = {
    tables: [
      { name: 'users', columns: [{ name: 'uid', renameFrom: 'id' }] },
      { name: 'members', columns: [{ name: 'user_id' }] },
    ],
  } as unknown as Schema;
  const config = relationRenames({
    users: { from: 'person' },
    members: { from: 'links', columns: { user_id: 'pid' } },
  });
  const out = await renameSchema(source, target, 'sqlite', fieldRenames(source, target, config));
  expect(out.from.tables[1]?.constraints[0]).toMatchObject({
    columns: ['user_id'],
    referencedTable: 'users',
    referencedColumns: ['uid'],
  });
  const history = recordFields(source, target, out.applied, '001');
  expect(history.tables[0]?.tableRename?.from).toBe('person');
  expect(
    (await renameSchema(history, target, 'sqlite', fieldRenames(history, target, config))).sql,
  ).toEqual([]);
  expect(reversible({ changes: [], destructive: [] }, true, true).manual).toBe(false);
});
