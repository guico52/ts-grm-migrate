import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import type { SqlQueryable } from './sql.js';

export type WriteOperation =
  | 'baseline'
  | 'data'
  | 'rollback'
  | 'deploy'
  | 'dev'
  | 'push'
  | 'resolve'
  | 'seed';
export type WriteContext = Readonly<{
  operation: WriteOperation;
  dialect: DialectName;
  source: 'cli' | 'sdk' | 'startup' | 'fleet' | 'bundle' | 'transition';
  tenant?: string;
  schema?: string;
}>;
export interface WriteGuards {
  readonly auditSink?: import('./telemetry.js').AuditSink;
  readonly signedApproval?: import('./approval.js').SignedApproval;
  readonly writePolicy?: (context: WriteContext) => boolean | Promise<boolean>;
  readonly verifyTarget?: (db: SqlQueryable) => Promise<boolean>;
}

export async function authorizeWrite(guards: WriteGuards, context: WriteContext) {
  if (
    guards.signedApproval !== undefined &&
    (context.operation !== 'deploy' ||
      typeof guards.verifyTarget !== 'function' ||
      !guards.signedApproval)
  )
    throw diagnostic('approval_invalid');
  if (context.operation === 'seed' && guards.verifyTarget !== undefined)
    throw diagnostic('policy_denied');
  if (guards.writePolicy === undefined) return;
  try {
    if ((await guards.writePolicy(Object.freeze(context))) === true) return;
  } catch {
    /* Never expose policy internals. */
  }
  throw diagnostic('policy_denied');
}
export async function verifyDatabase(check: WriteGuards['verifyTarget'], executor: SqlQueryable) {
  if (check === undefined) return;
  try {
    if ((await check({ query: executor.query.bind(executor) })) === true) return;
  } catch {
    /* Fail closed. */
  }
  throw diagnostic('startup_target');
}
