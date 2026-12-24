import { parseQuery, requireThat } from './input.js';
import type { CatalogQuery, ChildKind, Definition, Reference, TableReference } from './language.js';

type Base = {
  readonly id: string;
  readonly name: string;
  readonly dependencies: readonly string[];
};
export type Table = Base & {
  readonly kind: 'table';
  readonly schema: string;
  readonly comment?: string;
};
export type Member<K extends ChildKind = ChildKind> = {
  [P in K]: Base & {
    readonly kind: P;
    readonly tableId: string;
    readonly definition: Definition<P>;
  };
}[K];
export type CatalogObject = Table | Member;
export interface Catalog {
  readonly revision: number;
  readonly objects: readonly CatalogObject[];
  readonly applied: Readonly<Record<string, { digest: string; baseRevision: number }>>;
}
export function emptyCatalog(): Catalog {
  return { revision: 0, objects: [], applied: {} };
}

export function resolveTable(
  objects: readonly CatalogObject[],
  ref: TableReference,
  scope = 'public',
): Table {
  const table = objects.find(
    (o): o is Table =>
      o.kind === 'table' &&
      (typeof ref === 'string'
        ? o.schema === scope && o.name === ref
        : 'id' in ref
          ? o.id === ref.id
          : o.schema === (ref.schema ?? scope) && o.name === ref.table),
  );
  requireThat(table, 'unknown_table', JSON.stringify(ref));
  return table;
}

export function resolveMember<K extends ChildKind>(
  objects: readonly CatalogObject[],
  kind: K,
  ref: Reference,
  tableId?: string,
): Member<K> {
  requireThat(
    tableId || typeof ref !== 'string',
    'missing_table',
    'A name requires a table context',
  );
  const object = objects.find(
    (o) =>
      o.kind !== 'table' &&
      o.kind === kind &&
      (!tableId || o.tableId === tableId) &&
      (typeof ref === 'string' ? o.name === ref : o.id === ref.id),
  );
  requireThat(object, 'unknown_object', `${kind} ${JSON.stringify(ref)}`);
  return object as Member<K>;
}

export function children(objects: readonly CatalogObject[], tableId: string) {
  return objects.filter((o): o is Member => o.kind !== 'table' && o.tableId === tableId);
}

export function dependenciesOf(
  catalog: Catalog,
  id: string,
  recursive = false,
  direction: 'incoming' | 'outgoing' = 'incoming',
): CatalogObject[] {
  requireThat(
    catalog.objects.some((o) => o.id === id),
    'unknown_object',
    id,
  );
  const seen = new Set([id]);
  const result: CatalogObject[] = [];
  do {
    const outgoing =
      direction === 'outgoing'
        ? new Set(catalog.objects.filter((o) => seen.has(o.id)).flatMap((o) => o.dependencies))
        : undefined;
    const incoming = catalog.objects.filter(
      (o) =>
        !seen.has(o.id) &&
        (outgoing ? outgoing.has(o.id) : o.dependencies.some((k) => seen.has(k))),
    );
    if (!incoming.length) break;
    for (const o of incoming) {
      seen.add(o.id);
      result.push(o);
    }
  } while (recursive);
  return result;
}

function findItems(catalog: Catalog, query: CatalogQuery): readonly CatalogObject[] {
  const objects = catalog.objects;
  switch (query.op) {
    case 'table.get': {
      const table = resolveTable(objects, query.target);
      return [table, ...children(objects, table.id)];
    }
    case 'table.find':
      return objects.filter(
        (o) =>
          o.kind === 'table' &&
          o.name === query.where.name &&
          (!query.where.schema || o.schema === query.where.schema),
      );
    case 'object.dependencies': {
      const ref = query.target;
      const id =
        typeof ref === 'string'
          ? resolveTable(objects, ref).id
          : 'id' in ref
            ? ref.id
            : 'column' in ref
              ? resolveMember(objects, 'column', ref.column, resolveTable(objects, ref).id).id
              : resolveTable(objects, ref).id;
      return dependenciesOf(catalog, id, query.recursive, query.direction);
    }
  }
  const kind =
    query.op === 'object.list'
      ? query.objectKind
      : (query.op.split('.')[0] as CatalogObject['kind']);
  if (query.op !== 'object.list' && query.op.endsWith('.get') && query.target !== undefined) {
    const ref = query.target;
    const parent = 'table' in query && query.table ? resolveTable(objects, query.table) : undefined;
    const qualified = typeof ref === 'object' && 'table' in ref ? ref : undefined;
    const explicit = qualified ? resolveTable(objects, qualified) : undefined;
    requireThat(!parent || !explicit || parent.id === explicit.id, 'scope_mismatch', query.op);
    if (typeof ref === 'object' && 'table' in ref) {
      requireThat(kind === 'column' && 'column' in ref, 'invalid_target', query.op);
      return [resolveMember(objects, kind, ref.column, explicit!.id)];
    }
    requireThat(kind && kind !== 'table', 'invalid_target', query.op);
    return [resolveMember(objects, kind, ref, parent?.id)];
  }
  const table = query.op === 'object.list' ? query.table : query.target;
  const where = 'where' in query ? query.where : undefined;
  const parent = where?.references ? resolveTable(objects, where.references) : undefined;
  const candidates = table ? children(objects, resolveTable(objects, table).id) : objects;
  return candidates.filter((o) => {
    if (kind && kind !== o.kind) return false;
    if (where?.name && o.name !== where.name) return false;
    if (where?.type && (o.kind !== 'column' || o.definition.type !== where.type)) return false;
    if (
      where?.nullable !== undefined &&
      (o.kind !== 'column' || o.definition.nullable !== where.nullable)
    )
      return false;
    if (parent) {
      if (o.kind !== 'foreignKey') return false;
      const ref = o.definition.references.table;
      return typeof ref === 'object' && 'id' in ref && ref.id === parent.id;
    }
    return true;
  });
}

export function queryCatalog(
  catalog: Catalog,
  input: CatalogQuery & { select?: undefined },
): { revision: number; items: readonly CatalogObject[] };
export function queryCatalog(
  catalog: Catalog,
  input: CatalogQuery | string,
): { revision: number; items: readonly (CatalogObject | Record<string, unknown>)[] };
export function queryCatalog(catalog: Catalog, input: CatalogQuery | string) {
  const query = parseQuery(input);
  const items = findItems(catalog, query);
  const fields = query.select && Object.keys(query.select);
  if (!fields) return { revision: catalog.revision, items };
  requireThat(fields.length, 'invalid_selection', 'Select at least one property');
  return {
    revision: catalog.revision,
    items: items.map((item) => {
      const source = item.kind === 'table' ? item : { ...item.definition, ...item };
      return Object.fromEntries(
        fields.filter((k) => Object.hasOwn(source, k)).map((k) => [k, Reflect.get(source, k)]),
      );
    }),
  };
}
