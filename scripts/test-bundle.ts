import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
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
  const offline = path.join(root, 'offline');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signing = path.join(root, 'private.pem'),
    verify = path.join(root, 'public.pem');
  await writeFile(signing, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  await writeFile(verify, publicKey.export({ format: 'pem', type: 'spki' }));
  const signed = JSON.parse(
    cli(
      'bundle',
      '--offline',
      '--sign-key',
      signing,
      '--plan',
      `${plan}.verified.json`,
      '--out',
      offline,
    ),
  );
  const check = () =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['dist/bin.mjs', 'attest', '--dir', offline, '--public-key', verify, '--json'],
        { encoding: 'utf8' },
      ),
    );
  assert.equal(check().bundleDigest, signed.bundleDigest);
  const other = generateKeyPairSync('ed25519');
  await writeFile(verify, other.publicKey.export({ format: 'pem', type: 'spki' }));
  assert.throws(check);
  await writeFile(verify, publicKey.export({ format: 'pem', type: 'spki' }));
  const env = {
    TGM_AUDIT_FILE: path.join(root, 'bundle.ndjson'),
    TGM_BUNDLE_SHA: signed.bundleDigest,
    TGM_DATABASE: JSON.stringify({ file: path.join(root, 'standalone.db') }),
  };
  const result = execFileSync(path.join(offline, path.basename(process.execPath)), ['deploy.mjs'], {
    cwd: offline,
    env,
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(result).applied.length, 1);
  const audit = JSON.parse(
    execFileSync(
      process.execPath,
      ['dist/bin.mjs', 'audit', '--file', env.TGM_AUDIT_FILE, '--json'],
      { encoding: 'utf8' },
    ),
  );
  assert.equal(audit.records.at(-1).artifact, signed.bundleDigest);
  assert.equal(audit.records.at(-1).state, 'succeeded');
  if (process.env.TGM_PROBE_RUNTIME) {
    const deployed = execFileSync(
      process.env.TGM_PROBE_RUNTIME,
      [
        'run',
        '--rm',
        '--network=none',
        '--pull=never',
        '-v',
        `${offline}:/app:ro`,
        '-w',
        '/app',
        '-e',
        `TGM_BUNDLE_SHA=${signed.bundleDigest}`,
        '-e',
        'TGM_DATABASE={"file":"/tmp/test.db"}',
        'docker.io/library/node:24-bookworm-slim',
        './node',
        'deploy.mjs',
      ],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(deployed).applied.length, 1);
  }
  await appendFile(path.join(offline, 'deploy.mjs'), '// tampered');
  assert.throws(check);
  await appendFile(path.join(out, 'target.json'), ' ');
  assert.throws(run, /Bundle content mismatch/);
  console.log('PASS: install, standalone deployment and tamper detection');
} finally {
  await rm(root, { recursive: true, force: true });
}
