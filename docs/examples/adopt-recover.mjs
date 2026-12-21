// Disposable SQLite takeover and restore drill. Never supply a live database.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = await mkdtemp(path.resolve('.tgm-adopt-'));
const bin = path.resolve(process.env.TGM_BIN ?? 'node_modules/.bin/tgm');
const hash = (data) => createHash('sha256').update(data).digest('hex');
const run = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [bin, ...args, '--json'], { cwd: dir, encoding: 'utf8' }),
  );
try {
  const file = path.join(dir, 'demo.db');
  const db = new DatabaseSync(file);
  db.exec(
    "create table TASK(ID integer not null,TITLE text not null,constraint TASK_constraint_1 primary key(ID));insert into TASK values(1,'original')",
  );
  db.close();
  await writeFile(
    path.join(dir, 'ts-grm-migrate.config.mjs'),
    "export default {dialect:'sqlite',database:{file:'demo.db'},models:['./model.mjs'],migrationsDir:'migrations'}",
  );
  await writeFile(
    path.join(dir, 'model.mjs'),
    "import {model,prop} from '@ts-grm/core';export const Task=model('Task','id',class{id=prop.i32();title=prop.str(80)})",
  );
  run('baseline', '-n', 'adopt');
  run('validate');
  const rollback = path.join(dir, 'migrations', 'rollback');
  await mkdir(rollback);
  const backup = await readFile(file);
  await writeFile(path.join(rollback, 'snapshot.db'), backup);
  const id = 'zz_change';
  const forward = "update TASK set TITLE='updated' where ID=1;";
  await writeFile(path.join(dir, 'migrations', `${id}.sql`), forward);
  run('deploy');
  const restore = "update TASK set TITLE='original' where ID=1;";
  await writeFile(path.join(rollback, `${id}.sql`), restore);
  await writeFile(
    path.join(rollback, `${id}.recovery.json`),
    JSON.stringify({
      backup: 'snapshot.db',
      sha256: hash(backup),
      forward: hash(forward),
      restore: hash(restore),
      verify: "select count(*)=1 as ok from TASK where ID=1 and TITLE='original'",
    }),
  );
  const { digest } = run('rollback', '--recovery', '--preview');
  // The fixture is fixed. Real approvals must come from an independent reviewer.
  run('rollback', '--recovery', '--digest', digest);
  const check = new DatabaseSync(file, { readOnly: true });
  assert.equal(check.prepare('select TITLE from TASK where ID=1').get().TITLE, 'original');
  check.close();
  console.log('SQLite takeover and recovery passed');
} finally {
  await rm(dir, { recursive: true, force: true });
}
