import type { DialectName } from './dialect.js';
import { filePolicy } from './policy.js';
import { sqlTokenMatches } from './schema/checks.js';
import type { MigrationFile } from './store.js';

function classify(tokens: string[]) {
  const [verb, object] = tokens;
  if (
    tokens.some((t) => /^(EXECUTE|EXEC|CALL|DO|BEGIN|PROCEDURE|FUNCTION|TRIGGER|PREPARE)$/.test(t))
  )
    return 'unknown';
  if (tokens.includes('TRUNCATE') || tokens.includes('DROP')) return 'destructive';
  if (
    tokens.some(
      (t, i) => tokens[i - 1] !== 'ON' && /^(DELETE|UPDATE|REPLACE|MERGE|UPSERT)$/.test(t),
    )
  )
    return 'data-change';
  if (tokens.includes('INSERT') || tokens.includes('ALTER') || tokens.includes('RENAME'))
    return 'review';
  if (
    verb === 'CREATE' &&
    object === 'TABLE' &&
    tokens.includes('(') &&
    tokens.at(-1) === ')' &&
    !tokens
      .slice(1)
      .some((t) => /^(CREATE|GRANT|REVOKE|DENY|ATTACH|VACUUM|COPY|LOAD|INTO)$/.test(t)) &&
    !tokens.includes('AS') &&
    !tokens.includes('SELECT')
  )
    return 'create-table';
  if (verb === 'CREATE' && (object === 'INDEX' || (object === 'UNIQUE' && tokens[2] === 'INDEX')))
    return 'index';
  return 'unknown';
}

/** Conservative lexical triage only. Never use these boundaries to execute SQL. */
export function reviewFile(file: MigrationFile, dialect: DialectName) {
  const policy = filePolicy(file.sql, dialect);
  const statements: string[] = [];
  let tokens: string[] = [];
  const flush = () => {
    if (tokens.length) statements.push(classify(tokens));
    tokens = [];
  };
  const lines: number[] = [];
  let previous = 0,
    line = 1;
  for (const match of sqlTokenMatches(file.sql, dialect)) {
    const token = match[0],
      offset = match.index;
    if (token === ';') flush();
    else {
      if (!tokens.length) {
        line += file.sql.slice(previous, offset).split('\n').length - 1;
        previous = offset;
        lines.push(line);
      }
      tokens.push(token.toUpperCase());
    }
  }
  flush();
  // Executable comments, procedural bodies and escaping modes need human review.
  if (
    !statements.length ||
    policy.requiresData ||
    policy.before ||
    policy.after ||
    policy.transaction === 'off' ||
    (dialect === 'mysql' && /\/\*(?:M)?!|--\S|\\/i.test(file.sql)) ||
    (dialect === 'postgres' && /\$\w*\$|\\/.test(file.sql))
  )
    statements.push('unknown');
  return {
    id: file.id,
    checksum: file.checksum,
    statements,
    lines,
    requiresReview: statements.some((s) => s !== 'create-table'),
  };
}
