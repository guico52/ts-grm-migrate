import { sha256Hex } from '../support/sha256.js';
import { bindMember } from './bind.js';
import {
  type Catalog,
  type CatalogObject,
  children,
  type Member,
  resolveMember,
  resolveTable,
  type Table,
} from './catalog.js';
import { ProtocolError, parseChangeSet, requireThat, validationError } from './input.js';
import {
  type ChangeSet,
  type ChildKind,
  type ChildOperation,
  definitions,
  type Operation,
  type TableDefinition,
} from './language.js';

export interface AtomicOperation {
  readonly id: string;
  readonly op: `${CatalogObject['kind']}.${'create' | 'drop' | 'alter' | 'rename'}`;
  readonly target: { id: string };
  readonly before?: CatalogObject;
  readonly after?: CatalogObject;
}
export interface ChangeResult {
  readonly catalog: Catalog;
  readonly changeset: ChangeSet & { id: string; baseRevision: number };
  readonly operations: readonly AtomicOperation[];
}

function group(kind: CatalogObject['kind']) {
  return ['primaryKey', 'unique', 'foreignKey', 'check'].includes(kind) ? 'constraint' : kind;
}
function validateName(objects: readonly CatalogObject[], item: CatalogObject) {
  const conflict = objects.some((o) => {
    if (o.id === item.id) return false;
    if (item.kind === 'table')
      return o.kind === 'table' && item.schema === o.schema && item.name === o.name;
    if (o.kind === 'table' || o.tableId !== item.tableId) return false;
    if (item.kind === 'primaryKey' && o.kind === 'primaryKey') return true;
    return group(o.kind) === group(item.kind) && o.name === item.name;
  });
  requireThat(!conflict, 'duplicate_name', item.name);
}

// Work on an isolated copy. Only publish after rechecking dependencies affected by edits.
export class Draft {
  readonly objects: CatalogObject[];
  readonly log: AtomicOperation[] = [];
  private readonly changeId: string;
  constructor(catalog: Catalog, id: string) {
    this.objects = [...catalog.objects];
    this.changeId = id;
  }
  private nextId() {
    return sha256Hex(JSON.stringify([this.changeId, this.log.length]));
  }
  record(action: 'create' | 'alter' | 'rename' | 'drop', item: CatalogObject) {
    const index = this.objects.findIndex((o) => o.id === item.id);
    const before = this.objects[index];
    requireThat(action === 'create' ? !before : before, 'invalid_identity', item.id);
    if (action !== 'drop') validateName(this.objects, item);
    if (action === 'drop') this.objects.splice(index, 1);
    else if (before) this.objects[index] = item;
    else this.objects.push(item);
    this.log.push({
      id: this.nextId(),
      op: `${item.kind}.${action}`,
      target: { id: item.id },
      ...(before ? { before } : {}),
      ...(action === 'drop' ? {} : { after: item }),
    });
  }
  private create(table: Table, kind: ChildKind, name: string, definition: unknown, self?: string) {
    const parsed = definitions[kind].safeParse(definition);
    if (!parsed.success) validationError(parsed.error);
    const member = {
      kind,
      id: `obj_${this.nextId()}`,
      name,
      tableId: table.id,
      dependencies: [],
      definition: parsed.data,
    } as Member;
    this.record('create', bindMember(this.objects, table, member, self));
  }
  private expand(table: Table, def: TableDefinition) {
    const primary: string[] = [];
    const order = def.columnOrder ?? Object.keys(def.columns);
    requireThat(
      order.length === Object.keys(def.columns).length &&
        new Set(order).size === order.length &&
        order.every((k) => Object.hasOwn(def.columns, k)),
      'invalid_column_order',
      table.name,
    );
    for (const name of order) {
      const field = def.columns[name]!;
      const { primary: isKey, unique: _unique, index: _index, check: _check, ...column } = field;
      this.create(table, 'column', name, column);
      if (isKey) primary.push(name);
    }
    requireThat(
      primary.length <= 1 && !(primary.length && def.primaryKey),
      'invalid_primary_key',
      'Declare composite keys with primaryKey.columns',
    );
    if (def.primaryKey || primary.length)
      this.create(table, 'primaryKey', def.primaryKey?.name ?? `pk_${table.name}`, {
        columns: def.primaryKey?.columns ?? primary,
      });
    for (const [name, field] of Object.entries(def.columns)) {
      if (field.unique)
        this.create(table, 'unique', `uk_${table.name}_${name}`, { columns: [name] });
      if (field.index)
        this.create(table, 'index', `idx_${table.name}_${name}`, { columns: [name] });
      if (field.check)
        this.create(table, 'check', `ck_${table.name}_${name}`, { expression: field.check }, name);
    }
    for (const [name, key] of Object.entries(def.uniques ?? {}))
      this.create(table, 'unique', name, key);
    for (const [name, relation] of Object.entries(def.relations ?? {})) {
      const parent = resolveTable(this.objects, relation.target, table.schema);
      const pk = children(this.objects, parent.id).find((o) => o.kind === 'primaryKey');
      const ref =
        relation.join?.referencedColumn ??
        (pk?.definition.columns.length === 1 ? pk.definition.columns[0] : undefined);
      requireThat(ref, 'invalid_relation', 'A manyToOne shorthand requires one referenced column');
      const column = resolveMember(this.objects, 'column', ref, parent.id);
      const local = relation.join?.column ?? `${name}_${column.name}`;
      const type = { ...column.definition };
      delete type.comment;
      delete type.default;
      if ('identity' in type) delete type.identity;
      this.create(table, 'column', local, { ...type, nullable: relation.nullable ?? false });
      this.create(table, 'foreignKey', `fk_${table.name}_${name}`, {
        columns: [local],
        references: { table: { id: parent.id }, columns: [ref] },
        onDelete: relation.onDelete ?? 'noAction',
        onUpdate: relation.onUpdate ?? 'noAction',
      });
      if (relation.index)
        this.create(table, 'index', `idx_${table.name}_${name}`, { columns: [local] });
    }
    for (const [name, fk] of Object.entries(def.foreignKeys ?? {}))
      this.create(table, 'foreignKey', name, fk);
    for (const [name, check] of Object.entries(def.checks ?? {}))
      this.create(table, 'check', name, check);
    for (const [name, index] of Object.entries(def.indexes ?? {}))
      this.create(table, 'index', name, index);
  }
  private drop(item: CatalogObject) {
    const owned = item.kind === 'table' ? children(this.objects, item.id) : [];
    const ids = new Set([item.id, ...owned.map((o) => o.id)]);
    const blocking = this.objects.filter(
      (o) => !ids.has(o.id) && o.dependencies.some((d) => ids.has(d)),
    );
    if (blocking.length)
      throw new ProtocolError(
        'dependency_exists',
        blocking.map((o) => o.name).join(', '),
        '',
        blocking.map(({ id, kind, name }) => ({ id, kind, name })),
      );
    for (const child of owned.reverse()) this.record('drop', child);
    this.record('drop', item);
  }
  private child(op: ChildOperation, scope?: Table) {
    const [kind, action] = op.op.split('.') as [ChildKind, string];
    let table = op.table ? resolveTable(this.objects, op.table) : scope;
    requireThat(
      !scope || table?.id === scope.id,
      'scope_mismatch',
      'Cannot change the enclosing table',
    );
    if ('definition' in op) {
      requireThat(table, 'missing_table', op.name);
      return this.create(table, kind, op.name, op.definition);
    }
    let ref = op.target;
    if (typeof ref === 'object' && 'table' in ref) {
      requireThat(kind === 'column' && 'column' in ref, 'invalid_target', op.op);
      const explicit = resolveTable(this.objects, ref);
      requireThat(!table || table.id === explicit.id, 'scope_mismatch', op.op);
      table = explicit;
      ref = ref.column;
    }
    const member = resolveMember(this.objects, kind, ref, table?.id);
    table ??= resolveTable(this.objects, { id: member.tableId });
    if (action === 'drop') return this.drop(member);
    if ('name' in op) return this.record('rename', { ...member, name: op.name });
    const changes = 'changes' in op ? (op.changes ?? {}) : {};
    const unset = op.op === 'column.alter' ? (op.unset ?? []) : [];
    requireThat(Object.keys(changes).length + unset.length > 0, 'empty_change', op.op);
    const definition: Record<string, unknown> = { ...member.definition, ...changes };
    if (member.kind === 'column' && 'type' in changes && changes.type !== member.definition.type) {
      for (const key of ['precision', 'scale', 'length', 'values', 'timezone'])
        if (!Object.hasOwn(changes, key)) delete definition[key];
    }
    for (const key of unset) {
      requireThat(!Object.hasOwn(changes, key), 'conflicting_change', key);
      delete definition[key];
    }
    const parsed = definitions[kind].safeParse(definition);
    if (!parsed.success) validationError(parsed.error);
    this.record(
      'alter',
      bindMember(this.objects, table, { ...member, definition: parsed.data } as Member),
    );
  }
  apply(op: Operation) {
    switch (op.op) {
      case 'table.create': {
        const table: Table = {
          kind: 'table',
          schema: op.schema ?? 'public',
          id: `obj_${this.nextId()}`,
          name: op.name,
          dependencies: [],
          ...(op.definition.comment !== undefined ? { comment: op.definition.comment } : {}),
        };
        this.record('create', table);
        return this.expand(table, op.definition);
      }
      case 'table.rename':
        return this.record('rename', { ...resolveTable(this.objects, op.target), name: op.name });
      case 'table.drop':
        return this.drop(resolveTable(this.objects, op.target));
      case 'table.alter': {
        const table = resolveTable(this.objects, op.target);
        requireThat(op.changes || op.operations?.length, 'empty_change', op.op);
        if (op.changes) {
          const next = { ...table };
          if (op.changes.comment === null) delete next.comment;
          else next.comment = op.changes.comment;
          this.record('alter', next);
        }
        for (const [index, child] of (op.operations ?? []).entries())
          atOperation(index, () => this.child(child, table));
        return;
      }
      default:
        return this.child(op);
    }
  }
  validate() {
    for (const table of this.objects) {
      if (table.kind !== 'table') continue;
      const members = children(this.objects, table.id);
      requireThat(
        members.some((o) => o.kind === 'column'),
        'empty_table',
        table.name,
      );
      for (const item of members) {
        const validated = bindMember(this.objects, table, item);
        requireThat(
          validated.dependencies.join() === item.dependencies.join(),
          'dependency_changed',
          item.name,
        );
      }
    }
  }
}

function atOperation(index: number, fn: () => void) {
  try {
    fn();
  } catch (e) {
    if (e instanceof ProtocolError)
      throw new ProtocolError(
        e.code,
        e.message,
        ['operations', index, ...(e.path ? [e.path] : [])].join('.'),
        e.dependencies,
      );
    throw e;
  }
}

export function applyChangeSet(catalog: Catalog, input: unknown): ChangeResult {
  const parsed = parseChangeSet(input);
  const id = parsed.id ?? globalThis.crypto.randomUUID();
  const prior = Object.hasOwn(catalog.applied, id) ? catalog.applied[id] : undefined;
  const baseRevision = parsed.baseRevision ?? prior?.baseRevision ?? catalog.revision;
  const changeset = { ...parsed, id, baseRevision };
  const digest = sha256Hex(
    JSON.stringify({ ...changeset, id: undefined, baseRevision: undefined }),
  );
  if (prior) {
    requireThat(prior.digest === digest && prior.baseRevision === baseRevision, 'id_conflict', id);
    return { catalog, changeset, operations: [] };
  }
  requireThat(
    changeset.baseRevision === catalog.revision,
    'stale_revision',
    String(changeset.baseRevision),
  );
  const draft = new Draft(catalog, id);
  for (const [i, operation] of parsed.operations.entries()) {
    atOperation(i, () => draft.apply(operation));
  }
  draft.validate();
  return {
    catalog: {
      revision: catalog.revision + 1,
      objects: draft.objects,
      applied: { ...catalog.applied, [id]: { digest, baseRevision } },
    },
    changeset,
    operations: draft.log,
  };
}
