import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeModels } from '../src/model-merge';

const fault = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      if (fault.fail && String(args[1]).endsWith('B.mts')) throw Error('injected write failure');
      return fs.rename(...args);
    },
  };
});
it('restores earlier files after a publish failure and ignores comments when checking references', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tgm-merge-'));
  const publish = (field: string) =>
    writeModels(
      root,
      `export const A=model('A','id',class {id=prop.i32(); /* prop.m2o(Missing) */ ${field}},m=>m.table('A'));
 export const B=model('B','id',class {id=prop.i32();rel=prop.m2o( A ); ${field}},m=>m.table('B'));`,
      true,
      true,
      () => {},
    );
  try {
    await publish('');
    const read = () =>
      Promise.all(['A', 'B'].map((n) => readFile(path.join(root, `${n}.mts`), 'utf8')));
    const before = await read();
    expect(before[1]).toContain('import { A }');
    await expect(
      publish("x=prop.str().renameFrom({column:'OLD'});y=prop.str().renameFrom({column:'OLD'});"),
    ).rejects.toThrow();
    fault.fail = true;
    await expect(publish('x=prop.i32();')).rejects.toThrow('injected');
    expect(await read()).toEqual(before);
    fault.fail = false;
    expect(await publish('x=prop.i32();')).toHaveLength(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
