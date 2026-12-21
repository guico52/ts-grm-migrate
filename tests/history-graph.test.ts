import { expect, it } from 'vitest';
import { historyState } from '../src/dependencies';
import { checksumOf } from '../src/store';

function file(id: string, parents?: string[]) {
  const sql = `${parents ? `-- tgm-parents-v1 ${JSON.stringify(parents)}\n` : ''}select 1;`;
  return { id, sql, sortKey: id, checksum: checksumOf(sql) };
}
const files = [file('0'), file('1', ['0']), file('2', ['0']), file('3', ['1', '2'])];
it('normalizes history by topology, not application date or prefix length', () => {
  const state = historyState(files, ['2', '0']);
  expect(state.applied.map((f) => f.id)).toEqual(['0', '2']);
  expect(state.heads).toEqual(['2']);
  expect(state.pending.map((f) => f.id)).toEqual(['1', '3']);
  expect(historyState(files, ['2', '0', '1']).heads).toEqual(['1', '2']);
  for (const invalid of [['0', '2', '3'], ['1'], ['x'], ['0', '0']])
    expect(() => historyState(files, invalid)).toThrow();
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkpoint, publishCheckpoint } from '../src/checkpoints';
import { stateSnapshot } from '../src/graph-snapshot';
import { FileMigrationStore } from '../src/store';

function model(...names: string[]) {
  return {
    tables: [
      {
        name: 'items',
        columns: names.map((name, i) => ({
          name,
          type: 'text',
          nullable: true,
          ordinal: i + 1,
          default: undefined,
          length: undefined,
          comment: undefined,
          autoIncrement: false,
        })),
        constraints: [],
        indexes: [],
      },
    ],
  };
}
it('binds each branch snapshot to ancestors only and merges sibling additions', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tgm-graph-'));
  try {
    for (const [i, schema] of [model('id'), model('id', 'a'), model('id', 'b')].entries()) {
      const f = files[i]!;
      await publishCheckpoint(dir, checkpoint(i ? [files[0]!, f] : [f], 'sqlite', schema), f.sql);
    }
    const store = new FileMigrationStore(dir, 'sqlite');
    const { points } = await store.loadHistory();
    const merge = stateSnapshot(files, points, ['0', '1', '2'])!;
    expect(merge.tables[0]!.columns.map((c) => c.name)).toEqual(['id', 'a', 'b']);
    await publishCheckpoint(dir, checkpoint(files, 'sqlite', merge), files[3]!.sql);
    expect((await store.loadHistory()).points.get('3')?.tables[0]?.columns).toHaveLength(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it('rejects conflicting branch edits before publishing', () => {
  const a = model('id'),
    b = model('id');
  a.tables[0]!.columns[0]!.type = 'integer';
  b.tables[0]!.columns[0]!.type = 'real';
  expect(() =>
    stateSnapshot(
      files,
      new Map([
        ['0', model('id')],
        ['1', a],
        ['2', b],
      ]),
      ['0', '1', '2'],
    ),
  ).toThrow(/Conflicting/);
});
