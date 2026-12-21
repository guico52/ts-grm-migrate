// Own a disposable PostgreSQL instance. Never accept an existing database URL.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const runtime = process.env.CONTAINER_RUNTIME ?? 'podman';
const engine = (...args: string[]) =>
  execFileSync(runtime, args, {
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const secret = randomUUID();
const root = await mkdtemp(path.join(tmpdir(), 'tgm-fault-'));
const dir = path.join(root, 'history'),
  config = path.join(root, 'config.mjs');
let id = '',
  port = 0;
const sockets = new Set<Socket>();
const proxy = createServer((client) => {
  const upstream = createConnection(port, '127.0.0.1');
  for (const socket of [client, upstream]) {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      client.destroy();
      upstream.destroy();
    });
  }
  upstream.pipe(client).pipe(upstream);
});
const sql = (statement: string) =>
  engine('exec', id, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atc', statement);
async function until(test: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (test()) return;
    await delay(200);
  }
  throw Error('Timed out waiting for the isolated fault fixture');
}
async function ready() {
  await until(() => {
    try {
      return (
        sql('select 1') === '1' &&
        engine('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres').includes('accepting')
      );
    } catch {
      return false;
    }
  });
  port = Number(engine('port', id, '5432/tcp').split(':').at(-1));
}
const args = (...a: string[]) => ['dist/bin.mjs', ...a, '--config', config, '--json'];
async function cli(...a: string[]) {
  return JSON.parse(
    (await promisify(execFile)(process.execPath, args(...a), { encoding: 'utf8', timeout: 20000 }))
      .stdout,
  );
}
try {
  id = engine(
    'run',
    '-d',
    '-p',
    '127.0.0.1::5432',
    '-e',
    `POSTGRES_PASSWORD=${secret}`,
    'docker.io/library/postgres:17-alpine',
  );
  await ready();
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const address = proxy.address();
  assert(address && typeof address === 'object');
  await mkdir(dir);
  await writeFile(
    config,
    `export default ${JSON.stringify({ dialect: 'postgres', database: { host: '127.0.0.1', port: address.port, user: 'postgres', password: secret, database: 'postgres' }, models: ['./tests/model/model.ts'], migrationsDir: dir, lockPath: path.join(root, 'lock') })}`,
  );
  sql('create table pause(n int);create table events(n int primary key)');
  for (const [index, fault] of ['disconnect', 'restart', 'kill'].entries()) {
    const name = String(index + 1);
    sql('insert into pause values(1)');
    await writeFile(
      path.join(dir, `${name}.sql`),
      `insert into events values(${name});select pg_sleep(60) from pause;`,
    );
    const child = spawn(process.execPath, args('deploy'), {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 45000,
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.resume();
    const exited = once(child, 'close');
    try {
      await until(
        () =>
          sql(
            "select count(*) from pg_stat_activity where wait_event='PgSleep' and query like 'insert into events%'",
          ) === '1',
      );
      if (fault === 'kill') child.kill('SIGKILL');
      else if (fault === 'restart') engine('restart', '--time', '0', id);
      else for (const s of sockets) s.destroy();
      const [code, signal] = await exited;
      if (fault === 'kill') assert.equal(signal, 'SIGKILL');
      else {
        assert.equal(code, 1);
        assert.equal(JSON.parse(stdout).ok, false);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    if (fault === 'restart') await ready();
    if (fault === 'kill') await delay(11000);
    // A broken TCP connection may leave the server query asleep until its next write.
    sql(
      "select pg_terminate_backend(pid) from pg_stat_activity where wait_event='PgSleep' and query like 'insert into events%'",
    );
    assert.equal(sql('select count(*) from events'), String(index));
    await assert.rejects(
      () => cli('validate'),
      (e: unknown) => JSON.parse((e as { stdout: string }).stdout).reason === 'history_error',
    );
    sql('delete from pause');
    await cli('resolve', '--rolled-back', name);
    assert.deepEqual((await cli('deploy')).applied, [name]);
    assert.deepEqual((await cli('validate')).pending, []);
    assert.equal(sql('select count(*) from events'), name);
    console.log('PASS', fault);
  }
} finally {
  for (const s of sockets) s.destroy();
  proxy.close();
  if (id) engine('rm', '-f', '-v', id);
  await rm(root, { recursive: true, force: true });
}
