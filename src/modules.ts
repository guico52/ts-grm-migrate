import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import { checksumOf } from './store.js';

export function developerConfig(config: MigrateConfig, developer: string): MigrateConfig {
  if (!developer.trim()) throw diagnostic('central_invalid');
  const id = `dev_${checksumOf(developer).slice(0, 20)}`;
  const lockPath = `.tgm-${id}.lock`;
  if (config.dialect === 'sqlite')
    return { ...config, lockPath, database: { ...config.database, file: `${id}.sqlite` } };
  if (config.dialect === 'mysql' && config.database.connectionString)
    throw diagnostic('central_invalid');
  if (config.dialect === 'mysql')
    return { ...config, lockPath, database: { ...config.database, database: id } };
  if (config.dialect === 'oracle') throw diagnostic('central_invalid');
  return { ...config, lockPath, schema: id };
}
export interface ModuleTarget {
  id: string;
  cwd: string;
  dependsOn?: readonly string[];
}
export async function runModules(
  targets: readonly ModuleTarget[],
  execute: (cwd: string, id: string) => Promise<boolean>,
) {
  const modules = new Map(targets.map((t) => [t.id, t]));
  const ordered: ModuleTarget[] = [];
  const visiting = new Set<string>(),
    roots = new Set<string>();
  async function visit(t: ModuleTarget) {
    if (ordered.includes(t)) return;
    if (!/^[-\w]+$/.test(t.id) || visiting.has(t.id)) throw diagnostic('central_invalid');
    visiting.add(t.id);
    for (const parent of t.dependsOn ?? []) {
      const dep = modules.get(parent);
      if (!dep) throw diagnostic('central_invalid');
      await visit(dep);
    }
    const root = await realpath(path.resolve(t.cwd));
    if (roots.has(root)) throw diagnostic('central_invalid');
    roots.add(root);
    visiting.delete(t.id);
    ordered.push(t);
  }
  if (!targets.length || modules.size !== targets.length) throw diagnostic('central_invalid');
  for (const target of targets) await visit(target);
  const results = new Map<string, 'failed' | 'blocked' | 'ok'>();
  for (const t of ordered) {
    if (t.dependsOn?.some((id) => results.get(id) !== 'ok')) results.set(t.id, 'blocked');
    else {
      try {
        results.set(t.id, (await execute(path.resolve(t.cwd), t.id)) ? 'ok' : 'failed');
      } catch {
        results.set(t.id, 'failed');
      }
    }
  }
  return Object.fromEntries(results);
}

export async function generateModules(targets: readonly ModuleTarget[]) {
  const { loadConfig } = await import('./config.js');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const entry = fileURLToPath(
    new URL(import.meta.url.endsWith('.ts') ? '../dist/bin.mjs' : './bin.mjs', import.meta.url),
  );
  const dirs = new Set<string>();
  const failed = new Set<string>();
  for (const target of targets) {
    const loaded = await loadConfig(target.cwd).catch(() => undefined);
    if (!loaded) {
      failed.add(target.id);
      continue;
    }
    const { config } = loaded;
    const dir = path.resolve(target.cwd, config.migrationsDir ?? 'src/ts-grm');
    const root = await realpath(dir).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
      return dir;
    });
    if (dirs.has(root)) throw diagnostic('central_invalid');
    dirs.add(root);
  }
  return runModules(targets, async (cwd, id) => {
    if (failed.has(id)) return false;
    // Each module owns its ts-grm model registry, including identical logical names.
    const { stdout } = await promisify(execFile)(process.execPath, [entry, 'generate', '--json'], {
      cwd,
      timeout: 300000,
    });
    return JSON.parse(stdout).ok === true;
  });
}
