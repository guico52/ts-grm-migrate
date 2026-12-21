import { expect, it } from 'vitest';
import { idempotent, sqlServerBundle } from '../src/artifacts';
import { bindConstraintNames } from '../src/checkpoints';
import { type DataJob, progressSQL, requireData, runBatches } from '../src/data';
import { MysqlDdlGenerator, SchemaDiffer } from '../src/ddl-entry';
import { onlinePlan } from '../src/evolution';
import { splitOracleSql } from '../src/executor/oracle';
import { enumChanges, nativeCatalog, nativeStatement } from '../src/native-objects';
import { assessImpact } from '../src/planner';
import { filePolicy } from '../src/policy';
import { renameSchema } from '../src/rename';
import { replayTarget } from '../src/replay';
import { applyMetadata } from '../src/schema/metadata';
import { checksumOf } from '../src/store';

it('rejects unsupported, malformed and duplicate migration policies', () => {
  expect(
    filePolicy(
      '-- tgm:transaction off\n-- tgm:statement-timeout 2m\n-- tgm:lock-timeout 3s\nselect 1',
      'postgres',
    ),
  ).toEqual({ transaction: 'off', statementTimeout: 120000, lockTimeout: 3000 });
  for (const header of [
    '-- tgm:transaction on\n-- tgm:transaction off',
    '-- tgm:statement-timeout 0s',
    '-- tgm:before update test set n=1',
    '-- tgm:unknown value',
  ])
    expect(() => filePolicy(header, 'postgres')).toThrow();
  expect(() => filePolicy('-- tgm:transaction off', 'mysql')).toThrow();
  expect(() => splitOracleSql('begin null; end;')).toThrow();
});

const engine = process.env.TGM_PROBE_RUNTIME;
for (const dialect of ['postgres', 'mysql', 'mssql', 'oracle'] as const) {
  it.skipIf(!engine)(
    `checks catalog and execution boundaries in disposable ${dialect}`,
    async () => {
      await replayTarget(
        { dialect, database: { user: 'TGMAPP' }, models: ['./tests/model/model.ts'] },
        process.cwd(),
        engine,
        async ({ executor: db, introspector, ddl }) => {
          expect(
            (await onlinePlan({ changes: [], destructive: [] }, dialect, db)).version,
          ).toBeTruthy();
          const sql = async (s: string) => db.query(s);
          const tables = async () => (await introspector.introspect()).tables;
          await sql(progressSQL.slice(0, -1));
          await sql('create table data_log(n int)');
          const job: DataJob = {
            id: 'resume',
            digest: 'b'.repeat(64),
            limit: 2,
            batch: async (tx, cursor) => {
              if (cursor === 1) return null;
              await tx.query('insert into data_log values(1)');
              return 1;
            },
          };
          const unlock = await db.acquireMigrationLock('probe');
          try {
            await expect(
              runBatches(db, dialect, {
                ...job,
                batch: async (tx) => {
                  await tx.query('insert into data_log values(0)');
                  throw new Error('interrupted');
                },
              }),
            ).rejects.toThrow();
            expect((await sql('select * from data_log')).rows).toHaveLength(0);
            expect(await runBatches(db, dialect, job)).toMatchObject({ done: true, cursor: 1 });
            await requireData(db, dialect, job);
            await expect(
              requireData(db, dialect, { ...job, digest: 'c'.repeat(64) }),
            ).rejects.toThrow();
            expect((await runBatches(db, dialect, job)).batches).toBe(0);
            expect((await sql('select * from data_log')).rows).toHaveLength(1);
          } finally {
            await unlock();
          }
          await sql('drop table data_log');
          await sql('drop table tgm_progress');
          // Use deliberately non-alphabetical key order to catch catalog sorting errors.
          await sql(
            'create table pair_parent (z int not null, a int not null, constraint pk_pair primary key (z,a), constraint ck_pair check (a > 0))',
          );
          await sql(
            'create table pair_child (y int not null, b int not null, constraint fk_pair foreign key (y,b) references pair_parent(z,a) on delete cascade)',
          );
          if (dialect === 'postgres' || dialect === 'mysql') {
            await sql('insert into pair_parent values(1,1)');
            await sql(dialect === 'postgres' ? 'analyze pair_parent' : 'analyze table pair_parent');
            const [impact] = await assessImpact(
              {
                changes: [
                  {
                    kind: 'ALTER_TABLE',
                    table: 'pair_parent',
                    columns: [],
                    constraints: [],
                    indexes: [
                      {
                        kind: 'DROP_INDEX',
                        index: { name: 'idx', columns: ['z'], unique: false, predicate: undefined },
                      },
                    ],
                  },
                ],
                destructive: [],
              },
              dialect,
              db,
            );
            expect(impact?.estimatedRows).toBeGreaterThanOrEqual(0);
            expect(impact?.advice).toMatch(/CONCURRENTLY|INPLACE/);
          }
          const original = await introspector.introspect();
          const fk = original.tables
            .flatMap((t) => t.constraints)
            .find((c) => c.kind === 'FOREIGN_KEY');
          expect(fk?.columns.map((n) => n.toLowerCase())).toEqual(['y', 'b']);
          expect(fk?.referencedColumns.map((n) => n.toLowerCase())).toEqual(['z', 'a']);
          expect(fk?.onDelete).toBe('CASCADE');
          expect(
            original.tables.flatMap((t) => t.constraints).some((c) => c.kind === 'CHECK'),
          ).toBe(true);
          const drop = async () => {
            await sql('drop table pair_child');
            await sql('drop table pair_parent');
          };
          await drop();
          const unnamed = {
            tables: original.tables.map((t) => ({
              ...t,
              constraints: t.constraints.map((c) => ({ ...c, name: undefined })),
            })),
          };
          const snapshot = bindConstraintNames({ tables: [] }, unnamed, dialect);
          await db.executeStatements(ddl.createStatements(snapshot));
          expect(
            new SchemaDiffer(dialect).diff(await introspector.introspect(), original).changes,
          ).toEqual([]);
          const child = snapshot.tables.find((t) => t.name.toLowerCase() === 'pair_child')!;
          const newName = dialect === 'oracle' ? 'PAIR_RENAMED' : 'pair_renamed';
          const next = {
            tables: unnamed.tables.map((t) =>
              t.name === child.name ? { ...t, name: newName } : t,
            ),
          };
          const renamed = await renameSchema(
            snapshot,
            next,
            dialect,
            [{ from: child.name, to: newName }],
            false,
            dialect === 'oracle' ? 'TGMAPP' : undefined,
          );
          await db.executeStatements(renamed.sql);
          const fromNamed = bindConstraintNames(renamed.from, next, dialect);
          const withoutFk = {
            tables: next.tables.map((t) => ({
              ...t,
              constraints: t.constraints.filter((c) => c.kind !== 'FOREIGN_KEY'),
            })),
          };
          const changes = new SchemaDiffer(dialect).diff(fromNamed, withoutFk);
          await db.executeStatements(ddl.statements(changes, { from: fromNamed, to: withoutFk }));
          expect(
            new SchemaDiffer(dialect).diff(await introspector.introspect(), withoutFk).changes,
          ).toEqual([]);
          await sql('drop table pair_renamed');
          await sql('drop table pair_parent');
          if (dialect === 'postgres' || dialect === 'mysql') {
            await sql(
              'create table native_probe(n int, doubled int generated always as (n*2) stored)',
            );
            const { onlineIndexes } = await import('../src/evolution');
            const [file] = await onlineIndexes(
              {
                changes: [
                  {
                    kind: 'ALTER_TABLE',
                    table: 'native_probe',
                    columns: [],
                    constraints: [],
                    indexes: [
                      {
                        kind: 'ADD_INDEX',
                        index: {
                          name: 'plain_idx',
                          columns: ['n'],
                          unique: false,
                          predicate: undefined,
                        },
                      },
                    ],
                  },
                ],
                destructive: [],
              },
              dialect,
              db,
            );
            await db.executeStatements([file!.sql], undefined, filePolicy(file!.sql, dialect));
            await sql(
              dialect === 'postgres'
                ? 'drop index plain_idx'
                : 'drop index plain_idx on native_probe',
            );
            await sql('create index expr_idx on native_probe ((abs(n)))');
            const native = await introspector.introspect();
            expect(native.tables[0]?.indexes[0]?.expression).toBeTruthy();
            await sql('drop table native_probe');
            await db.executeStatements(ddl.createStatements(native));
            expect(
              new SchemaDiffer(dialect).diff(await introspector.introspect(), native).changes,
            ).toEqual([]);
            await sql('create view guarded as select n from native_probe');
            await expect(tables()).rejects.toThrow();
            await sql('drop view guarded');
            const { objectPlan, applyObjects } = await import('../src/object-plan');
            const pg = dialect === 'postgres';
            const schema = pg
              ? 'public'
              : String((await sql('select database() as name')).rows[0]?.name);
            const permission = pg
              ? "select has_schema_privilege(current_schema(),'CREATE') as ok"
              : 'select database() is not null as ok';
            const partition = {
              id: 'parts',
              kind: 'partition' as const,
              schema,
              dependencies: [],
              permission,
              after: pg
                ? 'create table parts(n int) partition by range(n)'
                : 'create table parts(n int) partition by range(n)(partition p0 values less than(10))',
              verify: 'select count(*)=0 as ok from parts',
            };
            const objects = pg
              ? [
                  partition,
                  {
                    ...partition,
                    id: 'p0',
                    dependencies: ['parts'],
                    after: 'create table p0 partition of parts for values from (0) to (10)',
                  },
                ]
              : [partition];
            const plan = await objectPlan(db, dialect, [schema], objects);
            await applyObjects(db, dialect, [schema], objects, plan.digest);
            await sql('insert into parts values(1)');
            await expect(sql('insert into parts values(20)')).rejects.toThrow();
            await sql('drop table parts');
            await sql('drop table native_probe');
          }
          if (dialect === 'postgres' || dialect === 'mssql') {
            const bundle = dialect === 'mssql' ? sqlServerBundle : idempotent;
            const statements = [
              'create table audit(n text)',
              "insert into audit values('one')",
            ].map((sql, i) => ({
              id: String(i),
              sortKey: String(i),
              sql,
              checksum: checksumOf(sql),
            }));
            await sql(bundle(statements.slice(0, 1)));
            await sql(bundle(statements));
            await sql(bundle(statements));
            expect((await sql('select * from audit')).rows).toHaveLength(1);
            await sql("update _migrations set checksum='bad'");
            await expect(sql(bundle(statements))).rejects.toThrow();
            if (dialect === 'postgres') await sql('rollback');
            await sql('drop table audit,_migrations');
          }
          if (dialect === 'postgres') {
            for (const q of [
              ...enumChanges('colour', [], ['red']),
              ...enumChanges('colour', ['red'], ['red', 'blue']),
            ])
              await sql(q);
            await sql(
              nativeStatement({
                kind: 'domain',
                name: 'positive',
                base: 'integer',
                check: 'VALUE>0',
              }),
            );
            const catalog = await nativeCatalog(db, dialect, ['public']);
            expect(catalog[0]?.rows.map((r) => r.label)).toEqual(['red', 'blue']);
            expect(catalog[1]?.rows[0]?.name).toBe('positive');
            await sql('create table typed(a integer[],b positive)');
            expect((await tables())[0]?.columns.map((c) => c.type)).toEqual([
              'integer[]',
              'positive',
            ]);
            await sql('drop table typed');
            await sql('create table probe (id integer primary key, shade text)');
            await sql("insert into probe values (1,'red')");
            await sql('alter table probe alter column shade type colour using shade::colour');
            await db.executeStatements(
              ['create index concurrently colour_idx on probe(shade) where id>0'],
              undefined,
              { transaction: 'off', statementTimeout: 15000, lockTimeout: 5000 },
            );
            const [probe] = await tables();
            expect(probe?.columns[1]?.type).toBe('colour');
            expect(probe?.indexes[0]?.predicate).toContain('id');
            await expect(
              db.executeStatements(['select pg_sleep(1)'], undefined, { statementTimeout: 20 }),
            ).rejects.toThrow();
            for (const phase of ['before', 'after']) {
              await expect(
                db.executeStatements(['select 1'], undefined, {
                  transaction: 'off',
                  statementTimeout: 20,
                  [phase]: 'select 1 as ok from pg_sleep(1)',
                }),
              ).rejects.toThrow(/timeout/);
            }
            expect((await sql('select shade from probe')).rows[0]?.shade).toBe('red');
            await sql("insert into probe values (2,'red')");
            await expect(
              db.executeStatements(
                ['create unique index concurrently broken on probe(shade)'],
                undefined,
                { transaction: 'off' },
              ),
            ).rejects.toThrow();
            const { onlineIndexes } = await import('../src/evolution');
            await expect(
              onlineIndexes({ changes: [], destructive: [] }, dialect, db),
            ).rejects.toThrow('invalid indexes');
            await sql('drop index broken');
            await sql('delete from probe where id=2');
            await db.executeStatements(
              ['create unique index concurrently broken on probe(shade)'],
              undefined,
              { transaction: 'off' },
            );
            expect(await onlineIndexes({ changes: [], destructive: [] }, dialect, db)).toEqual([]);
          } else if (dialect === 'mysql') {
            await sql(
              'create table probe(id int primary key, name varchar(40) character set utf8mb4 collate utf8mb4_bin) engine=InnoDB',
            );
            await sql('alter table probe add index name_idx(name), algorithm=inplace, lock=none');
            const [probe] = await tables();
            expect(probe?.columns[1]?.mysql?.charset).toBe('utf8mb4');
            expect(probe?.columns[1]?.mysql?.collation).toBe('utf8mb4_bin');
            const from = { tables: [probe!] };
            const to = applyMetadata(from, {
              dialect: 'mysql',
              database: {},
              models: [],
              metadata: {
                probe: {
                  comments: { name: "Author's name" },
                  indexes: [{ name: 'by_name_id', columns: ['name', 'id'], unique: true }],
                },
              },
            });
            const differ = new SchemaDiffer('mysql');
            await db.executeStatements(
              new MysqlDdlGenerator().statements(differ.diff(from, to), { from, to }),
            );
            const current = await introspector.introspect();
            expect(differ.diff(current, to).changes).toEqual([]);
            expect(current.tables[0]?.columns[1]?.mysql?.collation).toBe('utf8mb4_bin');
            expect(current.tables[0]?.indexes.some((i) => i.name === 'name_idx')).toBe(true);
            await sql(
              'alter table probe add column doubled int generated always as (id * 2) stored',
            );
            expect((await tables())[0]?.columns.at(-1)?.generated).toContain('2');
            await sql("alter table probe add column shade enum('red','blue')");
            const schema = String((await sql('select database() as name')).rows[0]?.name);
            expect((await nativeCatalog(db, dialect, [schema]))[0]?.rows).toHaveLength(2);
          } else if (dialect === 'mssql') {
            await sql(
              'create table dbo.probe(id int identity primary key, n int constraint df_probe default 1)',
            );
            const [probe] = await tables();
            expect(probe?.columns[0]?.autoIncrement).toBe(true);
            expect(probe?.columns[1]?.defaultConstraint).toBe('df_probe');
            const { mkdtemp, rm } = await import('node:fs/promises');
            const { tmpdir } = await import('node:os');
            const { join } = await import('node:path');
            const { checkpoint, publishCheckpoint } = await import('../src/checkpoints');
            const { historicalSchema } = await import('../src/historical');
            const dir = await mkdtemp(join(tmpdir(), 'tgm-past-'));
            try {
              const ddl =
                'create table dbo.probe(id int identity primary key, n int constraint df_probe default 1);';
              const point = checkpoint(
                [{ id: 'one', sortKey: 'one', sql: ddl, checksum: checksumOf(ddl) }],
                dialect,
                { tables: [probe!] },
              );
              await publishCheckpoint(dir, point, ddl);
              await sql('insert into dbo.probe(n) values (42)');
              const past = await historicalSchema(dir, dialect, 'one');
              expect(await past.connect(db).select('probe', ['n'], { id: 1 })).toEqual([{ n: 42 }]);
              await sql('delete from dbo.probe');
            } finally {
              await rm(dir, { recursive: true, force: true });
            }
            await sql('create schema other');
            await sql('create table other.child(n int)');
            await sql(
              nativeStatement({
                kind: 'computed',
                name: 'doubled',
                table: 'child',
                schema: 'other',
                expression: 'n*2',
                persisted: true,
              }),
            );
            const catalog = await nativeCatalog(db, dialect, ['dbo', 'other']);
            expect(catalog[2]?.rows[0]?.name).toBe('doubled');
            await sql('create table other.parent(id int primary key)');
            await sql(
              'alter table dbo.probe add constraint fk_out foreign key(n) references other.parent(id)',
            );
            await expect(tables()).rejects.toThrow();
          } else {
            await sql(
              nativeStatement({
                kind: 'sequence',
                name: 'PROBE_SEQ',
                schema: 'TGMAPP',
                start: 11,
                increment: 1,
              }),
            );
            await sql(
              'create table probe(id number generated by default as identity primary key, n number)',
            );
            await sql('insert into probe(n) values (probe_seq.nextval)');
            expect((await sql('select n from probe')).rows[0]?.N).toBe(11);
            expect((await tables())[0]?.columns[0]?.autoIncrement).toBe(true);
            await sql(
              nativeStatement({
                kind: 'function-index',
                schema: 'TGMAPP',
                name: 'IDX_ABS',
                table: 'PROBE',
                expression: 'abs(n)',
              }),
            );
            const catalog = await nativeCatalog(db, dialect, ['TGMAPP', 'TGM_NONE']);
            expect(catalog[2]?.schema).toBe('TGM_NONE');
            expect(catalog[0]?.rows.some((x) => x.sequence_name === 'PROBE_SEQ')).toBe(true);
            expect(catalog[1]?.rows.some((x) => x.index_name === 'IDX_ABS')).toBe(true);
            await expect(db.executeStatements(['begin null; end;'])).rejects.toThrow();
          }
        },
      );
    },
    300000,
  );
}
it('rejects destructive enum changes and untrusted native identifiers', () => {
  expect(() => enumChanges('colour', ['blue'], ['red'])).toThrow();
  expect(() =>
    nativeStatement({
      kind: 'sequence',
      name: 'BAD.NAME',
      schema: 'TGMAPP',
      start: 1,
      increment: 1,
    }),
  ).toThrow();
});

for (const dialect of ['sqlite', 'postgres', 'mysql', 'mssql', 'oracle'] as const) {
  it.skipIf(dialect !== 'sqlite' && !engine)(
    `retains values, a unique key and foreign keys through forward and reverse column rename in ${dialect}`,
    async () => {
      await replayTarget(
        { dialect, database: { user: 'TGMAPP' }, models: ['./tests/model/model.ts'] },
        process.cwd(),
        dialect === 'sqlite' ? 'memory' : engine,
        async ({ executor, introspector }) => {
          const query = (s: string) => executor.query(s);
          await query(
            'create table rename_parent (legacy_id int not null primary key, label varchar(32) not null unique)',
          );
          await query(
            'create table rename_child (ref_id int not null, constraint fk_rename_ref foreign key(ref_id) references rename_parent(legacy_id))',
          );
          await query("insert into rename_parent values(7,'kept')");
          await query('insert into rename_child values(7)');
          const initial = await introspector.introspect();
          const table = initial.tables.find((t) => t.name.toLowerCase() === 'rename_parent')!;
          const old = table.columns.find((c) => c.name.toLowerCase() === 'legacy_id')!.name;
          const next = dialect === 'oracle' ? 'CURRENT_ID' : 'current_id';
          const target = {
            tables: initial.tables.map((t) =>
              t === table
                ? {
                    ...t,
                    columns: t.columns.map((c) => (c.name === old ? { ...c, name: next } : c)),
                  }
                : t,
            ),
          };
          for (const [from, to, model] of [
            [old, next, target],
            [next, old, initial],
          ] as const) {
            const renamed = await renameSchema(
              await introspector.introspect(),
              model,
              dialect,
              [{ table: table.name, from, to }],
              false,
              dialect === 'oracle' ? 'TGMAPP' : undefined,
            );
            await executor.executeStatements(renamed.sql);
            const actual = await introspector.introspect();
            expect(new SchemaDiffer(dialect).diff(actual, renamed.from).changes).toEqual([]);
            expect(
              (
                await query(
                  `select p.label from rename_parent p join rename_child c on p.${to}=c.ref_id where p.label='kept'`,
                )
              ).rows,
            ).toHaveLength(1);
            await expect(query("insert into rename_parent values(8,'kept')")).rejects.toThrow();
            await expect(query('insert into rename_child values(9)')).rejects.toThrow();
          }
        },
      );
    },
    180000,
  );
}
it('isolates concurrent indexes and blocks retries while locks or invalid indexes remain', async () => {
  const { onlineIndexes } = await import('../src/evolution');
  const diff = {
    changes: [
      {
        kind: 'ALTER_TABLE',
        table: 'probe',
        columns: [],
        constraints: [],
        indexes: ['a', 'b'].map((name) => ({
          kind: 'ADD_INDEX',
          index: { name, columns: ['n'], unique: false, predicate: undefined },
        })),
      },
    ],
    destructive: [],
  } as import('../src/diff/types').Diff;
  let invalid = 1;
  const db = {
    query: async (sql: string) => ({
      rows: [{ server_version: '17.5', n: sql.includes('pg_index') ? invalid : 0 }],
    }),
  };
  await expect(onlineIndexes(diff, 'postgres', db)).rejects.toThrow('invalid indexes');
  invalid = 0;
  const files = await onlineIndexes(diff, 'postgres', db);
  expect(files).toHaveLength(2);
  expect(filePolicy(files[0]!.sql, 'postgres')).toMatchObject({
    transaction: 'off',
    lockTimeout: 5000,
  });
});
it('checks permissions and orders both halves of object replacement', async () => {
  const { objectPlan, applyObjects } = await import('../src/object-plan');
  const seen: string[] = [];
  const db = {
    query: async (sql: string) => {
      seen.push(sql);
      return { rows: [{ ok: Number(sql !== 'select denied') }] };
    },
  };
  const base = {
    schema: 'app',
    permission: 'select allowed',
    verify: 'select checked',
    dependencies: [],
  };
  const objects = [
    {
      ...base,
      id: 'v',
      kind: 'view' as const,
      dependencies: ['f'],
      before: 'drop view v',
      after: 'create view v',
    },
    {
      ...base,
      id: 'f',
      kind: 'function' as const,
      before: 'drop function f',
      after: 'create function f',
    },
  ];
  const plan = await objectPlan(db, 'postgres', ['app'], objects);
  expect(plan.statements).toEqual([
    'drop view v',
    'drop function f',
    'create function f',
    'create view v',
  ]);
  await applyObjects(db, 'postgres', ['app'], objects, plan.digest);
  expect(seen.slice(-2)).toEqual(['select checked', 'select checked']);
  await expect(objectPlan(db, 'postgres', ['other'], objects)).rejects.toThrow();
  objects[0]!.permission = 'select denied';
  await expect(objectPlan(db, 'postgres', ['app'], objects)).rejects.toThrow();
});
it.skipIf(!engine)(
  'reverses a new default, comment and unique constraint on PostgreSQL',
  async () => {
    const { reverse } = await import('../src/evolution');
    const { PostgresDdlGenerator } = await import('../src/ddl-entry');
    const { toSqlFile } = await import('../src/migrator');
    const column = {
      name: 'n',
      length: undefined,
      type: 'integer',
      nullable: true,
      ordinal: 1,
      autoIncrement: false,
      default: undefined,
      comment: undefined,
    };
    const table = { name: 'labels', columns: [column], constraints: [], indexes: [] };
    const from = { tables: [table] };
    const to = {
      tables: [
        {
          ...table,
          columns: [{ ...column, default: '7', comment: 'tag' }],
          constraints: [
            { kind: 'UNIQUE' as const, columns: ['n'], name: 'uq_label', implicit: undefined },
          ],
        },
      ],
    };
    const ddl = new PostgresDdlGenerator();
    const file = (id: string, sql: string) => ({ id, sql, sortKey: id, checksum: checksumOf(sql) });
    const files = [
      file('001', toSqlFile(ddl.createStatements(from))),
      file(
        '002',
        toSqlFile(ddl.statements(new SchemaDiffer('postgres').diff(from, to), { from, to })),
      ),
    ];
    const result = await reverse(
      { dialect: 'postgres', database: {}, models: ['./tests/model/model.ts'] },
      process.cwd(),
      '.',
      files,
      new Map<string, import('../src/schema/model').Schema>([
        ['001', from],
        ['002', to],
      ]),
      engine,
      false,
    );
    expect(result).toMatchObject({ verified: true, manual: false });
    expect('sql' in result && result.sql).toMatch(/drop default/i);
  },
  90000,
);
