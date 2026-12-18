import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { backfillNames } from '../scripts/example-backfill';

it('resumes after a committed batch without overwriting application writes', () => {
  const db = new Database(':memory:');
  db.exec(`create table person(id integer primary key, name text not null);
    insert into person values(1,'a'), (2,'b'), (3,'c'), (4,'d');
    alter table person add column display_name text;`);
  expect(() =>
    backfillNames(db, 2, () => {
      throw new Error('stop');
    }),
  ).toThrow('stop');
  expect(db.prepare('select count(*) from person where display_name is null').pluck().get()).toBe(
    2,
  );
  db.exec("update person set display_name='custom' where id in (1,3)");
  const batches: unknown[] = [];
  for (let i = 0; i < 2; i++) backfillNames(db, 2, (p) => batches.push(p));
  expect(batches).toEqual([
    { changed: 1, remaining: 0 },
    { changed: 0, remaining: 0 },
  ]);
  expect(db.prepare('select display_name from person order by id').pluck().all()).toEqual([
    'custom',
    'b',
    'custom',
    'd',
  ]);
  db.close();
});
