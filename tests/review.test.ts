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
