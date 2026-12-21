import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { FileMigrationStore } from '../src/store';

it('preserves data, identity and consumed hints across generation, reuse and consecutive renames', async () => {
  const root = await mkdtemp(path.resolve('.tgm-fields-'));
  const db = new Database(path.join(root, 'test.db'));
  try {
    const config = path.join(root, 'config.mjs');
    await writeFile(
      config,
      "export default {dialect:'sqlite',database:{file:'test.db'},models:['./model.mjs'],migrationsDir:'migrations'}",
    );
    const model = async (fields: string) =>
      writeFile(
        path.join(root, 'model.mjs'),
        `import {model,prop} from '@ts-grm/core';import '${pathToFileURL(path.resolve('dist/vendor/rename-patches.mjs')).href}';export const T=model('Item','id',class{id=prop.i32();${fields}});`,
      );
    const cli = (...args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [path.resolve('dist/bin.mjs'), ...args, '--json', '--config', config],
          { cwd: root, encoding: 'utf8' },
        ),
      );
    const store = new FileMigrationStore(path.join(root, 'migrations'), 'sqlite');
    const column = async (name: string) => {
      const { files, points } = await store.loadHistory();
      return points.get(files.at(-1)!.id)!.tables[0]!.columns.find((c) => c.name === name)!;
    };
    await model('oldName=prop.str(30);');
    cli('generate', '-n', 'init');
    const original = await column('OLD_NAME');
    expect(original.property).toBe('oldName');
    expect(original.fieldId).toHaveLength(64);
    cli('deploy');
    db.exec("insert into ITEM(ID,OLD_NAME) values(1,'kept')");
    await model("displayName=prop.str(30).renameFrom('oldName');");
    const { migrationId } = cli('generate', '-n', 'rename');
    const sql = await readFile(
      path.join(root, 'migrations', `${migrationId}.tgm`, 'migration.sql'),
      'utf8',
    );
    expect(sql).toMatch(/rename column "OLD_NAME" to "DISPLAY_NAME"/i);
    expect(cli('reverse', '--target', 'memory')).toMatchObject({
      verified: true,
    });
    expect(sql).not.toMatch(/drop column/i);
    expect(cli('generate').changed).toBe(false);
    await model("displayName=prop.str(30).renameFrom('oldName');oldName=prop.str(30).nullable();");
    cli('generate', '-n', 'reuse');
    expect((await column('OLD_NAME')).fieldId).not.toEqual(original.fieldId);
    expect(cli('generate').changed).toBe(false);
    await model(
      "title=prop.str(30).renameFrom('displayName').nullable();oldName=prop.str(30).nullable();",
    );
    cli('generate', '-n', 'next');
    const title = await column('TITLE');
    expect(title.fieldId).toEqual(original.fieldId);
    expect(title.renames).toHaveLength(2);
    expect(cli('deploy').applied).toHaveLength(3);
    expect(db.prepare('select TITLE, OLD_NAME from ITEM').get()).toEqual({
      TITLE: 'kept',
      OLD_NAME: null,
    });
    expect(cli('verify', '--target', 'memory').ok).toBe(true);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects lost intermediate names, simultaneous targets, cycles and contradictory mappings', async () => {
  const { fieldRenames } = await import('../src/field-history');
  const schema = (...columns: [string, string?][]) => ({
    tables: [
      {
        name: 'T',
        indexes: [],
        constraints: [],
        columns: columns.map(([name, renameFrom], ordinal) => ({
          name,
          property: name,
          renameFrom,
          ordinal,
          type: 'text',
          nullable: true,
          autoIncrement: false,
          default: undefined,
          comment: undefined,
          length: undefined,
        })),
      },
    ],
  });
  const old = schema(['A'], ['D']);
  for (const target of [
    schema(['C', 'B']),
    schema(['C', 'A'], ['E', 'A']),
    schema(['A', 'D'], ['D', 'A']),
    schema(['A'], ['C', 'A']),
  ]) {
    expect(() => fieldRenames(old, target, [])).toThrow();
  }
  const renamed = schema(['B', 'A']);
  const mapping = { table: 'T', from: 'A', to: 'B' };
  expect(fieldRenames(old, renamed, [mapping])).toEqual([mapping]);
  expect(() => fieldRenames(old, renamed, [{ ...mapping, from: 'D' }])).toThrow();
});
