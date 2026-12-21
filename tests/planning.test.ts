import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { inspectRisks, planRisks, SchemaDiffer, SqliteDdlGenerator } from '../src/ddl-entry';
import { SqliteSqlExecutor } from '../src/executor/sqlite';
import { SqliteIntrospector } from '../src/introspector/sqlite';
import { toSqlFile } from '../src/migrator';
import { renameSchema } from '../src/rename';
import { applyMetadata } from '../src/schema/metadata';

function fixture() {
  const db = new Database(':memory:');
  db.exec(`create table parent(id integer primary key, val text, extra text);
 create table child(pid integer references parent(id) on delete cascade);
 create index manual on parent(val);
 insert into parent values (1,'a','x'),(2,'a','y'),(3,null,'z');
 insert into child values(1);`);
  const query = new SqliteSqlExecutor(db);
  return { db, query, read: () => new SqliteIntrospector({ query }).introspect() };
}
it('preserves incoming FKs, indexes and rows across rebuilds and rolls back failed copies', async () => {
  const { db, query, read } = fixture();
  const from = await read();
  const alter = (drop: boolean) => ({
    tables: from.tables.map((t) =>
      t.name !== 'parent'
        ? t
        : {
            ...t,
            indexes: [],
            indexesManaged: false,
            columns: drop
              ? t.columns.filter((c) => c.name !== 'extra')
              : t.columns.map((c) => (c.name === 'val' ? { ...c, nullable: false } : c)),
          },
    ),
  });
  const execute = (drop: boolean) => {
    const to = alter(drop);
    const sql = new SqliteDdlGenerator().statements(new SchemaDiffer('sqlite').diff(from, to), {
      from,
      to,
    });
    return query.executeStatements([toSqlFile(sql)]);
  };
  await expect(execute(false)).rejects.toThrow(/NOT NULL/);
  expect(db.prepare('select extra from parent where id=1').get()).toEqual({ extra: 'x' });
  db.exec('create trigger keep after insert on parent begin select 1;end');
  await expect(execute(true)).rejects.toThrow(/Unsupported/);
  db.exec('drop trigger keep');
  await execute(true);
  expect(db.prepare('select id,val from parent order by id').all()).toEqual([
    { id: 1, val: 'a' },
    { id: 2, val: 'a' },
    { id: 3, val: null },
  ]);
  expect(db.prepare('select * from child').all()).toEqual([{ pid: 1 }]);
  expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  expect(db.pragma("index_list('parent')")).toMatchObject([{ name: 'manual' }]);
  db.close();
});
it('handles explicit table and column rename mappings and referenced keys', async () => {
  const { db, query, read } = fixture();
  const from = await read();
  const to = {
    tables: from.tables.map((t) =>
      t.name === 'parent'
        ? {
            ...t,
            name: 'people',
            columns: t.columns.map((c) => (c.name === 'id' ? { ...c, name: 'key' } : c)),
          }
        : t,
    ),
  };
  const result = await renameSchema(from, to, 'sqlite', [
    { from: 'parent', to: 'people' },
    { table: 'people', from: 'id', to: 'key' },
  ]);
  expect(
    (
      await renameSchema(result.from, to, 'sqlite', [
        { from: 'parent', to: 'people' },
        { table: 'people', from: 'id', to: 'key' },
      ])
    ).sql,
  ).toEqual([]);
  await query.executeStatements(result.sql);
  expect(new SchemaDiffer('sqlite').diff(await read(), result.from).changes).toEqual([]);
  expect(db.prepare('select val from people where key=1').get()).toEqual({ val: 'a' });
  await expect(renameSchema(from, to, 'sqlite', [{ from: 'parent', to: 'child' }])).rejects.toThrow(
    /Ambiguous/,
  );
  db.close();
});
it('checks duplicates, NULLs and orphans and keeps checks unknown if inspection fails', async () => {
  const { db, query, read } = fixture();
  const from = await read();
  const to = applyMetadata(from, {
    database: {},
    models: [],
    metadata: {
      parent: { indexes: [{ name: 'new_unique', unique: true, columns: ['val', 'extra'] }] },
    },
  });
  const diff = new SchemaDiffer('sqlite').diff(from, to);
  expect(JSON.stringify(diff)).not.toContain('DROP_INDEX');
  db.exec("pragma foreign_keys=off;insert into child values(99);update parent set extra='same'");
  const risks = planRisks(diff, 'sqlite');
  const before = {
    tables: from.tables.map((t) => ({
      ...t,
      constraints: t.constraints.filter((c) => c.kind !== 'FOREIGN_KEY'),
    })),
  };
  const after = {
    tables: from.tables.map((t) => ({
      ...t,
      columns: t.columns.map((c) =>
        c.name === 'val' ? { ...c, nullable: false, type: 'varchar(1)' } : c,
      ),
    })),
  };
  risks.push(...planRisks(new SchemaDiffer('sqlite').diff(before, after), 'sqlite'));
  await inspectRisks(risks, query);
  expect(risks.filter((r) => r.level === 'blocked').map((r) => r.count)).toEqual([1, 1, 1]);
  expect(risks.some((r) => r.level === 'clear')).toBe(true);
  const offline = planRisks(diff, 'sqlite');
  await inspectRisks(offline, {
    query: async () => {
      throw Error('denied');
    },
  });
  expect(offline.some((r) => r.level === 'unknown')).toBe(true);
  db.close();
});
it('ignores name-only index and constraint changes and repeated default removal', async () => {
  const { db, read } = fixture();
  const source = {
    tables: (await read()).tables.map((t) => ({
      ...t,
      indexesManaged: true,
      columns: t.columns.map((c) => ({ ...c, default: '' })),
    })),
  };
  const target = {
    tables: source.tables.map((t) => ({
      ...t,
      constraints: t.constraints.map((c) => ({ ...c, name: 'renamed_constraint' })),
      indexes: t.indexes.map((i) => ({ ...i, name: 'renamed_index' })),
    })),
  };
  expect(new SchemaDiffer('sqlite').diff(source, target).changes).toEqual([]);
  db.close();
});
it('refuses to erase live defaults missing from an offline rebuild source', async () => {
  const { db, query, read } = fixture();
  db.exec("create table abc(id integer primary key, n text default 'ok', extra text)");
  const from = {
    tables: (await read()).tables
      .filter((t) => t.name === 'abc')
      .map((t) => ({ ...t, columns: t.columns.map((c) => ({ ...c, default: undefined })) })),
  };
  const to = { tables: from.tables.map((t) => ({ ...t, columns: t.columns.slice(0, 2) })) };
  const sql = new SqliteDdlGenerator().statements(new SchemaDiffer('sqlite').diff(from, to), {
    from,
    to,
  });
  await expect(query.executeStatements([toSqlFile(sql)])).rejects.toThrow();
  db.exec("insert into abc(extra) values ('x')");
  expect(db.prepare('select n from abc').pluck().get()).toBe('ok');
  db.close();
});

it('creates indexes only after adding their columns', async () => {
  const { db, query, read } = fixture();
  const from = await read();
  const to = {
    tables: from.tables.map((t) =>
      t.name !== 'parent'
        ? t
        : {
            ...t,
            columns: [...t.columns, { ...t.columns[1]!, name: 'fresh', ordinal: 4 }],
            indexes: [
              ...t.indexes,
              { name: 'by_fresh', columns: ['fresh'], unique: false, predicate: undefined },
            ],
          },
    ),
  };
  const sql = new SqliteDdlGenerator().statements(new SchemaDiffer('sqlite').diff(from, to), {
    from,
    to,
  });
  await query.executeStatements([toSqlFile(sql)]);
  expect(db.prepare("select name from pragma_index_info('by_fresh')").pluck().all()).toEqual([
    'fresh',
  ]);
  db.close();
});
it('preflights rebuilds after mapped renames and rejects losing indexed columns', async () => {
  const { db, query, read } = fixture();
  const from = await read();
  const target = {
    tables: from.tables.map((t) =>
      t.name !== 'parent'
        ? t
        : {
            ...t,
            columns: t.columns.map((c) => (c.name === 'val' ? { ...c, name: 'note' } : c)),
          },
    ),
  };
  const mapped = await renameSchema(from, target, 'sqlite', [
    { table: 'parent', from: 'val', to: 'note' },
  ]);
  const rebuild = (drop: string) => {
    const to = {
      tables: mapped.from.tables.map((t) =>
        t.name !== 'parent'
          ? t
          : {
              ...t,
              indexes: [],
              indexesManaged: false,
              columns: t.columns.filter((c) => c.name !== drop),
            },
      ),
    };
    const sql = new SqliteDdlGenerator().statements(
      new SchemaDiffer('sqlite').diff(mapped.from, to),
      { from: mapped.from, to },
    );
    return query.executeStatements([toSqlFile([...mapped.sql, ...sql])]);
  };
  await expect(rebuild('note')).rejects.toThrow();
  expect(db.prepare('select extra from parent where id=1').pluck().get()).toBe('x');
  await rebuild('extra');
  expect(db.prepare('select note from parent where id=1').pluck().get()).toBe('a');
  db.close();
});
it('queries pre-rename names and never keeps stale counts after an inconclusive probe', async () => {
  const { db, read, query } = fixture();
  const from = await read();
  const parent = from.tables.find((t) => t.name === 'parent')!;
  const to = {
    tables: [
      {
        ...parent,
        name: 'people',
        columns: parent.columns.map((c) =>
          c.name === 'val' ? { ...c, name: 'label', nullable: false } : c,
        ),
      },
    ],
  };
  const mapped = await renameSchema({ tables: [parent] }, to, 'sqlite', [
    { from: 'parent', to: 'people' },
    { table: 'people', from: 'val', to: 'label' },
  ]);
  const risks = planRisks(
    new SchemaDiffer('sqlite').diff(mapped.from, to),
    'sqlite',
    undefined,
    mapped.applied,
  );
  await inspectRisks(risks, query);
  const probe = risks.find((r) => r.query)!;
  expect(probe).toMatchObject({ level: 'blocked', count: 1 });
  await inspectRisks(risks, { query: async () => ({ rows: [{ violations: null }] }) });
  expect(probe.level).toBe('unknown');
  expect(probe.count).toBeUndefined();
  db.close();
});

it('leaves unavailable row estimates and unsupported locks unknown', async () => {
  const { assessImpact } = await import('../src/planner');
  const diff = {
    changes: [{ kind: 'DROP_TABLE' as const, table: 'huge', foreignKeyNames: [] }],
    destructive: [],
  };
  expect(await assessImpact(diff, 'sqlite')).toMatchObject([
    { estimatedRows: null, lock: 'unknown' },
  ]);
  expect(
    await assessImpact(diff, 'postgres', { query: async () => ({ rows: [{ estimate: -1 }] }) }),
  ).toMatchObject([{ estimatedRows: null, rewrite: 'drop' }]);
});
it('renders explicit PostgreSQL enum casts and preserves MySQL enum case', async () => {
  const { db, read } = fixture();
  const from = await read();
  const { PostgresDdlGenerator, MysqlDdlGenerator, fromSnapshot, toSnapshot } = await import(
    '../src/ddl-entry'
  );
  const to = applyMetadata(from, {
    dialect: 'postgres',
    database: {},
    models: [],
    metadata: {
      parent: {
        native: { val: { enum: 'colour', using: 'val::colour' } },
        expressions: { val_length: 'length(val::text)' },
      },
    },
  });
  const diff = new SchemaDiffer('postgres').diff(from, to);
  expect(new PostgresDdlGenerator().statements(diff, { from, to }).join(' ')).toContain(
    'type colour using val::colour',
  );
  expect(
    fromSnapshot(toSnapshot(to)).tables.find((t) => t.name === 'parent')?.indexes[0]?.expression,
  ).toBe('length(val::text)');
  const mysql = applyMetadata(from, {
    dialect: 'mysql',
    database: {},
    models: [],
    metadata: { parent: { native: { val: { enum: ['Small', 'Large'] } } } },
  });
  expect(new MysqlDdlGenerator().createStatements(mysql).join(' ')).toContain(
    "enum('Small','Large')",
  );
  db.close();
});

it('preflights numeric range, fractions and unproven conversions without modifying data', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      "create table amounts(n real);insert into amounts values(1.23),(1234.5),(1.234),('invalid'),(null)",
    );
    const query = new SqliteSqlExecutor(db);
    const from = await new SqliteIntrospector({ query }).introspect();
    for (const type of ['decimal(5,2)', 'integer', 'date']) {
      const target = {
        tables: from.tables.map((t) => ({ ...t, columns: t.columns.map((c) => ({ ...c, type })) })),
      };
      const risks = planRisks(
        new SchemaDiffer('sqlite').diff(from, target),
        'sqlite',
        undefined,
        [],
        from,
      );
      await inspectRisks(risks, query);
      const probe = risks.find((r) => r.message.includes('conversion'));
      expect(probe?.level).toBe(type === 'date' ? 'unknown' : 'blocked');
      if (type !== 'date') expect(probe?.count).toBe(type === 'integer' ? 4 : 3);
    }
    expect(db.prepare('select count(*) from amounts').pluck().get()).toBe(5);
  } finally {
    db.close();
  }
});
