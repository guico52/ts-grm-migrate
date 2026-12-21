import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dependencyGraph } from './dependencies.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { reviewFile } from './review.js';
import type { Schema } from './schema/model.js';
import { FileMigrationStore, type MigrationFile } from './store.js';

const escapeHtml = (s: string) =>
  s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
function objects(schema: Schema) {
  const rows = new Map<string, { label: string; detail: string; signature: string }>();
  for (const t of schema.tables) {
    const add = (kind: string, name: string, detail: string, value: unknown) => {
      rows.set(JSON.stringify([t.name, kind, name]), {
        label: [t.name, kind, name].join(' '),
        detail,
        signature: JSON.stringify(value),
      });
    };
    add('table', '', '', t.name);
    for (const c of t.columns)
      add('column', c.name, c.type + (c.nullable ? ' NULL' : ' NOT NULL'), c);
    for (const [i, c] of t.constraints.entries())
      add(
        c.kind,
        c.name ?? `#${i + 1}`,
        c.kind === 'CHECK'
          ? 'expression hidden'
          : c.columns.join(', ') +
              (c.kind === 'FOREIGN_KEY'
                ? ` → ${c.referencedTable} (${c.referencedColumns.join(', ')})`
                : ''),
        c,
      );
    for (const index of t.indexes)
      add('index', index.name, (index.unique ? 'unique ' : '') + index.columns.join(', '), index);
  }
  return rows;
}
export function schemaChanges(before: Schema | undefined, after: Schema | undefined) {
  if (!after) return '<small>No snapshot</small>';
  const a = objects(before ?? { tables: [] }),
    b = objects(after);
  const rows = [...new Set([...a.keys(), ...b.keys()])]
    .map((key) => {
      const left = a.get(key),
        right = b.get(key);
      if (left?.signature === right?.signature) return '';
      const cell = (v: typeof left) => (v ? escapeHtml(v.detail || '✓') : '—');
      return `<tr><th>${escapeHtml((left ?? right)!.label)}</th><td>${cell(left)}</td><td>${cell(right)}${left && right && left.detail === right.detail ? ' (metadata changed)' : ''}</td></tr>`;
    })
    .join('');
  return rows
    ? `<details open><summary>${before ? 'Schema changes' : 'Snapshot inventory'}</summary><table><thead><tr><th>Object</th><th>Before</th><th>After</th></tr></thead><tbody>${rows}</tbody></table></details>`
    : '<small>No schema changes</small>';
}
function relations(snapshot: Schema | undefined, prefix: string) {
  if (!snapshot) return '';
  const tableId = (name: string) =>
    `${prefix}-t${snapshot.tables.findIndex((t) => t.name === name)}`;
  return `<details><summary>Entity relationships</summary>${snapshot.tables.map((t) => `<details id="${tableId(t.name)}"><summary>${escapeHtml(t.name)}</summary>${t.columns.map((c) => `<code>${escapeHtml(`${c.name} ${c.type}`)}</code>`).join('')}${t.constraints.flatMap((c) => (c.kind === 'FOREIGN_KEY' ? [`<a href="#${tableId(c.referencedTable)}">${escapeHtml(`${c.columns.join(', ')} → ${c.referencedTable} (${c.referencedColumns.join(', ')})`)}</a>`] : [])).join('')}</details>`).join('')}</details>`;
}
function renderHistory(
  files: MigrationFile[],
  points: ReadonlyMap<string, Schema>,
  prefix = 'local',
  shared = 0,
) {
  const { parents } = dependencyGraph(files);
  return new Map(
    files.map((f, index) => {
      const anchor = (id: string) => {
        const i = files.findIndex((file) => file.id === id);
        return (i < shared ? 'local' : prefix) + i;
      };
      const deps = parents.get(f.id)!;
      const before = deps.length === 1 ? points.get(deps[0]!) : undefined;
      return [
        f.id,
        (deps.length
          ? `<small>← ${deps.map((id) => `<a href="#${anchor(id)}">${escapeHtml(id)}</a>`).join(' · ')}</small>`
          : '') +
          schemaChanges(before, points.get(f.id)) +
          relations(points.get(f.id), prefix + index),
      ];
    }),
  );
}
export async function graph(
  cwd: string,
  files: MigrationFile[],
  points: ReadonlyMap<string, Schema>,
  dialect: DialectName,
  flags: ReadonlyMap<string, string | true>,
) {
  const out = flags.get('out'),
    other = flags.get('other');
  if (typeof out !== 'string' || !out.endsWith('.html') || other === true || other?.trim() === '')
    throw diagnostic('report_path');
  const incoming = other
    ? await new FileMigrationStore(path.resolve(cwd, other), dialect).loadHistory()
    : { files, points };
  const right = incoming.files;
  const localView = renderHistory(files, points),
    rightView = other ? renderHistory(right, incoming.points) : localView;
  if (other && !right.length) throw diagnostic('branch_invalid');
  let common = 0;
  while (
    common < files.length &&
    files[common]!.id === right[common]?.id &&
    files[common]!.checksum === right[common]?.checksum &&
    localView.get(files[common]!.id) === rightView.get(files[common]!.id)
  )
    common++;
  const from = flags.get('left'),
    to = flags.get('right');
  let comparison = '';
  if (from !== undefined || to !== undefined) {
    if (
      typeof from !== 'string' ||
      typeof to !== 'string' ||
      !points.has(from) ||
      !incoming.points.has(to)
    )
      throw diagnostic('report_path');
    comparison = `<h2>${escapeHtml(from)} → ${escapeHtml(to)}</h2>${schemaChanges(points.get(from), incoming.points.get(to))}`;
  }
  const linked = other ? renderHistory(right, incoming.points, 'incoming', common) : localView;
  const lane = (title: string, list: MigrationFile[], view = localView) =>
    `<section><h2>${title}</h2>${list
      .map((f) => {
        const review = reviewFile(f, dialect);
        return `<article id="${view === localView ? `local${files.indexOf(f)}` : `incoming${right.indexOf(f)}`}" class="${review.requiresReview ? 'warn' : ''}"><strong>${escapeHtml(f.id)}</strong><code>${f.checksum.slice(0, 12)}</code><small>${[...new Set(review.statements)].join(' · ')}</small>${view.get(f.id)}</article>`;
      })
      .join('')}</section>`;
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Migration history</title>
<style>details{margin-top:1em}summary{cursor:pointer}a{display:block}article:target,details:target{outline:3px solid #cc781c}table{width:100%;table-layout:fixed;font-size:.85em;text-align:left}td,th{padding:.35em;border-bottom:1px solid #dde6eb}td:last-child{background:#edf8f5}@media(max-width:700px){main{flex-direction:column}}body{font:16px system-ui;margin:3rem auto;padding:0 1em;max-width:54rem;color:#132b37;background:#f5f8fa}header{border-bottom:2px solid #132b37}main{display:flex;gap:2em}section{flex:1;min-width:0}h2{font-size:.8rem;letter-spacing:.15em;text-transform:uppercase}article{position:relative;background:white;padding:1em;margin:1.5em 0;border-left:5px solid #137a70;box-shadow:0 2px 6px #17364a14;overflow-wrap:anywhere}article:before{position:absolute;top:-1.5em;content:'↓';color:#647984}.warn{border-color:#cc781c}code,small{display:block;margin-top:.4em;color:#476172}</style>
<header><h1>Migration history</h1><p>${dialect} · Execution order ↓ · Amber requires review</p></header>
${comparison}${lane(other ? 'Shared history' : 'History', files.slice(0, common))}${other ? `<main>${lane('Local', files.slice(common))}${lane('Incoming', right.slice(common), linked)}</main>` : ''}</html>`;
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
