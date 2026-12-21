import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { diagnostic } from './diagnostics/error.js';
import { acquireProcessLock, waitForLock } from './lock.js';

type Revision = Readonly<{ source: string; baseline: string }>;
type Candidate = Readonly<{ directory: string; digest: string }>;
type MigrationPayload = Readonly<{ id: string; sql: string; snapshot: string; provenance: string }>;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const invalid = () => diagnostic('central_invalid');
const same = (a: Revision, b: Revision) => a.source === b.source && a.baseline === b.baseline;
const revision = (s: string) => typeof s === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
async function inspect(candidate: Candidate, expected: Revision): Promise<MigrationPayload> {
  const dir = candidate.directory;
  if (!(await lstat(dir)).isDirectory()) throw invalid();
  const names = ['migration.sql', 'snapshot.json', 'source.json'];
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.length !== 3 || entries.some((e) => !e.isFile() || !names.includes(e.name)))
    throw invalid();
  const [sql, snapshot, provenance] = await Promise.all([
    readFile(path.join(dir, 'migration.sql'), 'utf8'),
    readFile(path.join(dir, 'snapshot.json'), 'utf8'),
    readFile(path.join(dir, 'source.json'), 'utf8'),
  ]);
  const proof = JSON.parse(provenance);
  const { digest, ...body } = JSON.parse(snapshot);
  if (
    !same(expected, proof) ||
    typeof proof.id !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(proof.id) ||
    proof.version !== 1 ||
    proof.id !== body.id ||
    proof.dialect !== body.dialect ||
    proof.sql !== hash(sql) ||
    proof.checkpoint !== digest ||
    digest !== hash(JSON.stringify(body)) ||
    candidate.digest !== hash(JSON.stringify(proof)) ||
    snapshot !== `${JSON.stringify({ ...body, digest }, null, 2)}\n` ||
    provenance !== `${JSON.stringify(proof, null, 2)}\n`
  )
    throw invalid();
  return Object.freeze({ id: proof.id, sql, snapshot, provenance });
}

export interface CentralQueue {
  readonly lockPath: string;
  readonly retries?: number;
  head(): Promise<Revision>;
  /** Dispatch a separate credential-free worker. Return null only for a verified no-op. */
  prepare(base: Revision): Promise<Candidate | null>;
  /** A conditional commit must return null only for an obsolete HEAD. */
  commit(base: Revision, payload: MigrationPayload): Promise<string | null>;
  build(commit: string): Promise<void>;
}

// This entry deliberately never imports the ORM, user models, config or CLI.
export async function runCentralQueue(queue: CentralQueue) {
  const retries = queue.retries ?? 3;
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 20) throw invalid();
  const lock = await waitForLock(() => acquireProcessLock(queue.lockPath), 20);
  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const base = Object.freeze({ ...(await queue.head()) });
      if (
        !revision(base.source) ||
        typeof base.baseline !== 'string' ||
        !/^(root|[a-f0-9]{64})$/.test(base.baseline)
      )
        throw invalid();
      const candidate = await queue.prepare(base);
      if (!same(base, await queue.head())) continue;
      if (candidate === null) {
        await queue.build(base.source);
        return { source: base.source, changed: false, attempts: attempt + 1 };
      }
      const payload = await inspect(candidate, base);
      const commit = await queue.commit(base, payload);
      if (commit === null) continue;
      if (!revision(commit) || commit === base.source) throw invalid();
      const head = await queue.head();
      if (head.source !== commit) continue;
      await queue.build(commit);
      return { source: commit, changed: true, attempts: attempt + 1 };
    }
    throw invalid();
  } finally {
    await lock.release();
  }
}
