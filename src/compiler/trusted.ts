import { requireThat } from '../protocol/input.js';
import type { DdlPlan } from './plan.js';

// Plans are serializable for review. Only compiler-produced SQL may reach the
// built-in probe and SQLite runners. Recompile an operation log after transport.
const local = new WeakSet<DdlPlan>();
export function localPlan<T extends DdlPlan>(plan: T): T {
  for (const guard of plan.sqliteGuards) Object.freeze(guard.expected);
  for (const step of plan.steps) {
    Object.freeze(step.statements);
    Object.freeze(step.dependsOn);
    Object.freeze(step.operationIds);
  }
  for (const list of [plan.risks, plan.sqliteGuards, plan.drops, plan.steps]) {
    for (const item of list) Object.freeze(item);
    Object.freeze(list);
  }
  Object.freeze(plan.statements);
  Object.freeze(plan.warnings);
  local.add(plan);
  return Object.freeze(plan);
}
export function requireLocal(plan: DdlPlan) {
  requireThat(
    local.has(plan),
    'untrusted_plan',
    'Compile the change set or operation log locally before using this runner',
  );
}
