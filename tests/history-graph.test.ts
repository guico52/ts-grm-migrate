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
