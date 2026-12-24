import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileHistory } from 'ts-grm-migrate/compiler';
import { FileOperationStore } from 'ts-grm-migrate/operation-store';
import { applyChangeSet, operationLog, queryCatalog, replayHistory } from 'ts-grm-migrate/protocol';

const read = (name) => readFile(new URL(`orders.${name}.json`, import.meta.url), 'utf8');
const directory = await mkdtemp(join(tmpdir(), 'orders-history-'));
try {
  const store = new FileOperationStore(directory);
  let { catalog } = await store.load();
  for (const name of ['changeset', 'rename', 'reuse']) {
    const result = applyChangeSet(catalog, await read(name));
    const { catalog: next } = await store.append(operationLog(catalog, result));
    console.log(
      `v${next.revision}  ${result.changeset.id}  ${result.operations.length} atomic operations`,
    );
    catalog = next;
  }
  const { logs } = await new FileOperationStore(directory).load();
  const original = replayHistory(logs, 1).objects.find((o) => o.name === 'user_id');
  const latest = replayHistory(logs);
  console.log('Original column now named', latest.objects.find((o) => o.id === original.id).name);
  console.log('References', queryCatalog(latest, await read('dependencies')).items);
  const pending = compileHistory(logs, 'postgres', { fromRevision: 1 });
  for (const plan of pending.plans) {
    console.log(`v${plan.revision}  ${plan.transaction}  ${plan.status}`);
    for (const statement of plan.statements) console.log(statement);
  }
} finally {
  await rm(directory, { force: true, recursive: true, maxRetries: 4 });
}
