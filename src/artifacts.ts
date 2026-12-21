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
