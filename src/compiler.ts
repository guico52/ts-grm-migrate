/** Pure JSON to DDL compilation. No connection or filesystem access. */
import { type DdlPlan, plan } from './compiler/plan.js';
import type { CompileDialect } from './compiler/render.js';
import { applyChangeSet, type ChangeResult } from './protocol/apply.js';
import type { Catalog } from './protocol/catalog.js';
import { parseCatalog, replayBound } from './protocol/history.js';

export type { DdlPlan, CompileDialect };

export function compileChangeSet(
  base: Catalog,
  input: unknown,
  dialect: CompileDialect,
): DdlPlan & ChangeResult {
  const source = parseCatalog(base);
  const result = applyChangeSet(source, input);
  return { ...result, ...plan(source, result, dialect) };
}

export function compileOperationLog(
  base: Catalog,
  input: unknown,
  dialect: CompileDialect,
): DdlPlan & Pick<ChangeResult, 'catalog' | 'operations'> {
  const source = parseCatalog(base);
  const result = replayBound(source, input);
  return { ...result, ...plan(source, result, dialect) };
}
