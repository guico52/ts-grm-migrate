import type { ZodError } from 'zod';
import { type CatalogQuery, type ChangeSet, changeset, query } from './language.js';

export class ProtocolError extends Error {
  readonly code: string;
  readonly path: string;
  readonly dependencies: readonly { id: string; kind: string; name: string }[];
  constructor(
    code: string,
    detail: string,
    path = '',
    dependencies: ProtocolError['dependencies'] = [],
  ) {
    super(path ? `${path} — ${detail}` : detail);
    this.name = 'ProtocolError';
    this.code = code;
    this.dependencies = dependencies;
    this.path = path;
  }
}

export function requireThat(value: unknown, code: string, detail: string): asserts value {
  if (!value) throw new ProtocolError(code, detail);
}

// A JSON text must not silently lose fields to JSON.parse's last-key-wins behavior.
// Tokenize only strings and brackets after checking JSON syntax.
function decode(text: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError('invalid_json', 'Expected a JSON document');
  }
  const stack: Set<string>[] = [];
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    const token = match[0];
    if (token === '{' || token === '[') stack.push(new Set());
    else if (token === '}' || token === ']') stack.pop();
    else if (/^\s*:/.test(text.slice(match.index + token.length))) {
      const key: string = JSON.parse(token);
      const keys = stack.at(-1)!;
      requireThat(!keys.has(key), 'duplicate_key', key);
      keys.add(key);
    }
  }
  return value;
}

// Record key order never determines object identity. Preserve order only in arrays.
export function canonical(value: unknown, depth = 0): unknown {
  requireThat(depth <= 64, 'invalid_document', 'Maximum JSON depth is 64');
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return value;
  requireThat(
    typeof value === 'object' &&
      (Array.isArray(value) ||
        Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null),
    'invalid_document',
    'Only JSON values are allowed',
  );
  if (Array.isArray(value)) return value.map((v) => canonical(v, depth + 1));
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => {
        requireThat(k !== '__proto__', 'invalid_document', 'Reserved property name');
        return [k, canonical(Reflect.get(value, k), depth + 1)];
      }),
  );
}

export function validationError(error: ZodError): never {
  const issue = error.issues[0]!;
  throw new ProtocolError(
    'invalid_document',
    issue.code === 'invalid_union' ? 'Unknown operation or invalid definition' : issue.message,
    issue.path.join('.'),
  );
}

export function documentValue(input: unknown) {
  return canonical(typeof input === 'string' ? decode(input) : input);
}
export function parseChangeSet(input: unknown): ChangeSet {
  const result = changeset.safeParse(documentValue(input));
  if (!result.success) validationError(result.error);
  return result.data;
}

export function parseQuery(input: unknown): CatalogQuery {
  const result = query.safeParse(documentValue(input));
  if (!result.success) validationError(result.error);
  return result.data;
}
