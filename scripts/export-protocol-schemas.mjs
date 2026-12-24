import { mkdir, writeFile } from 'node:fs/promises';
import {
  catalogSchema,
  changeSetSchema,
  operationLogSchema,
  querySchema,
} from 'ts-grm-migrate/protocol';

const directory = new URL('../docs/schemas/', import.meta.url);
await mkdir(directory, { recursive: true });
for (const [name, schema] of Object.entries({
  changeset: changeSetSchema(),
  query: querySchema(),
  catalog: catalogSchema(),
  'operation-log': operationLogSchema(),
})) {
  await writeFile(
    new URL(`${name}.schema.json`, directory),
    `${JSON.stringify(schema, null, 2)}\n`,
    'utf8',
  );
}
