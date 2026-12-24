import { mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { compileHistory, executeSqlitePlan } from '../src/compiler';
import { FileOperationStore } from '../src/operation-store';
import {
  applyChangeSet,
  type Catalog,
  catalogSchema,
  changeSetSchema,
  emptyCatalog,
  operationLog,
  operationLogSchema,
  parseOperationLog,
  queryCatalog,
  querySchema,
  replayHistory,
} from '../src/protocol';

let root: string, store: FileOperationStore;
const example = (name: string) =>
  readFile(new URL(`../docs/examples/orders.${name}.json`, import.meta.url), 'utf8');
function makeLog(base: Catalog, input: unknown) {
  return operationLog(base, applyChangeSet(base, input));
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'tgm-revisions-'));
  store = new FileOperationStore(path.join(root, 'ops'));
});
afterEach(async () => rm(root, { recursive: true, force: true, maxRetries: 4 }));

async function seed() {
  let catalog = emptyCatalog();
  for (const name of ['changeset', 'rename', 'reuse']) {
    const log = makeLog(catalog, await example(name));
    const result = await store.append(JSON.stringify(log));
    expect(result.appended).toBe(true);
    catalog = result.catalog;
  }
  return catalog;
}
it('reopens the published order example, preserves identity and resumes a partially deployed history', async () => {
  const expected = await seed();
  const { catalog, logs } = await new FileOperationStore(path.join(root, 'ops')).load();
  expect(catalog).toEqual(expected);
  expect(logs.map((l) => l.baseRevision)).toEqual([0, 1, 2]);
  expect(replayHistory(logs, 0)).toEqual(emptyCatalog());
  expect(replayHistory(logs.map((l) => JSON.stringify(l)))).toEqual(catalog);
  const first = replayHistory(logs, 1);
  const original = first.objects.find((o) => o.name === 'user_id')!;
  expect(catalog.objects.find((o) => o.name === 'member_id')?.id).toBe(original.id);
  expect(catalog.objects.find((o) => o.name === 'user_id')?.id).not.toBe(original.id);
  expect(queryCatalog(catalog, await example('dependencies'))).toEqual({
    revision: 3,
    items: [
      { kind: 'foreignKey', name: 'fk_orders_user' },
      { kind: 'index', name: 'idx_orders_user' },
    ],
  });
  const db = new Database(':memory:');
  try {
    const initial = compileHistory(logs, 'sqlite', { toRevision: 1 });
    expect(initial.catalog).toEqual(first);
    executeSqlitePlan(db, initial.plans[0]!);
    db.exec(
      "insert into users(username) values('alice');insert into orders(order_no,user_id) values('A',1)",
    );
    const resume = compileHistory(logs, 'sqlite', { fromRevision: 1 });
    expect(resume.plans.map((p) => p.changeId)).toEqual(['orders-v2', 'orders-v3']);
    expect(resume.plans[0]!.statements).toHaveLength(2);
    for (const plan of resume.plans) executeSqlitePlan(db, plan);
    expect(db.prepare('select member_id,user_id from sales_orders').get()).toEqual({
      member_id: 1,
      user_id: null,
    });
    expect(() => db.exec('delete from users')).toThrow();
  } finally {
    db.close();
  }
  for (const dialect of ['postgres', 'sqlite', 'mysql', 'oracle', 'mssql'] as const) {
    const plans = compileHistory(logs, dialect);
    expect(plans.catalog).toEqual(catalog);
    expect(plans.plans.map((p) => p.logDigest)).toEqual(logs.map((l) => l.digest));
    expect(compileHistory(logs, dialect, { fromRevision: 3 })).toMatchObject({
      catalog,
      plans: [],
    });
  }
});
it('publishes only complete revisions and makes stale retries idempotent', async () => {
  const { catalog, logs } = await store.load();
  expect({ catalog, logs }).toEqual({ catalog: emptyCatalog(), logs: [] });
  const log = makeLog(catalog, await example('changeset'));
  const attempts = await Promise.all(Array.from({ length: 5 }, () => store.append(log)));
  expect(attempts.filter((a) => a.appended)).toHaveLength(1);
  const next = makeLog(attempts[0]!.catalog, await example('rename'));
  await store.append(next);
  expect(await store.append(log)).toMatchObject({ appended: false, catalog: { revision: 2 } });
  const files = await readdir(path.join(root, 'ops'));
  expect(files.sort()).toEqual([
    '0000000000000001.operation.json',
    '0000000000000002.operation.json',
  ]);
  expect(parseOperationLog(await readFile(path.join(root, 'ops', files[0]!), 'utf8'))).toEqual(log);
});
it('allows one winner when two writers start at the same revision', async () => {
  const input = JSON.parse(await example('changeset'));
  const versions = ['one', 'two'].map((id) => makeLog(emptyCatalog(), { ...input, id }));
  const result = await Promise.allSettled(
    versions.map((v) => new FileOperationStore(path.join(root, 'ops')).append(v)),
  );
  expect(result.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(result.find((x) => x.status === 'rejected')).toMatchObject({
    reason: { code: 'stale_revision' },
  });
  expect((await store.load()).logs).toHaveLength(1);
});
it('rejects gaps, duplicate revisions, cross-branch logs and corruption even outside a preview range', async () => {
  await seed();
  const { logs } = await store.load();
  const corrupted = { ...logs[2], operations: [] };
  expect(() =>
    compileHistory([logs[0], logs[1], corrupted], 'postgres', { toRevision: 1 }),
  ).toThrowError(expect.objectContaining({ path: 'logs.2.operations' }));
  expect(() => replayHistory([logs[0], logs[0]])).toThrowError(
    expect.objectContaining({ code: 'invalid_history' }),
  );
  expect(() => replayHistory([logs[1]])).toThrowError(
    expect.objectContaining({ code: 'invalid_history' }),
  );
  const fork = makeLog(emptyCatalog(), { ...JSON.parse(await example('changeset')), id: 'other' });
  expect(() => replayHistory([fork, logs[1]])).toThrowError(
    expect.objectContaining({ code: 'stale_revision' }),
  );
  for (const range of [
    { fromRevision: -1 },
    { fromRevision: 2, toRevision: 1 },
    { toRevision: 4 },
    { toRevision: 0.5 },
  ]) {
    expect(() => compileHistory(logs, 'sqlite', range)).toThrowError(
      expect.objectContaining({ code: 'invalid_revision' }),
    );
  }
  await unlink(path.join(root, 'ops', '0000000000000002.operation.json'));
  await expect(store.load()).rejects.toMatchObject({ code: 'invalid_history' });
  await expect(store.append(logs[0]!)).rejects.toMatchObject({ code: 'invalid_history' });
});
it('does not publish malformed input and refuses to load a changed file', async () => {
  const log = makeLog(emptyCatalog(), await example('changeset'));
  await expect(store.append({ ...log, changeDigest: '0'.repeat(64) })).rejects.toMatchObject({
    code: 'invalid_history',
  });
  expect((await store.load()).logs).toHaveLength(0);
  await store.append(log);
  await writeFile(
    path.join(root, 'ops', '0000000000000001.operation.json'),
    JSON.stringify({ ...log, id: 'changed' }),
  );
  await expect(store.load()).rejects.toMatchObject({ code: 'invalid_history', path: 'logs.0' });
});
it('keeps the four published schemas synchronized with the runtime', async () => {
  for (const [name, schema] of Object.entries({
    changeset: changeSetSchema,
    query: querySchema,
    catalog: catalogSchema,
    'operation-log': operationLogSchema,
  })) {
    const text = await readFile(
      new URL(`../docs/schemas/${name}.schema.json`, import.meta.url),
      'utf8',
    );
    expect(JSON.parse(text)).toEqual(schema());
  }
});
