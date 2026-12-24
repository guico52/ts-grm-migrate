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

export function dependenciesOf(catalog: Catalog, id: string, recursive = false): CatalogObject[] {
  requireThat(
    catalog.objects.some((o) => o.id === id),
    'unknown_object',
    id,
  );
  const seen = new Set([id]);
  const result: CatalogObject[] = [];
  do {
    const incoming = catalog.objects.filter(
      (o) => !seen.has(o.id) && o.dependencies.some((k) => seen.has(k)),
    );
    if (!incoming.length) break;
    for (const o of incoming) {
      seen.add(o.id);
      result.push(o);
    }
  } while (recursive);
  return result;
}

export function queryCatalog(catalog: Catalog, input: CatalogQuery | string) {
  const query = parseQuery(input);
  const objects = catalog.objects;
  switch (query.op) {
    case 'table.get': {
      const table = resolveTable(objects, query.target);
      return { revision: catalog.revision, items: [table, ...children(objects, table.id)] };
    }
    case 'object.dependencies': {
      const ref = query.target;
      const id =
        'id' in ref
          ? ref.id
          : resolveMember(objects, 'column', ref.column, resolveTable(objects, ref).id).id;
      return { revision: catalog.revision, items: dependenciesOf(catalog, id, query.recursive) };
    }
    case 'object.list': {
      const candidates = query.table
        ? children(objects, resolveTable(objects, query.table).id)
        : objects;
      return {
        revision: catalog.revision,
        items: candidates.filter((o) => !query.objectKind || o.kind === query.objectKind),
      };
    }
  }
}
