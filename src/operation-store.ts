/** Node-only persistence. No models, database connections, or generated SQL files. */
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Catalog } from './protocol/catalog.js';
import {
  type OperationHistory,
  type OperationLog,
  parseOperationLog,
  readHistory,
  replayOperations,
} from './protocol/history.js';
import { requireThat } from './protocol/input.js';

export interface AppendResult {
  readonly appended: boolean;
  readonly catalog: Catalog;
}
export interface OperationStore {
  load(): Promise<OperationHistory>;
  append(input: string | OperationLog): Promise<AppendResult>;
}
const suffix = '.operation.json';
function filename(revision: number) {
  return String(revision).padStart(16, '0') + suffix;
}

function duplicate(history: OperationHistory, log: OperationLog): AppendResult {
  const previous = history.logs[log.baseRevision];
  requireThat(
    previous?.digest === log.digest,
    'stale_revision',
    `Revision ${log.baseRevision + 1} has a different log`,
  );
  return { catalog: history.catalog, appended: false };
}

/** One immutable, dialect-independent operation log per revision. */
export class FileOperationStore implements OperationStore {
  private readonly directory: string;
  constructor(directory: string) {
    this.directory = path.resolve(directory);
  }
  async load(): Promise<OperationHistory> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    const files = entries
      .filter((e) => e.name.toLowerCase().endsWith(suffix))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const input: string[] = [];
    for (const [index, file] of files.entries()) {
      requireThat(
        file.name === filename(index + 1) && file.isFile(),
        'invalid_history',
        `Expected regular file ${filename(index + 1)}, found ${file.name}`,
      );
      input.push(await readFile(path.join(this.directory, file.name), 'utf8'));
    }
    return readHistory(input);
  }
  async append(input: string | OperationLog): Promise<AppendResult> {
    const log = parseOperationLog(input);
    const history = await this.load();
    if (log.baseRevision < history.catalog.revision) return duplicate(history, log);
    requireThat(
      log.baseRevision === history.catalog.revision,
      'stale_revision',
      String(log.baseRevision),
    );
    const catalog = replayOperations(history.catalog, log);
    requireThat(
      catalog.revision === log.baseRevision + 1,
      'invalid_history',
      'Revision did not advance',
    );
    await mkdir(this.directory, { recursive: true });
    const destination = path.join(this.directory, filename(catalog.revision));
    const temp = path.join(this.directory, `.${randomUUID()}.tmp`);
    const file = await open(temp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(`${JSON.stringify(log, null, 2)}\n`, 'utf8');
        await file.sync();
      } finally {
        await file.close();
      }
      // A hard link publishes the complete file only if no concurrent writer won.
      // Never replace another writer's revision with rename or a second write.
      try {
        await link(temp, destination);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        return duplicate(await this.load(), log);
      }
      return { appended: true, catalog };
    } finally {
      await unlink(temp);
    }
  }
}
