import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILENAMES } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { DIALECT_NAMES } from './dialect.js';

export async function initialize(cwd: string, dialect: unknown) {
  if (!DIALECT_NAMES.some((d) => d === dialect)) throw diagnostic('init_invalid');
  const target = dialect === 'sqlite' ? 'memory' : 'docker';
  const database =
    dialect === 'sqlite'
      ? "{file:'./app.db'}"
      : dialect === 'oracle'
        ? 'JSON.parse(process.env.TGM_DATABASE ?? \'{"user":"TGMAPP"}\')'
        : "JSON.parse(process.env.TGM_DATABASE ?? '{}')";
  const files: Record<string, string> = {
    'ts-grm-migrate.config.mjs': `export default {
  dialect: '${dialect}',
  database: ${database},
  models: ['./tgm-model.mts'],
  migrationsDir: './migrations',
};
`,
    'tgm-model.mts': `import { model, prop } from '@ts-grm/core';

export const Item = model('Item', 'id', class {
  id = prop.i32();
  name = prop.str(80);
});
`,
    'tgm-ci.sh': `#!/bin/sh
set -eu
npx --no-install tgm lint --json
npx --no-install tgm verify --target ${target} --json
`,
  };
  const names = await readdir(cwd);
  if ([...Object.keys(files), ...CONFIG_FILENAMES].some((name) => names.includes(name)))
    throw diagnostic('init_invalid');
  for (const [name, source] of Object.entries(files))
    await writeFile(path.join(cwd, name), source, { flag: 'wx' });
  return { dialect, files: Object.keys(files) };
}
