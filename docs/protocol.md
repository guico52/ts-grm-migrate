# JSON operation protocol v1 (preview)

The `ts-grm-migrate/protocol` entry edits an in-memory catalog. It does not open a database, load ts-grm, generate migrations or change the default CLI. The preview API can change before release. See the [runnable example](../README.md#json-operations-preview) and [orders fixture](examples/orders.changeset.json).

## Client contract

1. Start with `emptyCatalog()` at revision 0. Give each change set a unique `id` and pin its `baseRevision` when sharing a draft. An omitted ID uses `crypto.randomUUID()` in Node or a secure browser context.
2. Pass a JSON string or a parsed document to `applyChangeSet(catalog, input)`. Pass the original text to detect duplicate keys. The engine validates the document, expands shorthands and resolves each operation against the state left by previous operations in that request.
3. Keep the returned `catalog` only on success. One accepted change set advances the revision once. Treat catalogs and operation records as immutable. The returned `operations` have object IDs, dependencies and before/after state for inspection.
4. Save the returned `changeset` with its assigned ID and base revision for replay against the same starting state and protocol implementation. An exact retry on an already updated catalog returns zero operations. A changed payload under the same ID fails with `id_conflict`. A new change against an old revision fails with `stale_revision`.

Object IDs are derived from the change ID and the creation operation's ordinal. Object keys are sorted before expansion. Array order is significant. Use unique change IDs across clients. A newly created object gets a new identity even if it reuses an old name.

## Replay by object ID

```js
import { applyChangeSet, emptyCatalog, operationLog, replayOperations } from 'ts-grm-migrate/protocol';

const base = emptyCatalog();
const result = applyChangeSet(base, orders); // the orders fixture, as JSON text
const text = JSON.stringify(operationLog(base, result));
const restored = replayOperations(base, text);
```

Store one log per accepted revision. Replay checks the version, content digest, base snapshot, individual operation IDs, before images and final snapshot. It consumes the bound objects directly, so name reuse and changes in shorthand expansion do not retarget old references. Replaying onto the exact resulting state is a no-op. Digests detect accidental edits and do not authenticate a publisher. Use `parseCatalog()` to check a serialized snapshot before use.

## Operations

| Object | Supported actions | Notes |
| --- | --- | --- |
| table | create, alter, rename, drop | Defaults to schema `public`. Contains at least one column at commit. |
| column | create, alter, rename, drop | Required unless `nullable: true`. Use `unset` for default, comment or identity removal. |
| primaryKey, unique | create, alter, rename, drop | Ordered column list. At most one primary key per table. |
| foreignKey | create, alter, rename, drop | Reference an existing primary or unique key in order. |
| check | create, alter, rename, drop | Typed comparisons and boolean combinations. |
| index | create, alter, rename, drop | Ordered columns with optional asc/desc and uniqueness. |

Table names resolve in the indicated namespace. A short member name uses the enclosing table. Supply `table` on a standalone member operation, a qualified column target, or an identity reference `{"id":"…"}` for an existing member. Names use exact comparisons. Identifier folding and database-specific limits belong to future dialect compilation.

```json
{
  "protocolVersion": 1,
  "kind": "changeset",
  "id": "edit-orders",
  "baseRevision": 1,
  "operations": [
    {
      "op": "table.alter",
      "target": "orders",
      "operations": [
        { "op": "column.rename", "target": "user_id", "name": "buyer_id" },
        { "op": "column.rename", "target": "buyer_id", "name": "member_id" },
        { "op": "column.alter", "target": "status", "changes": { "length": 64 }, "unset": ["default"] },
        { "op": "index.create", "name": "idx_amount", "definition": { "columns": ["amount"] } }
      ]
    }
  ]
}
```

Create referenced objects first. An optional `columnOrder` must permute all explicitly declared columns. Inferred relation columns follow them. A table creation expands column flags (`primary`, `unique`, `index`, `check`) and `manyToOne` into physical members of the logical catalog. The relationship shorthand creates a fresh column using the referenced key type, an FK and an optional index. For composite keys or shared columns use explicit foreign keys. Dropping a table removes owned members. Explicitly remove incoming dependencies before dropping an object.

## Types and checks

Use `int16`, `int32`, `int64`, `float32`, `float64`, `decimal`, `string`, `fixedString`, `text`, `boolean`, `enum`, `date`, `time`, `timestamp`, `uuid` or `json`. Use a tagged decimal string for precision and a tagged int64 string beyond the safe integer range. Timestamp defaults accept `{"fn":"currentTimestamp"}`. A field check may use `{"self":true}`. Table checks use `{"column":"amount"}`. Combine comparisons (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`) with `and`, `or` and `not`. Expressions support arithmetic (`add`, `sub`, `mul`, `div`), string and numeric functions (`lower`, `upper`, `length`, `abs`, `coalesce`), `isNull`, `isNotNull`, `between`, `like`, `in` and `notIn`. Foreign keys require matching types including precision, scale and enum labels. Native SQL expressions and dialect-specific overrides are outside this preview.

## Queries and diagnostics

`queryCatalog(catalog, query)` returns `revision` and `items`. Use `table.get` for a table with its members, `object.list` with optional `table` and `objectKind`, or `object.dependencies` for incoming references. Set `direction` to `outgoing` for the reverse traversal. Use `table.find` with a name and optional schema, or member queries like `column.get` and `foreignKey.list`. A list supports exact `where` filters on name, type, nullable and referenced table. Supply `select: { name: true, type: true }` to project just those fields. A blocked deletion reports direct dependents in `ProtocolError.dependencies`.

```json
{
  "protocolVersion": 1,
  "kind": "query",
  "source": "working",
  "op": "object.dependencies",
  "target": { "table": "orders", "column": "member_id" },
  "recursive": true
}
```

`changeSetSchema()` and `querySchema()` export JSON Schema from the runtime definitions. `parseChangeSet()` and `parseQuery()` validate document structure. Reference binding, type compatibility and dependency checks run during application. Handle `ProtocolError.code` and `path` for client feedback. A failed change leaves the input catalog intact.

## Compile to DDL

Use `ts-grm-migrate/compiler` for an offline preview against a known catalog. The compiler accepts a JSON string or a parsed document. It never opens a database or executes SQL.

```js
import { readFileSync } from 'node:fs';
import { emptyCatalog, operationLog } from 'ts-grm-migrate/protocol';
import { compileChangeSet, compileOperationLog } from 'ts-grm-migrate/compiler';

const base = emptyCatalog();
const input = readFileSync('docs/examples/orders.changeset.json', 'utf8');
const pg = compileChangeSet(base, input, 'postgres');
const log = JSON.stringify(operationLog(base, pg));
const sqlite = compileOperationLog(base, log, 'sqlite');
for (const plan of [pg, sqlite]) {
  console.log(plan.dialect, plan.warnings, plan.drops);
  console.log(plan.statements.join(';\n'));
}
```

Both calls return the next logical `catalog`, the complete atomic `operations`, the chosen `dialect` and an ordered array of SQL `statements` without terminators. `compileChangeSet` also returns the normalized `changeset`. A retry against the resulting catalog emits no SQL. Keep the previous catalog until the corresponding deployment succeeds. A plan assumes the database matches that previous catalog. It cannot detect drift or predict whether existing rows satisfy a new constraint.

New tables use their final definitions. Creating and dropping the same new table emits no SQL. Existing tables follow operation order. Adjacent renames of one ID become one statement. Swaps through temporary names and dropping and recreating a name retain their distinct operations. The `drops` array flags emitted table and column removals by operation ID, quoted table and optional column name. Inspect type changes, new constraints and `warnings` separately.

| Capability | PostgreSQL | SQLite |
| --- | --- | --- |
| Tables, columns, primary and unique keys, structured checks, composite indexes with ASC/DESC | Qualified names in existing schemas | Default logical schema `public` |
| Foreign keys at creation | Added after all tables exist, including cycles | Inline. Enable `PRAGMA foreign_keys=ON` on the connection |
| Table and column rename or drop | Native | Native on modern SQLite with DROP COLUMN support |
| Add a column | Native | Nullable or a non-null constant default, no new identity |
| Modify a column | Type, nullability, defaults and comments. Type changes require an implicit or assignment cast | Metadata comments only |
| Modify an index | Rename or replace | Drop and recreate |
| Modify a constraint | Rename or replace. Remove dependent foreign keys first | Requires a table rebuild and is rejected |

Both dialects use text with a check for enums. Changing an existing identity or enum definition raises `unsupported_ddl`. SQLite accepts the default identity sequence on a single integer primary key, stores temporal values, UUIDs and JSON as text, and cannot guarantee fixed decimal precision. Timezone-aware timestamps and fixed-width padding are rejected on SQLite. Physical name collisions raise `physical_name_conflict`. No partial plan is returned on compilation errors.
