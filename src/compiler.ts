/** Pure JSON to DDL compilation. No connection or filesystem access. */
import { type CompileOptions, type DdlPlan, plan } from './compiler/plan.js';
import { type CompileDialect, Renderer } from './compiler/render.js';
import { localPlan } from './compiler/trusted.js';
import { applyChangeSet, type ChangeResult } from './protocol/apply.js';
import { type Catalog, emptyCatalog } from './protocol/catalog.js';
import { parseCatalog, readHistory, replayBound } from './protocol/history.js';
import { requireThat } from './protocol/input.js';

export type { DdlPlan, CompileDialect, CompileOptions };
export type { DdlStep } from './compiler/plan.js';
export { type DdlRisk, inspectDdlPlan, type RiskCode } from './compiler/risks.js';
export { executeSqlitePlan, type SqliteConnection, type SqliteGuard } from './compiler/sqlite.js';

export function compileChangeSet(
  base: Catalog,
  input: unknown,
  dialect: CompileDialect,
  options?: CompileOptions,
): DdlPlan & ChangeResult {
  const source = parseCatalog(base);
  const result = applyChangeSet(source, input);
  return localPlan({ ...result, ...plan(source, result, dialect, options) });
}

export function compileOperationLog(
  base: Catalog,
  input: unknown,
  dialect: CompileDialect,
  options?: CompileOptions,
): DdlPlan & Pick<ChangeResult, 'catalog' | 'operations'> {
  const source = parseCatalog(base);
  const result = replayBound(source, input);
  return localPlan({ ...result, ...plan(source, result, dialect, options) });
}

export interface HistoryCompileOptions extends CompileOptions {
  /** Exclude revisions already applied to the target database. */
  readonly fromRevision?: number;
  /** Include this last revision. Defaults to the end of the supplied history. */
  readonly toRevision?: number;
}
export interface RevisionPlan extends DdlPlan {
  readonly revision: number;
  readonly changeId: string;
  readonly logDigest: string;
}
export interface HistoryPlan {
  readonly dialect: CompileDialect;
  readonly fromRevision: number;
  readonly toRevision: number;
  readonly catalog: Catalog;
  readonly plans: readonly RevisionPlan[];
}
/** Verify the complete chain and preserve revision boundaries in the requested interval. */
export function compileHistory(
  inputs: readonly unknown[],
  dialect: CompileDialect,
  options: HistoryCompileOptions = {},
): HistoryPlan {
  requireThat(
    Array.isArray(inputs),
    'invalid_history',
    'Expected an ordered array of operation logs',
  );
  const fromRevision = options.fromRevision ?? 0,
    toRevision = options.toRevision ?? inputs.length;
  requireThat(
    Number.isSafeInteger(fromRevision) &&
      Number.isSafeInteger(toRevision) &&
      fromRevision >= 0 &&
      fromRevision <= toRevision &&
      toRevision <= inputs.length,
    'invalid_revision',
    `(${fromRevision}, ${toRevision}]`,
  );
  const plans: RevisionPlan[] = [];
  let catalog = emptyCatalog();
  readHistory(inputs, (base, log, result) => {
    const revision = result.catalog.revision;
    if (revision === toRevision) catalog = result.catalog;
    if (revision > fromRevision && revision <= toRevision) {
      plans.push(
        localPlan({
          ...plan(base, result, dialect, options),
          revision,
          changeId: log.id,
          logDigest: log.digest,
        }),
      );
    }
  });
  if (!plans.length) new Renderer(dialect).validate(catalog.objects);
  return { dialect, fromRevision, toRevision, catalog, plans };
}
