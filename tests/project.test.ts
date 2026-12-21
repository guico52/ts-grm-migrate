import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { createRuntime, type MigrateConfig } from '../src/index';
import { checkOwnership, ownership } from '../src/ownership';

it('separates project history, ignores unrelated tables and preserves references', async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'scope-'));
  const file = path.join(cwd, 'local.db');
  const db = new Database(file);
  try {
    db.exec('create table unrelated(n int)');
    const deploy = async (id: string, owned: string[], sql: string, references?: string[]) => {
      const config: MigrateConfig = {
        project: { id, owned, references },
        dialect: 'sqlite',
        models: ['./tests/model/model.ts'],
        database: { file },
        migrationsDir: path.join(cwd, id),
        lockPath: path.join(cwd, `${id}.lock`),
      };
      await mkdir(config.migrationsDir!, { recursive: true });
      await writeFile(path.join(config.migrationsDir!, '001.sql'), sql);
      const runtime = await createRuntime(config, process.cwd());
      try {
        return await runtime.migrator.deploy();
      } finally {
        await runtime.close();
      }
    };
    const parent = 'create table AUTHOR(ID integer primary key,NAME text);';
    expect((await deploy('authors', ['AUTHOR'], parent)).applied).toEqual(['001']);
    expect((await deploy('authors', ['AUTHOR'], parent)).skipped).toBe(1);
    const child =
      'create table BOOK(ID integer primary key, AUTHOR_ID integer references AUTHOR(ID));';
    await expect(deploy('books', ['BOOK'], child)).rejects.toMatchObject({
      key: 'ownership_invalid',
    });
    expect((await deploy('books', ['BOOK'], child, ['AUTHOR'])).applied).toEqual(['001']);
    await expect(deploy('other', ['X'], 'drop table AUTHOR;', ['AUTHOR'])).rejects.toMatchObject({
      key: 'ownership_invalid',
    });
    expect(db.prepare("select name from sqlite_master where type='table'").all()).toEqual(
      expect.arrayContaining([
        { name: '_migrations_authors' },
        { name: '_migrations_books' },
        { name: 'unrelated' },
        { name: 'AUTHOR' },
      ]),
    );
  } finally {
    db.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
it('rejects ambiguous ownership and foreign destructive statements', () => {
  expect(() => ownership({ project: { id: 'bad', owned: ['A'], references: ['a'] } })).toThrow();
  for (const sql of [
    'create unique index ix on B(n)',
    'create index ix on other.A(n)',
    'copy B from stdin',
    'merge B using A on 1=1 when matched then delete',
    'drop table A,B',
    'drop table other.A',
    'delete from B',
    'update B set n=1',
    'alter table A rename to B',
    'drop index ix',
  ])
    expect(
      () => checkOwnership({ id: 'app', owned: ['A'] }, sql, 'postgres', 'public'),
      sql,
    ).toThrow();
});
