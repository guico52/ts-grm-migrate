// @see https://orm.drizzle.team/docs/goodies#get-table-information
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getTableConfig, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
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
        const inline = t.columns.filter((c) => c.primary);
        const pk = t.primaryKeys[0]?.columns ?? inline;
        if (
          !pk.length ||
          t.primaryKeys.length > 1 ||
          (inline.length && t.primaryKeys.length) ||
          inline.length > 1 ||
          pk.some((c) => c.getSQLType() !== 'integer' || !c.notNull) ||
          [t.indexes, t.checks, t.uniqueConstraints].some((a) => a.length) ||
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
          constraints: [
            { kind: 'PRIMARY_KEY', columns: pk.map((c) => c.name) },
            ...t.foreignKeys.map((f) => {
              const ref = f.reference();
              if (
                ![undefined, 'no action', 'cascade'].includes(f.onDelete) ||
                ![undefined, 'no action'].includes(f.onUpdate)
              )
                throw Error('Unsupported action');
              const cascade = f.onDelete === 'cascade';
              return {
                kind: 'FOREIGN_KEY',
                name: f.getName(),
                columns: ref.columns.map((c) => c.name),
                referencedTable: getTableConfig(ref.foreignTable).name,
                referencedColumns: ref.foreignColumns.map((c) => c.name),
                onDelete: cascade ? 'CASCADE' : 'NO_ACTION',
                deferrable: false,
                cascade: cascade ? 'DELETE' : 'NONE',
              };
            }),
          ],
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
const links = sqliteTable(
  'links',
  {
    owner: integer()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    member: integer()
      .notNull()
      .references(() => users.id),
  },
  (t) => [primaryKey({ columns: [t.owner, t.member] })],
);
const { schema } = checkAdapter(adapter, [users, links], ddl);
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
  db.exec(
    "pragma foreign_keys=on; insert into users(id,display_name) values(1,'a'),(2,'b');insert into links values(1,2)",
  );
  assert.throws(() => db.exec('insert into links values(1,2)'));
  assert.throws(() => db.exec('insert into links values(1,3)'));
  db.exec('delete from users where id=1');
  assert.equal(db.prepare('select * from links').all().length, 0);
  assert.throws(() =>
    adapter.adapt([sqliteTable('bad', { id: integer().primaryKey(), x: text().unique() })]),
  );
} finally {
  db.close();
}
