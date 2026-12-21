import type { DialectName } from './dialect.js';
import { assertQuery } from './policy.js';
import type { SqlQueryable } from './sql.js';
import { checksumOf } from './store.js';
export interface ObjectRevision {
  id: string;
  kind: 'view' | 'trigger' | 'function' | 'partition' | 'type' | 'generated' | 'index' | 'table';
  schema: string;
  dependencies: readonly string[];
  before?: string;
  after?: string;
  permission: string;
  verify: string;
}
// SQL comes from reviewed migrations. Every dependency in the affected closure must be supplied.
export async function objectPlan(
  db: SqlQueryable,
  dialect: DialectName,
  schemas: readonly string[],
  objects: readonly ObjectRevision[],
) {
  const index = new Map(objects.map((o) => [o.id, o]));
  const sorted: ObjectRevision[] = [];
  const visiting = new Set<string>();
  function visit(o: ObjectRevision) {
    if (sorted.includes(o)) return;
    if (
      visiting.has(o.id) ||
      !schemas.includes(o.schema) ||
      !o.id.trim() ||
      (!o.before?.trim() && !o.after?.trim()) ||
      [o.permission, o.verify].some((q) => !/^select\s/i.test(q) || q.includes(';'))
    )
      throw Error('Invalid native object plan');
    visiting.add(o.id);
    for (const id of o.dependencies) {
      const dep = index.get(id);
      if (!dep || (o.after && !dep.after)) throw Error('Missing native dependency');
      visit(dep);
    }
    visiting.delete(o.id);
    sorted.push(o);
  }
  if (!objects.length || index.size !== objects.length)
    throw Error('Invalid native object identity');
  for (const o of objects) visit(o);
  for (const o of sorted) await assertQuery(db, o.permission, 'permission');
  const statements = [
    ...sorted
      .slice()
      .reverse()
      .flatMap((o) => (o.before ? [o.before] : [])),
    ...sorted.flatMap((o) => (o.after ? [o.after] : [])),
  ];
  return {
    digest: checksumOf(JSON.stringify([dialect, schemas, sorted])),
    statements,
    checks: sorted.map((o) => o.verify),
  };
}
export async function applyObjects(
  db: SqlQueryable,
  dialect: DialectName,
  schemas: readonly string[],
  objects: readonly ObjectRevision[],
  digest: string,
) {
  const plan = await objectPlan(db, dialect, schemas, structuredClone(objects));
  if (plan.digest !== digest) throw Error('Stale native object approval');
  for (const sql of plan.statements) await db.query(sql);
  for (const sql of plan.checks) await assertQuery(db, sql, 'after');
}
