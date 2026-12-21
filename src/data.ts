import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import type { SqlExecutor } from './executor.js';
import type { SqlQueryable } from './sql.js';
import { checksumOf } from './store.js';

export type DataBatch = (connection: SqlQueryable, cursor: number) => Promise<number | null>;
export interface DataJob {
  id: string;
  digest: string;
  batch: DataBatch;
  limit: number;
}
export async function loadDataJob(
  cwd: string,
  flags: ReadonlyMap<string, true | string>,
): Promise<DataJob> {
  const id = flags.get('id'),
    script = flags.get('script'),
    lock = flags.get('lockfile'),
    limit = Number(flags.get('batches') ?? 1);
  if (
    typeof id !== 'string' ||
    !/^[\w-]{1,80}$/.test(id) ||
    typeof script !== 'string' ||
    !/\.m?ts$/.test(script) ||
    typeof lock !== 'string' ||
    !lock.trim() ||
    flags.get('batches') === true ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw diagnostic('data_invalid');
  const file = path.resolve(cwd, script);
  const fingerprint = async () =>
    checksumOf(
      JSON.stringify([
        await readFile(file, 'utf8'),
        await readFile(path.resolve(cwd, lock), 'utf8'),
      ]),
    );
  const digest = await fingerprint();
  const { default: batch } = await import(`${pathToFileURL(file).href}?sha=${digest}`);
  if (typeof batch !== 'function' || digest !== (await fingerprint()))
    throw diagnostic('data_invalid');
  return { id, digest, batch, limit };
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
    .catch(() => null);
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

export async function runBatches(db: SqlExecutor, dialect: DialectName, job: DataJob) {
  const { id, digest, batch, limit } = job;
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
  while (!done && batches < limit) {
    const work = async (tx: SqlQueryable) => {
      const { rows } = await tx.query(
        `select digest, position_value, finished from tgm_progress where job_id=${param(1)}`,
        [id],
      );
      const row = rows[0];
      if (row) {
        if ((row.digest ?? row.DIGEST) !== digest) throw diagnostic('data_changed');
        cursor = Number(row.position_value ?? row.POSITION_VALUE);
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw diagnostic('data_invalid');
        if (Number(row.finished ?? row.FINISHED) === 1) {
          done = true;
          return;
        }
      }
      const next = await batch(tx, cursor);
      if (next !== null && (!Number.isSafeInteger(next) || next <= cursor))
        throw diagnostic('data_invalid');
      done = next === null;
      cursor = next ?? cursor;
      const values = [digest, cursor, done ? 1 : 0, id];
      await tx.query(
        row
          ? `update tgm_progress set digest=${param(1)},position_value=${param(2)},finished=${param(3)} where job_id=${param(4)}`
          : `insert into tgm_progress(digest,position_value,finished,job_id) values(${[1, 2, 3, 4].map(param).join(',')})`,
        values,
      );
      batches++;
    };
    if (db.dataTransaction) await db.dataTransaction(work);
    else if (dialect === 'mysql' || dialect === 'oracle') throw diagnostic('data_invalid');
    else await db.executeStatements([], work);
  }
  return { id, digest, batches, cursor, done };
}
