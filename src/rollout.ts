import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { fleet } from './fleet.js';
import { acquireProcessLock } from './lock.js';

export interface RolloutGroup {
  version: string;
  config: MigrateConfig;
  plan: string;
  acceptRisk?: string;
  names: string[];
}
export async function rollout(
  groups: RolloutGroup[],
  opts: {
    journal: string;
    cwd: string;
    batchSize: number;
    maxFailures: number;
    healthy: (names: readonly string[], version: string) => Promise<boolean>;
    retry?: boolean;
  },
) {
  const { cwd, batchSize, maxFailures } = opts;
  const ids = new Set<string>();
  const batches: { group: RolloutGroup; names: string[] }[] = [];
  const hash = createHash('sha256');
  if (!groups.length || ![batchSize, maxFailures].every((n) => Number.isSafeInteger(n) && n > 0))
    throw diagnostic('rollout_invalid');
  for (const group of groups) {
    const { config, names, version } = group;
    if (!version || !names.length) throw diagnostic('rollout_invalid');
    hash.update(await readFile(path.resolve(cwd, group.plan)));
    hash.update(
      JSON.stringify([
        cwd,
        batchSize,
        maxFailures,
        version,
        config.dialect,
        config.migrationsDir,
        config.project,
        group.acceptRisk,
      ]),
    );
    const sets = new Map<string, string[]>();
    for (const name of names) {
      const tenant = config.tenants?.[name];
      if (!tenant || ids.has(name) || !/^\w[\w-]{0,63}$/.test(name))
        throw diagnostic('rollout_invalid');
      ids.add(name);
      const schema = tenant.schema ?? config.schema ?? '';
      hash.update(JSON.stringify([name, schema, tenant.database]));
      const set = sets.get(schema) ?? [];
      set.push(name);
      sets.set(schema, set);
    }
    for (const set of sets.values())
      for (let i = 0; i < set.length; i += batchSize)
        batches.push({ group, names: set.slice(i, i + batchSize) });
  }
  const digest = hash.digest('hex');
  const file = path.resolve(cwd, opts.journal);
  const lock = await acquireProcessLock(`${file}.lock`);
  try {
    const prior = await readFile(file, 'utf8').catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return undefined;
    });
    const state = new Map<string, string>();
    if (prior !== undefined) {
      const data = JSON.parse(prior);
      if (data.digest !== digest) throw diagnostic('rollout_invalid');
      for (const [name, status] of data.results) {
        if (state.has(name) || !ids.has(name) || !['ok', 'running', 'failed'].includes(status))
          throw diagnostic('rollout_invalid');
        state.set(name, status);
      }
      if (opts.retry !== true && [...state.values()].some((s) => s !== 'ok'))
        throw diagnostic('rollout_retry');
    }
    async function save() {
      const tmp = `${file}.${randomUUID()}`;
      await writeFile(tmp, JSON.stringify({ digest, results: [...state] }), {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(tmp, file);
    }
    let failures = 0;
    for (const { group, names } of batches) {
      const good: string[] = [];
      for (const name of names) {
        if (failures >= maxFailures) break;
        const previous = state.get(name);
        state.set(name, 'running');
        await save();
        const flags = new Map([['tenants', name]]);
        const probe = previous ? (await fleet(group.config, cwd, flags)).results[0] : undefined;
        if (previous !== 'ok' && (!probe || probe.pending)) {
          flags.set('require-plan', group.plan);
          if (group.acceptRisk) flags.set('accept-risk', group.acceptRisk);
        }
        const result =
          probe && !flags.has('require-plan')
            ? probe
            : (await fleet(group.config, cwd, flags)).results[0]!;
        if (result.status === 'ok' && result.pending === 0) good.push(name);
        else {
          state.set(name, 'failed');
          failures++;
          await save();
        }
      }
      const healthy = !good.length || (await opts.healthy([...good], group.version)) === true;
      for (const name of good) state.set(name, healthy ? 'ok' : 'failed');
      await save();
      if (!healthy || failures >= maxFailures) break;
    }
    return { digest, results: [...state], retry: [...ids].filter((n) => state.get(n) !== 'ok') };
  } finally {
    await lock.release();
  }
}
