import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { workflow } from '../src/workflow';

const engine = process.env.TGM_PROBE_RUNTIME;
for (const dialect of ['postgres', 'mysql', 'mssql', 'oracle'] as const) {
  it.skipIf(!engine)(
    `finalizes a generated draft in disposable ${dialect}`,
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'tgm-server-draft-'));
      try {
        const config = {
          dialect,
          database: { user: 'TGMAPP' },
          models: ['./tests/model/model.ts'],
          migrationsDir: dir,
          lockPath: path.join(dir, 'lock'),
        };
        const logs: string[] = [];
        const run = (cmd: string, flags: Record<string, true | string>) =>
          workflow(cmd, new Map(Object.entries(flags)), config, process.cwd(), (s) => logs.push(s));
        expect(await run('generate', { draft: true })).toBe(0);
        expect(await run('finalize', { id: logs.at(-1)!, target: engine! }), logs.join(' ')).toBe(
          0,
        );
      } finally {
        await rm(dir, { force: true, recursive: true });
      }
    },
    240000,
  );
}
