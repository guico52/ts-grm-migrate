import type { MigrateConfig } from './config.js';
import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import { sqlTokens } from './schema/checks.js';
import { createTableMatcher } from './table-filter.js';

export interface ProjectScope {
  id: string;
  owned: readonly string[];
  references?: readonly string[];
}
export function ownership(config: Pick<MigrateConfig, 'project' | 'excludeTables'>) {
  const p = config.project;
  if (p === undefined) return config.excludeTables;
  const names = p && [p.owned, p.references ?? []];
  if (
    !p ||
    typeof p.id !== 'string' ||
    !/^[a-z][a-z0-9_]{0,29}$/.test(p.id) ||
    !names.every(
      (a) =>
        Array.isArray(a) &&
        a.every(
          (n) => typeof n === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(n) && !/^tgm_/i.test(n),
        ),
    ) ||
    !p.owned.length ||
    new Set(names.flat().map((n) => n.toLowerCase())).size !== names.flat().length ||
    names.flat().some(createTableMatcher(config.excludeTables))
  )
    throw diagnostic('ownership_invalid');
  return [...(config.excludeTables ?? []), new RegExp(`^(?!(?:${p.owned.join('|')})$)`)];
}
export function historyName(config: MigrateConfig) {
  ownership(config);
  return config.project ? `_migrations_${config.project.id}` : '_migrations';
}

// Conservative checks for direct mutation targets. DB grants remain mandatory for arbitrary SQL.
export function checkOwnership(
  p: ProjectScope,
  sql: string,
  dialect: DialectName,
  schema?: string,
  inbound = new Set<string>(),
) {
  const tokens = sqlTokens(sql, dialect);
  let indexTarget = false;
  if (
    /\/\*(?:M)?!/i.test(sql) ||
    /\b(?:DROP|ALTER) INDEX\b|\bRENAME (?:TABLE|TO)\b/i.test(tokens.join(' '))
  )
    throw diagnostic('ownership_invalid');
  const unquote = (v: string) => v.replace(/^(?:"(.*)"|`(.*)`|\[(.*)\])$/, '$1$2$3');
  for (const [i, token] of tokens.entries()) {
    if (token === ';') indexTarget = false;
    if (/^INDEX$/i.test(token)) indexTarget = true;
    const onIndex = indexTarget && /^ON$/i.test(token);
    if (onIndex) indexTarget = false;
    if (
      /^(EXEC|EXECUTE|CALL|DO|PREPARE|ATTACH|MERGE|REPLACE|COPY|TRUNCATE|GRANT|REVOKE|PROCEDURE|FUNCTION|TRIGGER|VIEW|SCHEMA|DATABASE)$/i.test(
        token,
      )
    )
      throw diagnostic('ownership_invalid');
    if (
      (!onIndex && !/^(TABLE|UPDATE|INTO|REFERENCES|FROM)$/i.test(token)) ||
      /^ON$/i.test(tokens[i - 1] ?? '') ||
      (token.toUpperCase() === 'FROM' && tokens[i - 1]?.toUpperCase() !== 'DELETE')
    )
      continue;
    if (/^UPDATE$/i.test(token) && /^DO$/i.test(tokens[i - 1] ?? '')) continue;
    let j = i + 1;
    while (/^(IF|NOT|EXISTS|ONLY)$/i.test(tokens[j] ?? '')) j++;
    if (tokens[j + 1] === '.') {
      if (unquote(tokens[j]!) !== schema) throw diagnostic('ownership_invalid');
      j += 2;
    }
    if (tokens[j + 1] === ',' || tokens[j + 1] === '.') throw diagnostic('ownership_invalid');
    const table = unquote(tokens[j] ?? '');
    if (
      token.toUpperCase() === 'TABLE' &&
      /^(ALTER|DROP)$/i.test(tokens[i - 1] ?? '') &&
      inbound.has(table)
    )
      throw diagnostic('ownership_invalid');
    if (
      !p.owned.includes(table) &&
      !(token.toUpperCase() === 'REFERENCES' && p.references?.includes(table)) &&
      !(dialect === 'sqlite' && p.owned.some((n) => table === `__tgm_rebuild_${n}`))
    )
      throw diagnostic('ownership_invalid');
  }
}
