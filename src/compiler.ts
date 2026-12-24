/** Pure JSON to DDL compilation. No connection or filesystem access. */
import { type CompileOptions, type DdlPlan, plan } from './compiler/plan.js';
import type { CompileDialect } from './compiler/render.js';
import { localPlan } from './compiler/trusted.js';
import { applyChangeSet, type ChangeResult } from './protocol/apply.js';
import type { Catalog } from './protocol/catalog.js';
import { parseCatalog, replayBound } from './protocol/history.js';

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
