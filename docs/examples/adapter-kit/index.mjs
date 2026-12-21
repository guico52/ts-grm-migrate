import assert from 'node:assert/strict';
import { checkAdapter, fromSnapshot, SchemaDiffer } from 'ts-grm-migrate/ddl';
export function contract(extension, fixtures) {
  assert.equal(extension.version, 1);
  assert.ok(fixtures.length);
  for (const { input, generator, invalid } of fixtures) {
    const first = checkAdapter(extension.adapter, input, generator);
    assert.deepEqual(
      new SchemaDiffer(first.dialect).diff(first.schema, fromSnapshot(first.snapshot)).changes,
      [],
    );
    assert.throws(() => checkAdapter({ ...extension.adapter, version: 2 }, input, generator));
    assert.throws(() => checkAdapter(extension.adapter, invalid, generator));
  }
}
