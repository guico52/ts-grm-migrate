import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';

it('converges independent central builds and refuses stale, rewritten and non-deterministic histories', async () => {
  const root = await mkdtemp(path.resolve('.tgm-central-'));
  try {
    const cli = (dir: string, ...args: string[]) => {
      const result = spawnSync(
        process.execPath,
        [path.resolve('dist/bin.mjs'), ...args, '--config', `${dir}.mjs`, '--json'],
        { cwd: root, encoding: 'utf8' },
      );
      return JSON.parse(result.stdout);
    };
    for (const dir of ['a', 'b'])
      await writeFile(
        path.join(root, `${dir}.mjs`),
        `export default {dialect:'sqlite',models:['./model.mjs'],database:{file:'untouched.db'},migrationsDir:'${dir}'}`,
      );
    const model = async (field: string) =>
      writeFile(
        path.join(root, 'model.mjs'),
        `import {model,prop} from '@ts-grm/core';export const T=model('Item','id',class{id=prop.i32();${field}})`,
      );
    await model('name=prop.str(30);');
    const generate = (dir: string, baseline = 'root', ...args: string[]) =>
      cli(
        dir,
        'central',
        '--baseline',
        baseline,
        '--source',
        'a'.repeat(40),
        '--target',
        'memory',
        ...args,
      );
    const first = generate('a');
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(generate('b').baseline).toEqual(first.baseline);
    expect(generate('a').diagnostic).toBe('central_invalid');
    expect(cli('a', 'central-check', '--baseline', first.baseline).ok).toBe(true);
    await model('name=prop.str(30);age=prop.i32().nullable();');
    expect(cli('a', 'central-check', '--baseline', first.baseline).ok).toBe(false);
    const review = generate('a', first.baseline);
    expect(review).toMatchObject({ ok: false, changed: true });
    expect(await readdir(path.join(root, 'a'))).toHaveLength(1);
    const approved = generate('a', first.baseline, '--accept-risk', review.digest);
    expect(approved.ok).toBe(true);
    expect(generate('a', approved.baseline).changed).toBe(false);
    const proof = path.join(root, 'a', `${approved.migrationId}.tgm`, 'source.json');
    expect(JSON.parse(await readFile(proof, 'utf8')).baseline).toBe(first.baseline);
    await writeFile(proof, '{}');
    expect(generate('a', approved.baseline).diagnostic).toBe('central_invalid');
    await model("['n'+process.pid]=prop.i32();");
    expect(generate('b', first.baseline).diagnostic).toBe('central_invalid');
    expect(await readdir(path.join(root, 'b'))).toHaveLength(1);
    expect(await readdir(root)).not.toContain('untouched.db');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
