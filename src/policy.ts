import { diagnostic } from './diagnostics/error.js';
import type { DialectName } from './dialect.js';
import type { SqlQueryable } from './sql.js';

export interface FilePolicy {
  transaction?: 'off' | 'on';
  lockTimeout?: number;
  statementTimeout?: number;
  phase?: { id: string; step: string };
  requiresData?: { id: string; digest: string };
  before?: string;
  after?: string;
}
export function filePolicy(sql: string, dialect: DialectName): FilePolicy {
  const policy: FilePolicy = {};
  const seen = new Set<string>();
  let header = true;
  for (const line of sql.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s*--/.test(line)) header = false;
    if (
      /^\s*--\s*tgm:(?:requires-data|phase)\b/i.test(line) &&
      (!header || !/^\s*--\s*tgm:(?:requires-data|phase)\b/.test(line))
    )
      throw diagnostic('flow_policy_1');
    if (!header) continue;
    if (!/^\s*--\s*tgm:/.test(line) || line.startsWith('-- tgm:sqlite-rebuild ')) continue;
    const match = line.match(/^\s*--\s*tgm:([a-z-]+)\s+(.+?)\s*$/);
    if (!match || seen.has(match[1]!)) throw diagnostic('flow_policy_1');
    const key = match[1]!,
      value = match[2]!;
    seen.add(key);
    if (key === 'phase') {
      const parts = value.match(/^(\w[\w-]{0,79}) (expand|dual-write|backfill|validate|contract)$/);
      if (!parts) throw diagnostic('phase_order');
      policy.phase = { id: parts[1]!, step: parts[2]! };
    } else if (key === 'requires-data') {
      const data = value.match(/^(\w[\w-]{0,79})\s+([0-9a-f]{64})$/);
      if (!data) throw diagnostic('data_invalid');
      policy.requiresData = { id: data[1]!, digest: data[2]! };
    } else if (key === 'before' || key === 'after') {
      if (!/^select\s/i.test(value) || value.includes(';')) throw diagnostic('flow_policy_2');
      policy[key] = value;
    } else if (dialect !== 'postgres') throw diagnostic('flow_policy_3', key, dialect);
    else if (key === 'transaction' && (value === 'on' || value === 'off'))
      policy.transaction = value;
    else if (key === 'lock-timeout' || key === 'statement-timeout') {
      const duration = value.match(/^(\d+)(ms|s|m)$/);
      if (!duration) throw diagnostic('flow_policy_4');
      const ms =
        Number(duration[1]) * (duration[2] === 'ms' ? 1 : duration[2] === 's' ? 1000 : 60000);
      if (ms < 1 || ms > 2147483647) throw diagnostic('flow_policy_5');
      policy[key === 'lock-timeout' ? 'lockTimeout' : 'statementTimeout'] = ms;
    } else throw diagnostic('flow_policy_6', key);
  }
  return policy;
}
export async function assertQuery(db: SqlQueryable, sql: string | undefined, phase: string) {
  if (!sql) return;
  const { rows } = await db.query(sql);
  const value = rows[0]?.ok ?? rows[0]?.OK;
  if (rows.length !== 1 || !(value === 1 || value === true || value === '1'))
    throw diagnostic('flow_policy_7', phase);
}

export function checkPhases(policies: FilePolicy[]) {
  const order = ['expand', 'dual-write', 'backfill', 'validate', 'contract'];
  const next = new Map<string, number>();
  for (const p of policies) {
    if (!p.phase) continue;
    const { id, step } = p.phase;
    const i = next.get(id) ?? 0;
    if (order[i] !== step || !p.before || !p.after || (step === 'backfill' && !p.requiresData))
      throw diagnostic('phase_order');
    next.set(id, i + 1);
  }
}
