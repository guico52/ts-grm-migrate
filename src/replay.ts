import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { MigrateConfig } from './config.js';
import { replayRequirements } from './data.js';
import { diagnostic } from './diagnostics/error.js';
import { createRuntime, type Runtime } from './runtime.js';

const exec = promisify(execFile);
const images = {
  postgres: [
    'docker.io/library/postgres:17-alpine',
    5432,
    'POSTGRES_PASSWORD',
    'postgres',
    'postgres',
  ],
  mysql: ['docker.io/library/mysql:8.4', 3306, 'MYSQL_ROOT_PASSWORD', 'root', 'tgm'],
  mssql: ['mcr.microsoft.com/mssql/server:2022-latest', 1433, 'MSSQL_SA_PASSWORD', 'sa', 'master'],
  oracle: ['ghcr.io/gvenzl/oracle-free:23-slim', 1521, 'ORACLE_PASSWORD', 'system', 'FREEPDB1'],
} as const;

// Accept a provisioning method, never a database URL, path or existing container.
export async function replayTarget<T>(
  config: MigrateConfig,
  cwd: string,
  target: unknown,
  fn: (runtime: Runtime, dataRequirements: Set<string>) => Promise<T>,
): Promise<T> {
  const dialect = config.dialect ?? 'postgres';
  const open = async (fresh: MigrateConfig) => {
    const dataRequirements = new Set<string>();
    // Disposable replay has no production identity and cannot use production permissions.
    const runtime = await createRuntime(
      { ...fresh, signedApproval: undefined, writePolicy: undefined, verifyTarget: undefined },
      cwd,
    );
    try {
      const schema = await runtime.introspector.introspect();
      if (schema.tables.length) throw diagnostic('flow_replay_1');
      replayRequirements.set(runtime.executor, dataRequirements);
      return await fn(runtime, dataRequirements);
    } finally {
      replayRequirements.delete(runtime.executor);
      await runtime.close();
    }
  };
  if (dialect === 'sqlite') {
    if (target !== 'memory') throw diagnostic('flow_replay_2');
    return open({ ...config, database: { file: ':memory:' } });
  }
  if (target !== 'podman' && target !== 'docker') throw diagnostic('flow_replay_3');
  const [image, port, key, user, database] = images[dialect];
  const password = `Tgm9!${randomBytes(16).toString('hex')}`;
  const extra =
    dialect === 'mysql'
      ? ['-e', 'MYSQL_DATABASE=tgm']
      : dialect === 'mssql'
        ? ['-e', 'ACCEPT_EULA=Y', '-e', 'MSSQL_PID=Developer']
        : [];
  const env = { ...process.env, [key]: password };
  const { stdout } = await exec(
    target,
    ['run', '--detach', '--rm', '-p', `127.0.0.1::${port}`, '-e', key, ...extra, image],
    { env },
  );
  const id = stdout.trim();
  if (!/^[a-f0-9]{64}$/.test(id)) throw diagnostic('flow_replay_4');
  try {
    const mapped = (await exec(target, ['port', id, `${String(port)}/tcp`])).stdout
      .trim()
      .match(/^127\.0\.0\.1:(\d+)$/);
    if (!mapped) throw diagnostic('flow_replay_5');
    const fresh = {
      ...config,
      database: {
        host: '127.0.0.1',
        port: Number(mapped[1]),
        user: String(user),
        password,
        database,
        ...(dialect === 'mssql' ? { trustServerCertificate: true } : {}),
      },
    };
    const probe =
      dialect === 'postgres'
        ? ['pg_isready', '-h', '127.0.0.1', '-U', user]
        : dialect === 'mysql'
          ? ['mysqladmin', '-h', '127.0.0.1', 'ping']
          : dialect === 'mssql'
            ? [
                'sh',
                '-c',
                '/opt/mssql-tools18/bin/sqlcmd -C -U sa -P "$MSSQL_SA_PASSWORD" -Q "select 1"',
              ]
            : ['healthcheck.sh'];
    for (let attempt = 0; ; attempt++) {
      try {
        await exec(target, ['exec', id, ...probe], { timeout: 10000 });
        break;
      } catch {
        if (attempt >= 120) throw diagnostic('flow_replay_6');
        await delay(1500);
      }
    }
    if (dialect === 'oracle') {
      const schema = config.schema ?? config.database.user?.toUpperCase();
      if (!schema || !/^[A-Z][A-Z0-9_]{0,29}$/.test(schema) || ['SYS', 'SYSTEM'].includes(schema))
        throw diagnostic('flow_replay_7');
      const db = await createRuntime(
        {
          ...fresh,
          signedApproval: undefined,
          writePolicy: undefined,
          verifyTarget: undefined,
          schema: 'SYSTEM',
        },
        cwd,
      );
      try {
        await db.executor.query(
          `create user "${schema}" identified by "${password}" quota unlimited on users`,
        );
        await db.executor.query(
          `grant create session, create table, create sequence to "${schema}"`,
        );
        await exec(target, [
          'exec',
          id,
          'sh',
          '-c',
          `printf '%s\\n' 'whenever sqlerror exit failure' 'alter session set container=FREEPDB1;' 'grant execute on sys.dbms_lock to "${schema}";' 'exit;' | sqlplus -s / as sysdba`,
        ]);
      } finally {
        await db.close();
      }
      fresh.database.user = schema;
    }
    return await open(fresh);
  } finally {
    await exec(target, ['rm', '-f', '-v', id]);
  }
}
