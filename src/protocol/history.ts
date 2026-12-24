import { z } from 'zod';
import { sha256Hex } from '../support/sha256.js';
import { type AtomicOperation, type ChangeResult, Draft } from './apply.js';
import { bindMember } from './bind.js';
import { type Catalog, type CatalogObject, emptyCatalog, resolveTable } from './catalog.js';
import { canonical, documentValue, ProtocolError, requireThat, validationError } from './input.js';
import { definitions, id, name, PROTOCOL_VERSION } from './language.js';

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const revision = z.int().nonnegative();
const base = { id, name, dependencies: z.array(id) };
const object = z.union([
  z.strictObject({
    ...base,
    kind: z.literal('table'),
    schema: name,
    comment: z.string().optional(),
  }),
  ...Object.entries(definitions).map(([kind, definition]) =>
    z.strictObject({ ...base, kind: z.literal(kind), tableId: id, definition }),
  ),
]);
const catalogDocument = z.strictObject({
  revision,
  objects: z.array(object),
  applied: z.record(id, z.strictObject({ digest: hash, baseRevision: revision })),
});
const envelope = z.strictObject({
  protocolVersion: z.literal(PROTOCOL_VERSION),
  kind: z.literal('operationLog'),
  id,
  baseRevision: revision,
  changeDigest: hash,
  baseDigest: hash,
  resultDigest: hash,
  digest: hash,
  operations: z
    .array(
      z.strictObject({
        id: hash,
        op: z
          .string()
          .regex(
            /^(table|column|primaryKey|unique|foreignKey|check|index)\.(create|alter|rename|drop)$/,
          ),
        target: z.strictObject({ id }),
        before: object.optional(),
        after: object.optional(),
      }),
    )
    .min(1),
});
export type OperationLog = Omit<z.infer<typeof envelope>, 'operations'> & {
  operations: readonly AtomicOperation[];
};
export function catalogSchema() {
  return z.toJSONSchema(catalogDocument, { reused: 'ref', io: 'input' });
}
export function operationLogSchema() {
  return z.toJSONSchema(envelope, { reused: 'ref', io: 'input' });
}
const encode = (data: unknown) => JSON.stringify(canonical(data));
const fingerprint = (data: unknown) => sha256Hex(encode(data));

function verifyBinding(objects: readonly CatalogObject[], item: CatalogObject) {
  if (item.kind === 'table') {
    requireThat(!item.dependencies.length, 'invalid_history', item.name);
    return;
  }
  const bound = bindMember(objects, resolveTable(objects, { id: item.tableId }), item);
  requireThat(
    encode(bound) === encode(item),
    'invalid_history',
    `Expected bound references and defaults for ${item.name}`,
  );
}

/** Validate a serialized catalog before using any of its fields to render SQL. */
export function parseCatalog(input: unknown): Catalog {
  const parsed = catalogDocument.safeParse(documentValue(input));
  if (!parsed.success) validationError(parsed.error);
  const catalog = parsed.data as Catalog;
  const revisions = Object.values(catalog.applied).map((record) => record.baseRevision);
  requireThat(
    revisions.length === catalog.revision &&
      new Set(revisions).size === revisions.length &&
      revisions.every((n) => n < catalog.revision),
    'invalid_history',
    'Expected a contiguous revision history',
  );
  const draft = new Draft({ ...catalog, objects: [] }, 'validation');
  for (const item of catalog.objects) {
    requireThat(item.id.startsWith('obj_'), 'invalid_identity', item.id);
    draft.record('create', item);
  }
  for (const item of catalog.objects) verifyBinding(catalog.objects, item);
  draft.validate();
  return catalog;
}

/** Save ID-bound operations independently of name resolution and shorthand expansion. */
export function operationLog(base: Catalog, result: ChangeResult): OperationLog {
  const { catalog, changeset, operations } = result;
  const { id, baseRevision } = changeset;
  requireThat(
    operations.length &&
      baseRevision === base.revision &&
      catalog.revision === baseRevision + 1 &&
      catalog.applied[id]?.baseRevision === baseRevision,
    'invalid_history',
    'Expected a new revision',
  );
  const body = {
    protocolVersion: PROTOCOL_VERSION,
    kind: 'operationLog',
    id,
    baseRevision,
    operations,
    changeDigest: catalog.applied[id]!.digest,
    baseDigest: fingerprint(base),
    resultDigest: fingerprint(catalog),
  } as const;
  return { ...body, digest: fingerprint(body) };
}

export function replayOperations(base: Catalog, input: unknown): Catalog {
  return replayBound(base, input).catalog;
}

export function replayBound(
  base: Catalog,
  input: unknown,
): Pick<ChangeResult, 'catalog' | 'operations'> {
  return replayParsed(base, parseOperationLog(input));
}

/** Validate the envelope and its digest. Replay verifies the state transition. */
export function parseOperationLog(input: unknown): OperationLog {
  const parsed = envelope.safeParse(documentValue(input));
  if (!parsed.success) validationError(parsed.error);
  const { digest, ...log } = parsed.data as OperationLog;
  requireThat(fingerprint(log) === digest, 'invalid_history', 'Operation log content changed');
  return { ...log, digest };
}

function replayParsed(
  base: Catalog,
  log: OperationLog,
): Pick<ChangeResult, 'catalog' | 'operations'> {
  if (fingerprint(base) === log.resultDigest) return { catalog: base, operations: [] };
  requireThat(
    log.baseRevision === base.revision &&
      fingerprint(base) === log.baseDigest &&
      !Object.hasOwn(base.applied, log.id),
    'stale_revision',
    log.id,
  );
  const draft = new Draft(base, log.id);
  for (const event of log.operations) {
    const { before, after } = event;
    const item = after ?? before;
    requireThat(item && event.target.id === item.id, 'invalid_history', event.id);
    const action = !before
      ? 'create'
      : !after
        ? 'drop'
        : event.op.endsWith('.rename')
          ? 'rename'
          : 'alter';
    if (action === 'create')
      requireThat(item.id === `obj_${event.id}`, 'invalid_identity', item.name);
    if (before && after) {
      requireThat(
        before.kind === after.kind && before.id === after.id,
        'invalid_identity',
        item.name,
      );
      requireThat(
        before.kind === 'table'
          ? after.kind === 'table' && before.schema === after.schema
          : after.kind !== 'table' && before.tableId === after.tableId,
        'invalid_history',
        item.name,
      );
      if (action === 'alter') requireThat(before.name === after.name, 'invalid_history', event.id);
      if (action === 'rename')
        requireThat(
          encode({ ...before, name: after.name }) === encode(after),
          'invalid_history',
          event.id,
        );
    }
    // Even a short-lived definition can become an intermediate SQL statement.
    if (after && action !== 'rename') verifyBinding(draft.objects, after);
    draft.record(action, item);
    requireThat(encode(draft.log.at(-1)) === encode(event), 'invalid_history', event.id);
  }
  const catalog = parseCatalog({
    revision: base.revision + 1,
    objects: draft.objects,
    applied: {
      ...base.applied,
      [log.id]: { digest: log.changeDigest, baseRevision: base.revision },
    },
  });
  requireThat(fingerprint(catalog) === log.resultDigest, 'invalid_history', log.id);
  return { catalog, operations: draft.log };
}

export interface OperationHistory {
  readonly logs: readonly OperationLog[];
  readonly catalog: Catalog;
}

/** A history must form one consecutive chain. Unlike a request, a log cannot occur twice. */
export function readHistory(
  inputs: readonly unknown[],
  visit?: (
    base: Catalog,
    log: OperationLog,
    result: Pick<ChangeResult, 'catalog' | 'operations'>,
  ) => void,
): OperationHistory {
  requireThat(
    Array.isArray(inputs),
    'invalid_history',
    'Expected an ordered array of operation logs',
  );
  let catalog = emptyCatalog();
  const logs: OperationLog[] = [];
  for (const [index, input] of inputs.entries()) {
    try {
      const log = parseOperationLog(input);
      requireThat(log.baseRevision === index, 'invalid_history', `Expected base revision ${index}`);
      const result = replayParsed(catalog, log);
      requireThat(
        result.catalog.revision === index + 1,
        'invalid_history',
        'Revision did not advance',
      );
      visit?.(catalog, log, result);
      catalog = result.catalog;
      logs.push(log);
    } catch (error) {
      if (error instanceof ProtocolError)
        throw new ProtocolError(
          error.code,
          error.message,
          `logs.${index}${error.path ? `.${error.path}` : ''}`,
          error.dependencies,
        );
      throw error;
    }
  }
  return { logs, catalog };
}

/** Reconstruct a historical revision and verify the entire supplied chain. */
export function replayHistory(inputs: readonly unknown[], through?: number): Catalog {
  requireThat(
    Array.isArray(inputs),
    'invalid_history',
    'Expected an ordered array of operation logs',
  );
  const revision = through ?? inputs.length;
  requireThat(
    Number.isSafeInteger(revision) && revision >= 0 && revision <= inputs.length,
    'invalid_revision',
    String(revision),
  );
  let selected = emptyCatalog();
  readHistory(inputs, (_base, _log, result) => {
    if (result.catalog.revision === revision) selected = result.catalog;
  });
  return selected;
}
