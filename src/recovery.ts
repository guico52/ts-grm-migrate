import { DiagnosticError } from './diagnostics/error.js';
import { isConfirmedRollback } from './executor.js';

export function deploymentFailure(error: unknown, applied: readonly string[], current?: string) {
  const key = error instanceof DiagnosticError ? error.key : undefined;
  const committed = [...applied];
  if (error instanceof DiagnosticError && error.key === 'data_required') {
    return {
      state: 'WAITING_FOR_DATA',
      committed,
      job: String(error.values[0]),
      next: 'complete_data_then_replan',
    } as const;
  }
  if (key === 'approval_invalid' || key === 'plan_changed' || key === 'plan_risk')
    return { state: 'WAITING_FOR_APPROVAL', committed, next: 'replan_and_verify' } as const;
  // A failed history marker survives restarts. Without a confirmed rollback we
  // cannot tell whether the last statement committed.
  const rolledBack =
    key === 'migrator_8' && error instanceof Error && isConfirmedRollback(error.cause);
  const unknown =
    key === 'migrator_6' ||
    (current !== undefined && !rolledBack) ||
    !(error instanceof DiagnosticError);
  return {
    state: unknown ? 'UNKNOWN' : committed.length ? 'PARTIALLY_APPLIED' : 'FAILED',
    committed,
    current,
    next: 'inspect_history_and_database',
  } as const;
}

export class StartupMigrationError extends Error {
  readonly key;
  readonly recovery;
  constructor(error: unknown, applied: readonly string[], current?: string) {
    super(
      error instanceof DiagnosticError
        ? error.message
        : 'Startup migration failed. Inspect database state.',
      { cause: error },
    );
    this.name = 'StartupMigrationError';
    this.key = error instanceof DiagnosticError ? error.key : undefined;
    this.recovery = deploymentFailure(error, applied, current);
  }
}
