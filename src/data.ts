import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DiagnosticError, diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { isConfirmedRollback, type SqlExecutor } from './executor.js';
import type { SqlQueryable } from './sql.js';
import { checksumOf } from './store.js';

export type DataBatch = (connection: SqlQueryable, cursor: number) => Promise<number | null>;
export type CursorKey = readonly (number | string)[];
export type KeyBatch = (
  connection: SqlQueryable,
  key: CursorKey | null,
) => Promise<CursorKey | null>;
function validateKey(key: CursorKey, previous: CursorKey | null, custom = false) {
  if (
    !Array.isArray(key) ||
    !key.length ||
    key.some((v) => typeof v !== 'string' && !Number.isSafeInteger(v)) ||
    JSON.stringify(key).length > 900
  )
    throw diagnostic('data_invalid');
  if (!previous) return;
  if (previous.length !== key.length || key.some((v, i) => typeof v !== typeof previous[i]))
    throw diagnostic('data_invalid');
  const i = key.findIndex((v, i) => v !== previous[i]);
  if (i < 0 || (!custom && key[i]! <= previous[i]!)) throw diagnostic('data_invalid');
}
export type DataJob = ({ keyed: true; batch: KeyBatch } | { keyed?: false; batch: DataBatch }) & {
  control?: 'pause' | 'resume' | 'cancel';
  signal?: AbortSignal;
  ordered?: (db: SqlQueryable, previous: CursorKey, next: CursorKey) => Promise<boolean>;
  verify?: (db: SqlQueryable) => Promise<boolean>;
  delay?: (durationMs: number, batches: number) => number;
  delayMs?: number;
  id: string;
  digest: string;
  limit: number;
};
export const progressSQL =
  'create table tgm_progress(job_id varchar(80) not null primary key,digest varchar(64) not null,position_value decimal(18,0) not null,finished int not null);';

async function inputTree(root: string, relative = ''): Promise<string> {
  const file = path.join(root, relative);
  const info = await lstat(file);
  if (info.isFile())
    return createHash('sha256')
      .update(await readFile(file))
      .digest('hex');
  if (!info.isDirectory()) throw diagnostic('data_invalid');
  const entries = [];
  for (const name of (await readdir(file)).sort()) {
    entries.push([name, await inputTree(root, path.join(relative, name))]);
  }
  return checksumOf(JSON.stringify(entries));
}

export async function dataInputs(cwd: string, flags: ReadonlyMap<string, true | string>) {
  const id = flags.get('id'),
    script = flags.get('script'),
    lock = flags.get('lockfile'),
    limit = Number(flags.get('batches') ?? 1);
  if (
    typeof id !== 'string' ||
    !/^\w[\w-]{0,79}$/.test(id) ||
    typeof script !== 'string' ||
    !/\.m?ts$/.test(script) ||
    typeof lock !== 'string' ||
    !lock.trim() ||
    flags.get('batches') === true ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw diagnostic('data_invalid');
  const keyed = flags.has('keys');
  const delayMs = Number(flags.get('delay-ms') ?? 0);
  if (
    flags.get('delay-ms') === true ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > 60000
  )
    throw diagnostic('data_invalid');
  const file = path.resolve(cwd, script);
  const inputs = flags.get('inputs');
  if (inputs !== undefined && (typeof inputs !== 'string' || !inputs.trim()))
    throw diagnostic('data_invalid');
  const fingerprint = async () =>
    checksumOf(
      JSON.stringify([
        ...(keyed ? ['keys-v1'] : []),
        await readFile(file, 'utf8'),
        await readFile(path.resolve(cwd, lock), 'utf8'),
        ...(inputs ? [await inputTree(path.resolve(cwd, inputs))] : []),
      ]),
    );
  const digest = await fingerprint();
  if (flags.has('digest') && flags.get('digest') !== digest) throw diagnostic('data_changed');
  return { file, id, limit, digest, fingerprint, keyed, delayMs };
}

export async function loadDataJob(
  cwd: string,
  flags: ReadonlyMap<string, true | string>,
): Promise<DataJob> {
  const { file, id, limit, digest, fingerprint, keyed, delayMs } = await dataInputs(cwd, flags);
  const { default: batch } = await import(`${pathToFileURL(file).href}?sha=${digest}`);
  if (typeof batch !== 'function' || digest !== (await fingerprint()))
    throw diagnostic('data_invalid');
  return { id, digest, batch, limit, keyed, delayMs };
}

function parameter(dialect: DialectName, n: number) {
  return dialect === 'postgres'
    ? `$${n}`
    : dialect === 'mssql'
      ? `@p${n}`
      : dialect === 'oracle'
        ? `:${n}`
        : '?';
}

// Only registered for disposable databases after their empty schema has been checked.
export const replayRequirements = new WeakMap<SqlQueryable, Set<string>>();
export async function requireData(
  db: SqlQueryable,
  dialect: DialectName,
  job: { id: string; digest: string },
) {
  const result = await db
    .query(
      `select job_id,digest,finished from tgm_progress where job_id=${parameter(dialect, 1)}`,
      [job.id],
    )
    .catch((error: unknown) => {
      const e = error as {
        code?: string;
        number?: number;
        errorNum?: number;
        message?: string;
      } | null;
      if (
        (dialect === 'sqlite' &&
          e?.code === 'SQLITE_ERROR' &&
          e.message === 'no such table: tgm_progress') ||
        (dialect === 'postgres' && e?.code === '42P01') ||
        (dialect === 'mysql' && e?.code === 'ER_NO_SUCH_TABLE') ||
        (dialect === 'mssql' && e?.number === 208) ||
        (dialect === 'oracle' && e?.errorNum === 942)
      )
        return null;
      throw error;
    });
  const row = result?.rows[0];
  if (
    !row ||
    result?.rows.length !== 1 ||
    (row.job_id ?? row.JOB_ID) !== job.id ||
    (row.digest ?? row.DIGEST) !== job.digest ||
    Number(row.finished ?? row.FINISHED) !== 1
  )
    throw diagnostic('data_required', job.id);
}

export async function runBatches(
  db: SqlExecutor,
  dialect: DialectName,
  job: DataJob,
  metrics?: import('./telemetry.js').Metrics,
) {
  const { id, digest, limit } = job;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !/^\w[\w-]{0,79}$/.test(id) ||
    !/^[0-9a-f]{64}$/.test(digest)
  )
    throw diagnostic('data_invalid');
  const param = (n: number) => parameter(dialect, n);
  let batches = 0,
    done = false,
    cursor = 0;
  let key: CursorKey | null = null;
  const { keyed, batch } = job;
  const keyColumn = keyed ? ',position_key' : '';
  let stopped: 'paused' | 'cancelled' | undefined;
  if (job.control !== undefined && !['pause', 'resume', 'cancel'].includes(job.control))
    throw diagnostic('data_invalid');
  while (!done && batches < limit && !stopped) {
    const started = performance.now();
    const work = async (tx: SqlQueryable) => {
      const { rows } = await tx.query(
        `select job_id, digest, position_value, finished${keyColumn} from tgm_progress where job_id=${param(1)}`,
        [id],
      );
      const row = rows[0];
      if (row) {
        if (
          rows.length !== 1 ||
          (row.job_id ?? row.JOB_ID) !== id ||
          ![0, 1, 2, 3].includes(Number(row.finished ?? row.FINISHED))
        )
          throw diagnostic('data_invalid');
        if ((row.digest ?? row.DIGEST) !== digest) throw diagnostic('data_changed');
        cursor = Number(row.position_value ?? row.POSITION_VALUE);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw diagnostic('data_invalid');
        if (keyed) {
          const stored = row.position_key ?? row.POSITION_KEY;
          key = stored == null ? null : JSON.parse(String(stored));
          if (key !== null) validateKey(key, null);
          else if (cursor !== 0) throw diagnostic('data_invalid');
        }
        if (Number(row.finished ?? row.FINISHED) === 1) {
          done = true;
          return;
        }
      }
      const state = Number(row?.finished ?? row?.FINISHED ?? 0);
      if (
        state === 3 ||
        job.control === 'cancel' ||
        job.control === 'pause' ||
        (state === 2 && job.control !== 'resume') ||
        job.signal?.aborted
      ) {
        stopped = state === 3 || job.control === 'cancel' ? 'cancelled' : 'paused';
        const status = stopped === 'paused' ? 2 : 3;
        if (row)
          await tx.query(`update tgm_progress set finished=${status} where job_id=${param(1)}`, [
            id,
          ]);
        else
          await tx.query(
            `insert into tgm_progress(job_id,digest,position_value,finished) values(${param(1)},${param(2)},0,${status})`,
            [id, digest],
          );
        return;
      }
      const nextKey = keyed ? await batch(tx, key) : null;
      if (nextKey !== null) {
        validateKey(nextKey, key, !!job.ordered);
        if (key && job.ordered && (await job.ordered(tx, key, nextKey)) !== true)
          throw diagnostic('data_invalid');
        key = nextKey;
      }
      const next = keyed ? (nextKey === null ? null : cursor + 1) : await batch(tx, cursor);
      if (next !== null && (!Number.isSafeInteger(next) || next <= cursor))
        throw diagnostic('data_invalid');
      done = next === null;
      if (done && job.verify && (await job.verify(tx)) !== true) throw diagnostic('data_invalid');
      cursor = next ?? cursor;
      const values = [
        digest,
        cursor,
        done ? 1 : 0,
        ...(keyed ? [key ? JSON.stringify(key) : null] : []),
        id,
      ];
      await tx.query(
        row
          ? `update tgm_progress set digest=${param(1)},position_value=${param(2)},finished=${param(3)} ${keyed ? `,position_key=${param(4)}` : ''} where job_id=${param(values.length)}`
          : `insert into tgm_progress(digest,position_value,finished${keyColumn},job_id) values(${values.map((_, i) => param(i + 1)).join(',')})`,
        values,
      );
      batches++;
    };
    try {
      if (db.dataTransaction) await db.dataTransaction(work);
      else if (dialect === 'mysql' || dialect === 'oracle') throw diagnostic('data_invalid');
      else await db.executeStatements([], work);
      if (metrics) metrics.batches = batches;
      if (!done && !stopped && batches < limit) {
        const ms = job.delay?.(performance.now() - started, batches) ?? job.delayMs ?? 0;
        if (!Number.isFinite(ms) || ms < 0 || ms > 60000) throw diagnostic('data_invalid');
        if (ms)
          await wait(ms, undefined, { signal: job.signal }).catch((error) => {
            if (error.name !== 'AbortError' || !job.signal?.aborted) throw error;
          });
      }
    } catch (error) {
      if (
        error instanceof Error &&
        isConfirmedRollback(error) &&
        error.cause instanceof DiagnosticError &&
        error.cause.key === 'data_changed'
      )
        throw error.cause;
      throw error;
    }
  }
  return { id, digest, batches, cursor, done, ...(stopped ? { state: stopped } : {}) };
}

const states = ['running', 'completed', 'paused', 'cancelled'] as const;
export async function dataStatus(
  db: SqlQueryable,
  dialect: DialectName,
  id: string,
  total?: number,
) {
  const { rows } = await db.query(
    `select job_id,digest,position_value,finished from tgm_progress where job_id=${parameter(dialect, 1)}`,
    [id],
  );
  if (!rows.length) return { state: 'pending' as const, cursor: 0 };
  const row = rows[0]!;
  const state = states[Number(row.finished ?? row.FINISHED)],
    cursor = Number(row.position_value ?? row.POSITION_VALUE);
  if (
    !state ||
    rows.length !== 1 ||
    (row.job_id ?? row.JOB_ID) !== id ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0
  )
    throw diagnostic('data_invalid');
  return {
    state,
    cursor,
    digest: String(row.digest ?? row.DIGEST),
    fraction:
      state === 'completed' ? 1 : total && total > 0 ? Math.min(cursor / total, 1) : undefined,
  };
}

/** Use distinct job IDs and independent connections for non-overlapping ranges. */
export async function runShards(
  shards: readonly { job: DataJob; migrator: import('./migrator.js').Migrator }[],
  concurrency: number,
  verify: () => Promise<boolean>,
) {
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 32 ||
    !shards.length ||
    new Set(shards.map((s) => s.job.id)).size !== shards.length ||
    new Set(shards.map((s) => s.migrator)).size !== shards.length
  )
    throw diagnostic('data_invalid');
  let index = 0;
  const results = new Array<Awaited<ReturnType<import('./migrator.js').Migrator['data']>>>(
    shards.length,
  );
  const workers = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, shards.length) }, async () => {
      while (index < shards.length) {
        const i = index++,
          shard = shards[i]!;
        results[i] = await shard.migrator.data(shard.job);
      }
    }),
  );
  for (const w of workers) if (w.status === 'rejected') throw w.reason;
  return { results, verified: results.every((r) => r.done) && (await verify()) === true };
}
