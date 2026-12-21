import { createRequire } from 'node:module';
import { type __NullityType, __ScalarProp } from '@ts-grm/core';
import { diagnostic } from '../diagnostics/error.js';

export type RenameSource = string | { readonly column: string };

declare module '@ts-grm/core' {
  interface __ScalarProp<
    // biome-ignore lint/correctness/noUnusedVariables: match the upstream declaration merge
    T,
    // biome-ignore lint/correctness/noUnusedVariables: match the upstream declaration merge
    TNullity extends __NullityType = 'NONNULL',
    // biome-ignore lint/correctness/noUnusedVariables: match the upstream declaration merge
    TCustomized extends boolean = false,
  > {
    renameFrom(source: RenameSource): this;
  }
}

const marker = Symbol.for('ts-grm-migrate.renameFrom.v1');
function renameFrom(this: { __data: Record<PropertyKey, unknown> }, source: RenameSource) {
  const value = typeof source === 'string' ? source : source?.column;
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.includes('\0') ||
    !this.__data ||
    marker in this.__data
  )
    throw diagnostic('rename_invalid');
  const data = {
    ...this.__data,
    [marker]: typeof source === 'string' ? source : Object.freeze({ column: value }),
  };
  return Reflect.construct(this.constructor, [data]);
}
Object.defineProperty(renameFrom, marker, { value: true });

/** Also accepts another installed copy of the peer. Never replace a native implementation. */
export function installRenameFrom(core: { __ScalarProp: { prototype: object } }) {
  const prototype = core.__ScalarProp.prototype;
  if ('renameFrom' in prototype) {
    const method = prototype.renameFrom;
    if (typeof method === 'function' && marker in method) return;
    throw diagnostic('rename_conflict');
  }
  Object.defineProperty(prototype, 'renameFrom', { value: renameFrom });
}
installRenameFrom({ __ScalarProp });
installRenameFrom(createRequire(import.meta.url)('@ts-grm/core'));
