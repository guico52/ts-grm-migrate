// @see https://orm.drizzle.team/docs/goodies#get-table-information
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getTableConfig, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import {
  checkAdapter,
  emptySchema,
  fromSnapshot,
  SchemaDiffer,
  SqliteDdlGenerator,
  toSnapshot,
} from 'ts-grm-migrate/ddl';

const adapter = {
  version: 1,
  adapt(models) {
    return {
      tables: models.map((model) => {
        const t = getTableConfig(model);
        const pk = t.columns.filter((c) => c.primary);
        if (
          pk.length !== 1 ||
          pk[0].getSQLType() !== 'integer' ||
          [t.indexes, t.foreignKeys, t.checks, t.primaryKeys, t.uniqueConstraints].some(
            (a) => a.length,
          ) ||
          t.columns.some(
            (c) =>
              c.isUnique ||
              c.generated ||
              c.default !== undefined ||
              c.defaultFn ||
              c.onUpdateFn ||
              !['integer', 'text'].includes(c.getSQLType()),
          )
        )
          throw new Error('Unsupported SQLite mapping');
        return {
          name: t.name,
          indexes: [],
          constraints: [{ kind: 'PRIMARY_KEY', columns: [pk[0].name] }],
          columns: t.columns.map((c, i) => ({
            name: c.name,
            type: c.getSQLType(),
            nullable: !c.notNull,
            autoIncrement: !!c.autoIncrement,
            autoIncrementManaged: true,
            ordinal: i + 1,
          })),
        };
      }),
    };
  },
};
const users = sqliteTable('users', {
  id: integer().primaryKey(),
  label: text('display_name').notNull(),
  note: text(),
});
const ddl = new SqliteDdlGenerator();
const { schema } = checkAdapter(adapter, [users], ddl);
const target = fromSnapshot(toSnapshot(schema));
const differ = new SchemaDiffer(ddl.dialect);
const from = emptySchema();
const db = new DatabaseSync(':memory:');
try {
  for (const sql of ddl.statements(differ.diff(from, target), { from, to: target })) db.exec(sql);
  assert.deepEqual(
    db
      .prepare('PRAGMA table_info(users)')
      .all()
      .map((c) => [c.name, c.type.toLowerCase(), !!c.pk, !(c.notnull || c.pk)]),
    [
      ['id', 'integer', true, false],
      ['display_name', 'text', false, false],
      ['note', 'text', false, true],
    ],
  );
  assert.throws(() =>
    adapter.adapt([sqliteTable('bad', { id: integer().primaryKey(), x: text().unique() })]),
  );
} finally {
  db.close();
}
