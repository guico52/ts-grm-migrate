import { createRequire } from 'node:module';
import * as core from '@ts-grm/core';
import { expect, it } from 'vitest';
import { installRenameFrom } from '../src/vendor/rename-patches';

it('preserves field provenance across immutable scalar chains and module systems', () => {
  for (const peer of [core, createRequire(import.meta.url)('@ts-grm/core') as typeof core]) {
    installRenameFrom(peer);
    const original = peer.prop.str(50);
    const named = original.renameFrom('oldName').nullable();
    const marker = Symbol.for('ts-grm-migrate.renameFrom.v1');
    const read = (v: object) => Reflect.get(Reflect.get(v, '__data'), marker);
    expect(read(original)).toBeUndefined();
    expect(read(named)).toBe('oldName');
    expect(named).toBeInstanceOf(original.constructor);
    expect(read(peer.prop.i64().renameFrom({ column: 'OLD' }).asString().nullable())).toEqual({
      column: 'OLD',
    });
    expect(read(peer.prop.i32().nullable().renameFrom('old'))).toBe('old');
    expect(() => named.renameFrom('again')).toThrow();
    expect(() => original.renameFrom(' ')).toThrow();
  }
  expect(() => installRenameFrom({ __ScalarProp: { prototype: { renameFrom() {} } } })).toThrow(
    /Conflicting/,
  );
});
