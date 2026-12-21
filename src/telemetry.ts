import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DiagnosticError, diagnostic } from './diagnostics/error.js';
import { isConfirmedRollback } from './executor.js';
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
const outcomes = ['failed', 'partial', 'unknown', 'waiting_data', 'waiting_approval'] as const;
type Outcome = (typeof outcomes)[number];
type Entry = Metrics & {
  actor?: string | null;
  target?: string | null;
  approver?: string | null;
  outcome?: Outcome | null;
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
  const open = new Map<string, Operation>();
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
      !(
        (Object.keys(e).length === 12 &&
          ['actor', 'target', 'approver', 'outcome'].every((k) => !(k in e))) ||
        (Object.keys(e).length === 16 &&
          [e.actor, e.target, e.approver].every((x) => x === null || digest(x)) &&
          (e.state === 'failed' ? outcomes.includes(e.outcome) : e.outcome === null))
      ) ||
      (e.state === 'started' ? open.has(e.run) : open.get(e.run) !== e.operation) ||
      JSON.stringify({ previous, entry: e, hash }) !== line
    )
      throw invalid();
    if (e.state === 'started') open.set(e.run, e.operation);
    if (e.state === 'succeeded' || e.state === 'failed') open.delete(e.run);
    records.push(e);
    head = hash;
  }
  return { records, head, incomplete: [...open.keys()] };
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
export type AuditSink = (event: Readonly<Entry>) => Promise<void>;
export function telemetry(
  cwd: string,
  artifact: string | null = null,
  sink?: AuditSink,
  tenant?: string,
) {
  const actor = process.env.TGM_AUDIT_ACTOR;
  const target = process.env.TGM_AUDIT_TARGET;
  let approver: string | null = null;
  let outcome: Outcome | null = null;
  const metrics: Metrics = { durationMs: 0, lockWaitMs: 0, batches: 0, migrations: 0, failures: 0 };
  const file = process.env.TGM_AUDIT_FILE;
  const run = randomUUID();
  let plan: string | null = null,
    approved = false,
    operation: Operation;
  const record = async (state: Entry['state']) => {
    if (!file && !sink) return;
    const entry: Entry = {
      actor: actor ? checksumOf(actor) : null,
      target: target || tenant ? checksumOf(JSON.stringify([target, tenant])) : null,
      approver,
      outcome,
      run,
      time: Date.now(),
      operation,
      state,
      plan,
      artifact,
      approved,
      ...metrics,
    };
    if (file) await append(path.resolve(cwd, file), entry);
    if (sink)
      try {
        await sink(Object.freeze(entry));
      } catch {
        throw invalid();
      }
  };
  return {
    metrics,
    async signed(hash: string, actor: string) {
      approver = checksumOf(actor);
      plan = hash;
      approved = true;
      await record('verified');
    },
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
        if (metrics.failures)
          outcome = metrics.migrations || metrics.batches ? 'partial' : 'failed';
        return value;
      } catch (error) {
        metrics.failures = 1;
        const key = error instanceof DiagnosticError ? error.key : undefined;
        if (key === 'data_required') outcome = 'waiting_data';
        else if (key === 'approval_invalid' || key === 'plan_changed' || key === 'plan_risk')
          outcome = 'waiting_approval';
        else if (
          !(error instanceof DiagnosticError) ||
          key === 'migrator_6' ||
          (key === 'migrator_8' && !isConfirmedRollback(error.cause))
        )
          outcome = 'unknown';
        else outcome = metrics.migrations || metrics.batches ? 'partial' : 'failed';
        throw error;
      } finally {
        metrics.durationMs = Math.round(performance.now() - start);
        await record(metrics.failures ? 'failed' : 'succeeded');
      }
    },
  };
}

// Prometheus text exposition, one bounded series per operation and metric.
// @see https://prometheus.io/docs/instrumenting/exposition_formats/
export function prometheusSink(
  send: (text: string) => Promise<void>,
  onFailure?: () => void,
): AuditSink {
  return async (event) => {
    if (!['succeeded', 'failed'].includes(event.state)) return;
    if (!['deploy', 'fleet', 'data', 'rollback', 'bundle'].includes(event.operation))
      throw invalid();
    const samples = [
      ['duration_seconds', event.durationMs / 1000],
      ['lock_wait_seconds', event.lockWaitMs / 1000],
      ['batches', event.batches],
      ['migrations', event.migrations],
      ['failures', event.failures],
    ] as const;
    if (samples.some(([, v]) => !Number.isFinite(v) || v < 0)) throw invalid();
    const body = samples
      .map(
        ([key, value]) =>
          `# TYPE tgm_last_${key} gauge\ntgm_last_${key}{operation="${event.operation}"} ${value}\n`,
      )
      .join('');
    try {
      await send(body);
    } catch {
      onFailure?.();
    }
  };
}
