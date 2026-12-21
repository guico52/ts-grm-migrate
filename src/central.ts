import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { type Checkpoint, publishCheckpoint } from './checkpoints.js';
import { loadConfig, type MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { assertFiles } from './manifest.js';
import { reviewFile } from './review.js';
import { checksumOf, FileMigrationStore, type MigrationFile } from './store.js';

const invalid = () => diagnostic('central_invalid');
const run = promisify(execFile);
async function optional(file: string) {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
export async function historyDigest(dir: string, files: readonly MigrationFile[]) {
  if (!files.length) return 'root';
  const list = [];
  for (const f of files) {
    const snapshot = f.snapshotPath
      ? checksumOf(await readFile(path.join(dir, f.snapshotPath), 'utf8'))
      : null;
    const proof = f.snapshotPath
      ? await optional(path.join(dir, `${f.id}.tgm`, 'source.json'))
      : null;
    list.push([f.id, f.checksum, snapshot, proof && checksumOf(proof)]);
  }
  return checksumOf(JSON.stringify(list));
}

// Each run loads model code in a fresh process. This is for determinism, not a security sandbox.
export async function central(
  config: MigrateConfig,
  cwd: string,
  dir: string,
  files: readonly MigrationFile[],
  flags: ReadonlyMap<string, string | true>,
  check: boolean,
) {
  const baseline = await historyDigest(dir, files);
  const business = flags.get('app-version'),
    artifact = flags.get('artifact');
  if (
    (business !== undefined &&
      (typeof business !== 'string' || !/^[-a-zA-Z0-9_.+]{1,80}$/.test(business))) ||
    (artifact !== undefined && (typeof artifact !== 'string' || !/^[0-9a-f]{64}$/.test(artifact)))
  )
    throw invalid();
  const source = flags.get('source'),
    target = flags.get('target'),
    intents = flags.get('intents');
  if (
    baseline !== flags.get('baseline') ||
    (!check &&
      (typeof source !== 'string' ||
        !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(source) ||
        typeof target !== 'string')) ||
    intents === true ||
    files.some((f) => !f.snapshotPath)
  )
    throw invalid();
  const dialect = config.dialect ?? 'postgres';
  const entry = fileURLToPath(new URL('./bin.mjs', import.meta.url));
  const generator = checksumOf(
    JSON.stringify(
      await Promise.all(
        (await readdir(path.dirname(entry)))
          .filter((n) => n.endsWith('.mjs'))
          .sort()
          .map(async (name) => [
            name,
            checksumOf(await readFile(path.join(path.dirname(entry), name), 'utf8')),
          ]),
      ),
    ),
  );
  const configFile = (await loadConfig(cwd, flags.get('config') as string | undefined)).path;
  const root = await mkdtemp(path.join(tmpdir(), 'tgm-central-'));
  try {
    const generate = async (n: string) => {
      const work = path.join(root, n);
      await mkdir(work);
      for (const f of files) {
        await writeFile(path.join(work, `${f.id}.sql`), f.sql, { flag: 'wx' });
        await copyFile(path.join(dir, f.snapshotPath!), path.join(work, `${f.id}.snapshot.json`));
      }
      const wrapper = path.join(root, `${n}.mjs`);
      await writeFile(
        wrapper,
        `import config from ${JSON.stringify(pathToFileURL(configFile).href)};export default {...config,migrationsDir:${JSON.stringify(work)},lockPath:${JSON.stringify(`${work}.lock`)}}`,
      );
      const invoke = async (args: string[]) => {
        try {
          const { stdout } = await run(
            process.execPath,
            [entry, ...args, '--config', wrapper, '--json'],
            { cwd, timeout: 300000 },
          );
          const report = JSON.parse(stdout);
          if (!report.ok) throw invalid();
          return report;
        } catch {
          throw invalid();
        }
      };
      const result = await invoke([
        'generate',
        '--epoch',
        '946684800000',
        ...(intents ? ['--intents', intents] : []),
      ]);
      const loaded = await new FileMigrationStore(work, dialect).loadHistory();
      assertFiles(files, loaded.files.slice(0, files.length));
      if (loaded.files.length !== files.length + Number(result.changed)) throw invalid();
      const file = result.changed ? loaded.files.at(-1) : undefined;
      if (file && (!file.snapshotPath || file.id !== result.migrationId)) throw invalid();
      const point: Checkpoint | undefined = file
        ? JSON.parse(await readFile(path.join(work, file.snapshotPath!), 'utf8'))
        : undefined;
      return { file, point, model: result.modelDigest, changes: result.changes, invoke };
    };
    const first = await generate('a'),
      second = await generate('b');
    if (!first.model || JSON.stringify(first) !== JSON.stringify(second)) throw invalid();
    const { file, point, model, changes } = first;
    if (!file || !point) {
      const pin = files.length
        ? await optional(path.join(dir, `${files.at(-1)!.id}.tgm`, 'source.json'))
        : null;
      if (pin !== null && JSON.parse(pin).model !== model) throw invalid();
      if (
        (await historyDigest(dir, await new FileMigrationStore(dir, dialect).listFiles())) !==
        baseline
      )
        throw invalid();
      return { ok: true, changed: false, baseline };
    }
    const review = reviewFile(file, dialect);
    if (check) return { ok: false, changed: true, baseline, changes, review };
    const proof = {
      version: 1,
      generator,
      business,
      artifact,
      source,
      baseline,
      model,
      dialect,
      id: file.id,
      sql: file.checksum,
      checkpoint: point.digest,
    };
    const digest = checksumOf(JSON.stringify(proof));
    const verified = await first.invoke(['verify', '--target', String(target)]);
    if (verified.unverifiedDataJobs?.length) throw invalid();
    if (review.requiresReview && flags.get('accept-risk') !== digest)
      return { ok: false, changed: true, changes, review, digest, sql: file.sql, baseline };
    const store = new FileMigrationStore(dir, dialect);
    if ((await historyDigest(dir, await store.listFiles())) !== baseline) throw invalid();
    await publishCheckpoint(dir, point, file.sql, proof);
    return {
      ok: true,
      changed: true,
      digest,
      migrationId: file.id,
      changes,
      review,
      baseline: await historyDigest(dir, await store.listFiles()),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function provenance(dir: string, files: readonly MigrationFile[]) {
  return Promise.all(
    files.map(async (f) => {
      const raw = f.snapshotPath
        ? await optional(path.join(dir, `${f.id}.tgm`, 'source.json'))
        : null;
      if (!raw) return { id: f.id, source: null };
      const p = JSON.parse(raw);
      if (
        p.version !== 1 ||
        (p.business !== undefined &&
          (typeof p.business !== 'string' || !/^[-a-zA-Z0-9_.+]{1,80}$/.test(p.business))) ||
        (p.artifact !== undefined &&
          (typeof p.artifact !== 'string' || !/^[0-9a-f]{64}$/.test(p.artifact))) ||
        p.id !== f.id ||
        p.sql !== f.checksum ||
        p.checkpoint !==
          JSON.parse(await readFile(path.join(dir, f.snapshotPath!), 'utf8')).digest ||
        typeof p.source !== 'string' ||
        !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(p.source)
      )
        throw invalid();
      return {
        id: f.id,
        source: p.source,
        business: p.business,
        artifact: p.artifact,
        checksum: f.checksum,
      };
    }),
  );
}
