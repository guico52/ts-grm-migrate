import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DiagnosticError, diagnostic } from './diagnostics/error.js';
import { acquireProcessLock } from './lock.js';
import { checksumOf } from './store.js';

export type Metrics = {
  durationMs: number;
  lockWaitMs: number;
  batches: number;
  migrations: number;
  failures: number;
};
type Operation = 'deploy' | 'data' | 'rollback' | 'bundle' | 'fleet';
const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
type Entry = Metrics & {
  run: string;
  time: number;
  operation: Operation;
  state: 'started' | 'verified' | 'succeeded' | 'failed';
  plan: string | null;
  artifact: string | null;
  approved: boolean;
};
const invalid = () => diagnostic('audit_invalid');
async function load(file: string, allowMissing = false) {
  let body: string;
  try {
    body = await readFile(file, 'utf8');
  } catch (e) {
    if (allowMissing && (e as NodeJS.ErrnoException).code === 'ENOENT') body = '';
    else throw invalid();
  }
  if (body && !body.endsWith('\n')) throw invalid();
  const records: Entry[] = [];
  let head = '0'.repeat(64);
  for (const line of body.split('\n').slice(0, -1)) {
    const { previous, entry: e, hash } = JSON.parse(line);
    if (
      previous !== head ||
      hash !== checksumOf(JSON.stringify({ previous, entry: e })) ||
      !/^[a-f0-9-]{36}$/.test(e.run) ||
      typeof e.run !== 'string' ||
      !['deploy', 'data', 'rollback', 'bundle', 'fleet'].includes(e.operation) ||
      !['started', 'verified', 'succeeded', 'failed'].includes(e.state) ||
      typeof e.approved !== 'boolean' ||
      (e.plan !== null && !digest(e.plan)) ||
      (e.artifact !== null && !digest(e.artifact)) ||
      ![e.time, e.durationMs, e.lockWaitMs, e.batches, e.migrations, e.failures].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      Object.keys(e).length !== 12 ||
      JSON.stringify({ previous, entry: e, hash }) !== line
    )
      throw invalid();
    records.push(e);
    head = hash;
  }
  return { records, head };
}
export async function audit(file: string, anchor: unknown) {
  try {
    const result = await load(file);
    if (!result.records.length || (anchor !== undefined && anchor !== result.head)) throw invalid();
    return result;
  } catch {
    throw invalid();
  }
}
async function append(file: string, entry: Entry) {
  try {
    for (let i = 0; ; i++) {
      const lock = await acquireProcessLock(`${file}.lock`).catch(async (e) => {
        if (!(e instanceof DiagnosticError) || e.key !== 'lock_busy' || i >= 100) throw e;
        await delay(25);
        return undefined;
      });
      if (!lock) continue;
      try {
        const { head: previous } = await load(file, true);
        const hash = checksumOf(JSON.stringify({ previous, entry }));
        await appendFile(file, `${JSON.stringify({ previous, entry, hash })}\n`, {
          mode: 0o600,
          flush: true,
        });
        return;
      } finally {
        await lock.release();
      }
    }
  } catch {
    throw invalid();
  }
}
export function telemetry(cwd: string, artifact: string | null = null) {
  const metrics: Metrics = { durationMs: 0, lockWaitMs: 0, batches: 0, migrations: 0, failures: 0 };
  const file = process.env.TGM_AUDIT_FILE;
  const run = randomUUID();
  let plan: string | null = null,
    approved = false,
    operation: Operation;
  const record = async (state: Entry['state']) => {
    if (file)
      await append(path.resolve(cwd, file), {
        run,
        time: Date.now(),
        operation,
        state,
        plan,
        artifact,
        approved,
        ...metrics,
      });
  };
  return {
    metrics,
    async verified(hash: string, accepted: boolean) {
      if (!digest(hash)) throw invalid();
      plan = hash;
      approved = accepted;
      await record('verified');
    },
    async track<T>(name: Operation, fn: () => Promise<T>, failed: (v: T) => boolean = () => false) {
      operation = name;
      const start = performance.now();
      await record('started');
      try {
        const value = await fn();
        metrics.failures = Number(failed(value));
        return value;
      } catch (error) {
        metrics.failures = 1;
        throw error;
      } finally {
        metrics.durationMs = Math.round(performance.now() - start);
        await record(metrics.failures ? 'failed' : 'succeeded');
      }
    },
  };
}
