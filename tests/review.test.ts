import { expect, it } from 'vitest';
import { reviewFile } from '../src/review';
import { checksumOf } from '../src/store';

it.each([
  [
    'sqlite',
    "CREATE TABLE t(v text default 'delete;'); /* drop */ DELETE FROM t;",
    ['create-table', 'data-change'],
  ],
  ['postgres', 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d;', ['data-change']],
  ['mysql', '/*! DELETE FROM t */;', ['unknown']],
  ['mssql', "EXEC sp_executesql N'DELETE FROM t';", ['unknown']],
  ['oracle', 'ALTER TABLE t DROP COLUMN v;', ['destructive']],
  ['postgres', 'TRUNCATE t; CALL a();', ['destructive', 'unknown']],
  ['sqlite', '-- empty', ['unknown']],
  ['mssql', 'CREATE TABLE t(i int) GRANT CONTROL TO app', ['unknown']],
  ['mysql', 'CREATE TABLE t(i int) ENGINE=InnoDB', ['unknown']],
] as const)('reviews %s SQL %s', (dialect, sql, statements) => {
  const result = reviewFile({ id: 'a', sortKey: 'a', sql, checksum: checksumOf(sql) }, dialect);
  expect(result.statements).toEqual(statements);
  expect(result.requiresReview).toBe(true);
});

it('grades each statement without relaxing the review gate for low or unknown risk', () => {
  const sql =
    'create table t(n int); insert into t values(1); create index ix on t(n); update t set n=2 where n=1; delete from t; select 1;';
  const file = { id: 'a', sortKey: 'a', sql, checksum: checksumOf(sql) };
  expect(reviewFile(file, 'postgres')).toMatchObject({
    levels: ['SAFE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL', 'UNKNOWN'],
    requiresReview: true,
  });
  const index = { ...file, sql: 'create index concurrently ix on t(n);' };
  for (const [version, count, level] of [
    [12, 10, 'LOW'],
    [11, 10, 'MEDIUM'],
    [16, 1000000, 'HIGH'],
    [16, null, 'MEDIUM'],
  ] as const) {
    expect(reviewFile(index, 'postgres', { version, rows: new Map([['T', count]]) })).toMatchObject(
      { levels: [level], requiresReview: true },
    );
  }
  expect(
    reviewFile({ ...file, sql: 'update t set n=(select n from s where n=1);' }, 'sqlite').levels,
  ).toEqual(['CRITICAL']);
});
it('keeps live table statistics out of the deterministic file review', async () => {
  const { reviewPending } = await import('../src/review-pending');
  const sql = 'create index concurrently ix on t(n);';
  const file = { id: 'a', sortKey: 'a', sql, checksum: checksumOf(sql) };
  const live = await reviewPending(
    [file],
    'postgres',
    {
      query: async (sql) => ({
        rows: sql.startsWith('show') ? [{ server_version: '17.1' }] : [{ estimate: 1000000 }],
      }),
    },
    [{ name: 't' }],
  );
  expect(live).toMatchObject({ version: 17, reviews: [{ levels: ['HIGH'] }] });
  expect(reviewFile(file, 'postgres').levels).toEqual(['MEDIUM']);
});
