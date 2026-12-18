import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = await mkdtemp(path.join(tmpdir(), 'tgm-bundle-'));
try {
  const config = path.join(root, 'config.mjs'),
    file = path.join(root, 'test.db'),
    out = path.join(root, 'output'),
    plan = path.join(root, 'plan.json');
  await writeFile(file, '');
  await writeFile(
    config,
    `export default ${JSON.stringify({ dialect: 'sqlite', database: { file }, models: ['./tests/model/model.ts'], lockPath: path.join(root, 'lock'), migrationsDir: path.join(root, 'migrations') })}`,
  );
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, ['dist/bin.mjs', ...args, '--config', config], {
      encoding: 'utf8',
    });
  cli('generate');
  cli('plan', '--pending', '--out', plan);
  cli('verify', '--target', 'memory', '--plan', plan);
  const { bundleDigest } = JSON.parse(
    cli('bundle', '--plan', `${plan}.verified.json`, '--out', out),
  );
  execFileSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: out });
  const run = () =>
    execFileSync(process.execPath, ['deploy.mjs'], {
      cwd: out,
      env: { ...process.env, TGM_BUNDLE_SHA: bundleDigest, TGM_DATABASE: JSON.stringify({ file }) },
      encoding: 'utf8',
      stdio: 'pipe',
    });
  assert.equal(JSON.parse(run()).applied.length, 1);
  await appendFile(path.join(out, 'target.json'), ' ');
  assert.throws(run, /Bundle content mismatch/);
  console.log('PASS: install, standalone deployment and tamper detection');
} finally {
  await rm(root, { recursive: true, force: true });
}
