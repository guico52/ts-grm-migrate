import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { reviewFile } from './review.js';
import { FileMigrationStore, type MigrationFile } from './store.js';

const escapeHtml = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
export async function graph(
  cwd: string,
  files: MigrationFile[],
  dialect: DialectName,
  flags: ReadonlyMap<string, string | true>,
) {
  const out = flags.get('out'),
    other = flags.get('other');
  if (typeof out !== 'string' || !out.endsWith('.html') || other === true || other?.trim() === '')
    throw diagnostic('report_path');
  const right = other
    ? await new FileMigrationStore(path.resolve(cwd, other), dialect).listFiles()
    : files;
  if (other && !right.length) throw diagnostic('branch_invalid');
  let common = 0;
  while (
    common < files.length &&
    files[common]!.id === right[common]?.id &&
    files[common]!.checksum === right[common]?.checksum
  )
    common++;
  const lane = (title: string, list: MigrationFile[]) =>
    `<section><h2>${title}</h2>${list
      .map((f) => {
        const review = reviewFile(f, dialect);
        return `<article class="${review.requiresReview ? 'warn' : ''}"><strong>${escapeHtml(f.id)}</strong><code>${f.checksum.slice(0, 12)}</code><small>${[...new Set(review.statements)].join(' · ')}</small></article>`;
      })
      .join('')}</section>`;
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Migration history</title>
<style>body{font:16px system-ui;margin:3rem auto;padding:0 1em;max-width:54rem;color:#132b37;background:#f5f8fa}header{border-bottom:2px solid #132b37}main{display:flex;gap:2em}section{flex:1;min-width:0}h2{font-size:.8rem;letter-spacing:.15em;text-transform:uppercase}article{position:relative;background:white;padding:1em;margin:1.5em 0;border-left:5px solid #137a70;box-shadow:0 2px 6px #17364a14;overflow-wrap:anywhere}article:before{position:absolute;top:-1.5em;content:'↓';color:#647984}.warn{border-color:#cc781c}code,small{display:block;margin-top:.4em;color:#476172}</style>
<header><h1>Migration history</h1><p>${dialect} · Execution order ↓ · Amber requires review</p></header>
${lane(other ? 'Shared history' : 'History', files.slice(0, common))}${other ? `<main>${lane('Local', files.slice(common))}${lane('Incoming', right.slice(common))}</main>` : ''}</html>`;
  await writeFile(path.resolve(cwd, out), html, { flag: 'wx' });
  return { common, local: files.length - common, incoming: right.length - common };
}

// @see https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support
export async function sarif(
  cwd: string,
  dir: string,
  out: unknown,
  files: MigrationFile[],
  reviews: ReturnType<typeof reviewFile>[],
) {
  if (typeof out !== 'string' || !out.endsWith('.sarif')) throw diagnostic('report_path');
  const results = reviews.flatMap((review, i) => {
    const file = files[i]!;
    const name = file.snapshotPath?.endsWith(path.join('.tgm', 'snapshot.json'))
      ? path.join(`${file.id}.tgm`, 'migration.sql')
      : `${file.id}.sql`;
    const uri = path
      .relative(cwd, path.join(dir, name))
      .split(path.sep)
      .map(encodeURIComponent)
      .join('/');
    return review.statements.flatMap((ruleId, j) =>
      ruleId === 'create-table'
        ? []
        : [
            {
              ruleId,
              level: 'warning',
              message: { text: `Review migration: ${ruleId}` },
              locations: [
                {
                  physicalLocation: {
                    artifactLocation: { uri },
                    region: { startLine: review.lines[j] ?? 1 },
                  },
                },
              ],
            },
          ],
    );
  });
  const rules = [...new Set(results.map((r) => r.ruleId))].map((id) => ({
    id,
    shortDescription: { text: `Review migration: ${id}` },
  }));
  await writeFile(
    path.resolve(cwd, out),
    JSON.stringify(
      {
        version: '2.1.0',
        runs: [{ tool: { driver: { name: 'ts-grm-migrate', rules } }, results }],
      },
      null,
      2,
    ),
    { flag: 'wx' },
  );
}
