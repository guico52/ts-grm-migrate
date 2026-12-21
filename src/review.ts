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

type Risk = 'SAFE' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
interface Context {
  version: number | null;
  rows: ReadonlyMap<string, number | null>;
}

function risk(kind: string, tokens: string[], dialect: DialectName, context?: Context): Risk {
  if (kind === 'unknown') return 'UNKNOWN';
  if (kind === 'destructive') return 'CRITICAL';
  if (kind === 'create-table') return 'SAFE';
  if (kind === 'data-change') {
    // Nested filters do not constrain the outer UPDATE/DELETE.
    let depth = 0;
    for (const t of tokens) {
      if (t === '(') depth++;
      if (t === ')') depth--;
      if (t === 'WHERE' && depth === 0 && ['UPDATE', 'DELETE'].includes(tokens[0]!)) return 'HIGH';
    }
    return 'CRITICAL';
  }
  if (kind === 'index') {
    const on = tokens.indexOf('ON');
    const table = on > 0 && tokens[on + 2] === '(' ? tokens[on + 1] : undefined;
    const rows = table ? context?.rows.get(table) : null;
    if (tokens.includes('UNIQUE') || (rows != null && rows >= 1000000)) return 'HIGH';
    if (
      dialect === 'postgres' &&
      tokens.includes('CONCURRENTLY') &&
      (context?.version ?? 0) >= 12 &&
      rows != null
    )
      return 'LOW';
    return 'MEDIUM';
  }
  if (tokens[0] === 'INSERT' && tokens.includes('VALUES') && !tokens.includes('SELECT'))
    return 'LOW';
  return 'HIGH';
}

/** Conservative lexical triage only. Never use these boundaries to execute SQL. */
export function reviewFile(file: MigrationFile, dialect: DialectName, context?: Context) {
  const policy = filePolicy(file.sql, dialect);
  const statements: string[] = [];
  const levels: Risk[] = [];
  let tokens: string[] = [];
  const flush = () => {
    if (tokens.length) {
      const kind = classify(tokens);
      statements.push(kind);
      levels.push(risk(kind, tokens, dialect, context));
    }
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
  ) {
    statements.push('unknown');
    levels.push('UNKNOWN');
  }
  return {
    id: file.id,
    checksum: file.checksum,
    statements,
    levels,
    lines,
    requiresReview: statements.some((s) => s !== 'create-table'),
  };
}
