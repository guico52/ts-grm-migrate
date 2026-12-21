import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { diagnostic } from './diagnostics/error.js';
import type { MigrationFile } from './store.js';

export async function inventory(dir: string) {
  const files: Record<string, string> = Object.create(null);
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory()) continue;
    const name = path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/');
    if (!e.isFile() || name.includes('\\')) throw diagnostic('bundle_invalid');
    if (name === 'checksums.json' || name === 'signature.ed25519') continue;
    files[name] = createHash('sha256')
      .update(await readFile(path.join(dir, name)))
      .digest('hex');
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
export async function signature(keyFile: string, body: string) {
  const key = createPrivateKey(await readFile(keyFile));
  if (key.asymmetricKeyType !== 'ed25519') throw diagnostic('bundle_invalid');
  return sign(null, Buffer.from(body), key).toString('base64');
}
export async function attest(dir: string, keyFile: string) {
  const key = createPublicKey(await readFile(keyFile));
  const body = await readFile(path.join(dir, 'checksums.json'));
  const sig = await readFile(path.join(dir, 'signature.ed25519'), 'utf8');
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(null, body, key, Buffer.from(sig, 'base64')) ||
    JSON.stringify(await inventory(dir)) !== body.toString()
  )
    throw diagnostic('bundle_invalid');
  return { verified: true, bundleDigest: createHash('sha256').update(body).digest('hex') };
}

// Transactional PostgreSQL only. Reject policies requiring the live executor.
export function idempotent(files: readonly MigrationFile[], schema = 'public') {
  if (
    !files.length ||
    !/^[a-z_][a-z0-9_]*$/.test(schema) ||
    files.some(
      (f) =>
        !/^[a-zA-Z0-9_.-]+$/.test(f.id) ||
        !/^[a-f0-9]{64}$/.test(f.checksum) ||
        /--\s*tgm[:-]|\$tgm\$|\bconcurrently\b|^\s*\\/im.test(f.sql),
    )
  )
    throw diagnostic('bundle_invalid');
  const history = `"${schema}"."_migrations"`;
  const rows = files.map((f, i) => `('${f.id}','${f.checksum}',${i + 1})`).join(',');
  const steps = files
    .map(
      (f, i) => `if n < ${i + 1} then
 execute '${f.sql.replaceAll("'", "''")}';
 insert into ${history}(id,checksum) values ('${f.id}','${f.checksum}');
 end if;`,
    )
    .join('\n');
  return `begin;
set local standard_conforming_strings=on;
set local search_path="${schema}";
select pg_advisory_xact_lock(hashtext(current_database()),hashtext(current_schema() || ':ts-grm-migrate'));
create table if not exists ${history}(id text primary key,checksum text not null,applied_at timestamptz not null default now(),rolled_back_at timestamptz,failed boolean not null default false,error text,logs text);
do $tgm$
declare n integer;
begin
 select count(*) into n from ${history};
 if exists(select 1 from ${history} h left join (values ${rows}) v(id,checksum,pos) on h.id=v.id where v.pos is null or v.pos>n or h.checksum is distinct from v.checksum or h.failed or h.rolled_back_at is not null) then
 raise exception 'Migration history mismatch';
 end if;
 ${steps}
end $tgm$;
commit;
`;
}

export function sqlServerBundle(files: readonly MigrationFile[], schema = 'dbo') {
  if (
    !/^[A-Za-z_]\w{0,127}$/.test(schema) ||
    !files.length ||
    new Set(files.map((f) => f.id)).size !== files.length ||
    files.some(
      (f) =>
        !/^[-\w.]{1,255}$/.test(f.id) ||
        !/^\w{64}$/.test(f.checksum) ||
        /--\s*tgm[:-]|\b(commit|rollback|transaction|tran|use|return)\b|^\s*go\b/im.test(f.sql),
    )
  )
    throw diagnostic('bundle_invalid');
  const table = `[${schema}].[_migrations]`;
  const lock = createHash('sha256').update(schema).digest('hex');
  const expected = files.map((f, i) => `(N'${f.id}','${f.checksum}',${i + 1})`).join(',');
  const steps = files
    .map(
      (f, i) =>
        `if @n<=${i} begin exec sys.sp_executesql N'${f.sql.replaceAll("'", "''")}'; insert into ${table}(id,checksum) values(N'${f.id}','${f.checksum}'); end;`,
    )
    .join('\n');
  return `set xact_abort on;
begin try
begin transaction;
declare @r int,@n int;
exec @r=sys.sp_getapplock @Resource='ts-grm:${lock}',@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=0;
if @r<0 throw 51000,'Migration lock busy',1;
if object_id(N'${table}',N'U') is null create table ${table}(id nvarchar(255) collate Latin1_General_100_BIN2 primary key,checksum varchar(64) not null,applied_at datetime2 default sysutcdatetime() not null,rolled_back_at datetime2,failed bit default 0 not null,error nvarchar(max),logs nvarchar(max));
select @n=count(*) from ${table} with(tablockx,holdlock);
if exists(select 1 from ${table} h left join (values ${expected}) v(id,checksum,pos) on h.id=v.id collate Latin1_General_100_BIN2 where v.pos is null or v.pos>@n or h.checksum collate Latin1_General_100_BIN2<>v.checksum or h.failed=1 or h.rolled_back_at is not null)
throw 51001,'Migration history mismatch',1;
${steps}
commit;
end try
begin catch
if xact_state()<>0 rollback;
throw;
end catch;
`;
}
