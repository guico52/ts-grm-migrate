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
        '--app-version',
        '2026.12',
        '--artifact',
        'b'.repeat(64),
        '--target',
        'memory',
        ...args,
      );
    const first = generate('a');
    expect(first).toMatchObject({ ok: true, changed: true });
    expect(first.migrationId).toMatch(/create_table/i);
    expect(cli('a', 'central-history').history[0]).toMatchObject({
      business: '2026.12',
      artifact: 'b'.repeat(64),
      source: 'a'.repeat(40),
    });
    expect(generate('b').baseline).toEqual(first.baseline);
    expect(generate('a').diagnostic).toBe('central_invalid');
    expect(cli('a', 'central-check', '--baseline', first.baseline).ok).toBe(true);
    await model('name=prop.str(30);age=prop.i32().nullable();');
    expect(cli('a', 'central-check', '--baseline', first.baseline)).toMatchObject({
      ok: false,
      changes: [{ kind: 'ALTER_TABLE', columns: [{ kind: 'ADD_COLUMN', name: 'AGE' }] }],
      review: { requiresReview: true },
    });
    const review = generate('a', first.baseline);
    expect(review).toMatchObject({ ok: false, changed: true });
    expect(await readdir(path.join(root, 'a'))).toHaveLength(1);
    const approved = generate('a', first.baseline, '--accept-risk', review.digest);
    expect(approved.ok).toBe(true);
    expect(generate('a', approved.baseline).changed).toBe(false);
    const proof = path.join(root, 'a', `${approved.migrationId}.tgm`, 'source.json');
    expect(JSON.parse(await readFile(proof, 'utf8')).baseline).toBe(first.baseline);
    const { runCentralQueue } = await import('../src/publisher');
    const { mkdir } = await import('node:fs/promises');
    let head = { source: 'a'.repeat(40), baseline: first.baseline };
    await runCentralQueue({
      lockPath: path.join(root, 'publish.lock'),
      head: async () => head,
      prepare: async () => ({ directory: path.dirname(proof), digest: approved.digest }),
      commit: async (base, payload) => {
        expect(base).toEqual(head);
        const dest = path.join(root, 'b', `${payload.id}.tgm`);
        await mkdir(dest);
        await writeFile(path.join(dest, 'migration.sql'), payload.sql);
        await writeFile(path.join(dest, 'snapshot.json'), payload.snapshot);
        await writeFile(path.join(dest, 'source.json'), payload.provenance);
        head = { source: 'b'.repeat(40), baseline: approved.baseline };
        return head.source;
      },
      build: async () => {
        expect(cli('b', 'central-check', '--baseline', head.baseline).ok).toBe(true);
        await writeFile(
          path.join(root, 'pulled.mjs'),
          "import config from './b.mjs';export default {...config,database:{file:'local.db'}}",
        );
        expect(cli('pulled', 'deploy').applied).toHaveLength(2);
        expect(cli('pulled', 'deploy').applied).toEqual([]);
        expect(cli('pulled', 'reconcile').ok).toBe(true);
      },
    });
    await writeFile(proof, '{}');
    expect(generate('a', approved.baseline).diagnostic).toBe('central_invalid');
    await model("['n'+process.pid]=prop.i32();");
    expect(generate('b', approved.baseline).diagnostic).toBe('central_invalid');
    expect(await readdir(path.join(root, 'b'))).toHaveLength(2);
    expect(await readdir(root)).not.toContain('untouched.db');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});

it('serializes workers, discards stale work, retries conditional updates and builds the published revision', async () => {
  const { runCentralQueue } = await import('../src/publisher');
  const { createHash } = await import('node:crypto');
  const { mkdir } = await import('node:fs/promises');
  const root = await mkdtemp(path.resolve('.tgm-queue-'));
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const builds: string[] = [];
  let source = 'a'.repeat(40),
    attempt = 0,
    published = false;
  try {
    const queue = {
      lockPath: path.join(root, 'queue.lock'),
      head: async () => ({ source, baseline: 'root' }),
      prepare: async (base: { source: string }) => {
        if (published) return null;
        const sql = 'create table t(n int);';
        const body = { id: '001', dialect: 'sqlite' };
        const digest = hash(JSON.stringify(body));
        const proof = { version: 1, ...base, ...body, sql: hash(sql), checkpoint: digest };
        const directory = path.join(root, String(++attempt));
        await mkdir(directory);
        await writeFile(path.join(directory, 'source.json'), `${JSON.stringify(proof, null, 2)}\n`);
        await writeFile(
          path.join(directory, 'snapshot.json'),
          `${JSON.stringify({ ...body, digest }, null, 2)}\n`,
        );
        await writeFile(path.join(directory, 'migration.sql'), sql);
        if (attempt === 1) source = 'b'.repeat(40);
        return { directory, digest: hash(JSON.stringify(proof)) };
      },
      commit: async (base: { source: string }, payload: { sql: string }) => {
        expect(base.source).toBe(source);
        expect(payload.sql).toContain('create table');
        if (attempt === 2) {
          source = 'c'.repeat(40);
          return null;
        }
        published = true;
        source = 'd'.repeat(40);
        return source;
      },
      build: async (id: string) => {
        builds.push(id);
      },
    };
    const results = await Promise.all([runCentralQueue(queue), runCentralQueue(queue)]);
    expect(results.map((r) => r.attempts).sort()).toEqual([1, 3]);
    expect(builds).toEqual([source, source]);
    await expect(
      runCentralQueue({
        ...queue,
        retries: 0,
        prepare: async () => {
          source = 'e'.repeat(40);
          return null;
        },
      }),
    ).rejects.toThrow();
    await expect(
      runCentralQueue({
        ...queue,
        prepare: async () => ({ directory: path.join(root, '3'), digest: 'f'.repeat(64) }),
      }),
    ).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
it('blocks dependents while unrelated database modules still generate', async () => {
  const { runModules, developerConfig } = await import('../src/modules');
  const result = await runModules(
    [
      { id: 'b', cwd: 'tests', dependsOn: ['a'] },
      { id: 'a', cwd: 'src' },
      { id: 'c', cwd: 'scripts' },
    ],
    async (_, id) => {
      if (id === 'a') throw Error('secret');
      return true;
    },
  );
  expect(result).toEqual({ a: 'failed', b: 'blocked', c: 'ok' });
  const config = {
    dialect: 'sqlite' as const,
    database: { file: 'shared.db' },
    models: ['model.ts'],
  };
  expect(developerConfig(config, 'alice').database.file).not.toBe(
    developerConfig(config, 'bob').database.file,
  );
});
it('generates isolated module histories even when a sibling configuration fails', async () => {
  const { generateModules } = await import('../src/modules');
  const { mkdir } = await import('node:fs/promises');
  const root = await mkdtemp(path.resolve('.tgm-modules-'));
  try {
    const targets = ['bad', 'dependent', 'first', 'second'].map((id) => ({
      id,
      cwd: path.join(root, id),
      dependsOn: id === 'dependent' ? ['bad'] : id === 'second' ? ['first'] : [],
    }));
    for (const { cwd, id } of targets) {
      await mkdir(cwd);
      if (id === 'bad') continue;
      await writeFile(
        path.join(cwd, 'ts-grm-migrate.config.mjs'),
        "export default {dialect:'sqlite',models:['./model.mjs'],database:{file:'local.db'},migrationsDir:'history'}",
      );
      await writeFile(
        path.join(cwd, 'model.mjs'),
        "import {model,prop} from '@ts-grm/core'; export const Item=model('Item','id',class{id=prop.i32()})",
      );
    }
    expect(await generateModules(targets)).toEqual({
      bad: 'failed',
      dependent: 'blocked',
      first: 'ok',
      second: 'ok',
    });
    for (const id of ['first', 'second'])
      expect(await readdir(path.join(root, id, 'history'))).toHaveLength(1);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  }
});
