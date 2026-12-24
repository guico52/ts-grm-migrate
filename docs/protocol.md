# JSON operation protocol v1 (preview)

English | [简体中文](zh-CN/protocol.md)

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

## Persist and compile revisions

After building the checkout, run `node docs/examples/orders.history.mjs`. The [example](examples/orders.history.mjs) creates the orders schema, renames the table and a column twice, then creates a new column under the original name. The foreign key remains bound to the renamed column.

Use `new FileOperationStore(directory)` from `ts-grm-migrate/operation-store` in Node.js. The `OperationStore` interface exposes `load()` returning `{ catalog, logs }` and `append(log)` returning `{ catalog, appended }`. Append the output of `operationLog(base, result)` for a newly accepted revision. The store writes one numbered `.operation.json` file per revision, using an atomic hard link on a supporting filesystem. Repeating the same log returns `appended: false`. A conflicting writer receives `stale_revision`.

Use `replayHistory(logs, revision)` to inspect a past catalog. `compileHistory(logs, dialect, { fromRevision: 1, toRevision: 3 })` returns a target catalog and separate plans for revisions 2 and 3. The default range starts at zero and ends at the latest revision. Both APIs verify the entire chain, including revisions outside the selected range. A missing middle revision fails validation. Detecting truncation of the last revision requires an independently retained head or digest.

The operation store records logical changes only. It does not update deployment history or execute SQL. Verify the target database matches the starting revision. Inspect each plan against its own starting state, after deploying the preceding revision.

The published JSON Schema documents cover [change sets](schemas/changeset.schema.json), [queries](schemas/query.schema.json), [catalogs](schemas/catalog.schema.json) and [operation logs](schemas/operation-log.schema.json). After building, run `node scripts/export-protocol-schemas.mjs` to regenerate them. Semantic validation and digest checks still require the protocol APIs.

## Operations

| Object | Supported actions | Notes |
| --- | --- | --- |
| table | create, alter, rename, drop | Defaults to schema `public`. Contains at least one column at commit. |
| column | create, alter, rename, drop | Required unless `nullable: true`. Use `unset` for default, comment or identity removal. |
| primaryKey, unique | create, alter, rename, drop | Ordered column list. At most one primary key per table. |
| foreignKey | create, alter, rename, drop | Reference an existing primary or unique key in order. |
| check | create, alter, rename, drop | Typed comparisons and boolean combinations. |
| index | create, alter, rename, drop | Ordered columns with optional asc/desc and uniqueness. |

Table names resolve in the indicated namespace. A short member name uses the enclosing table. Supply `table` on a standalone member operation, a qualified column target, or an identity reference `{"id":"…"}` for an existing member. Names use exact comparisons. The dialect compiler checks physical name collisions and identifier lengths.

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

Use `ts-grm-migrate/compiler` for an offline preview against a known catalog. The compiler accepts a JSON string or a parsed document. Compilation never opens a database. The optional inspection and SQLite execution functions accept an existing connection.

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

Both calls return the next logical `catalog`, the complete atomic `operations`, the chosen `dialect` and an ordered array of SQL `statements` without terminators. `compileChangeSet` also returns the normalized `changeset`. A retry against the resulting catalog emits no SQL. Keep the previous catalog until deployment succeeds. Use a catalog that describes the actual starting database, including the names assigned to constraints.

## Execution and risk review

1. Compile from a change set or a verified log. Keep the same change ID when retrying. The selected database schema must already exist.
2. Review `steps` in order. Each has an `id`, `phase`, `operationIds`, `dependsOn` and one or more `statements`. Dependencies form a serial chain. The planner can detach affected keys and indexes before alterations, restore them afterwards and install server foreign keys last. New tables use their final definitions. Adjacent renames of one ID become one statement. Name swaps retain their intermediate names.
3. Review `risks`, `warnings` and `drops`. The last array flags physical table and column removals. Each risk carries a code, object ID and originating operation ID. A destructive change requires review even on an empty table.
4. Optionally call `await inspectDdlPlan(plan, connection)` using a read-only adapter with `query(sql)` returning a promise of `{ rows }`. It returns a new `{ status, risks }` report. It leaves the plan unchanged. Inspectors count NULLs, duplicate groups, orphan rows, CHECK violations, oversized values and some numeric conversions using the names that existed before any renames. A probe can scan an entire table. Concurrent writes can invalidate a result.
5. Resolve blocked or unknown checks and review the remaining risks before running any DDL. Compilation and inspection alone never deploy changes. Use one connection and execute each SQL string separately, in order. Advance the saved catalog only after verifying success.

| Status in descending priority | Meaning |
| --- | --- |
| `blocked` | A count is positive. Resolve the conflicting data first. |
| `unknown` | A probe is pending, unavailable, failed, or cannot model the change. |
| `review` | Manual assessment is needed for operations such as drops, type changes, copies and implicit commits. |
| `clear` | No outstanding risk was detected by these checks. Drift, permissions, locks and concurrent changes still matter. |

The built-in inspector and SQLite runner accept only locally compiled plans. Serialize an operation log for transport, validate it and recompile at the destination. A log checksum detects accidental modification and does not establish authorization. SQL in an external plan must never be treated as trusted input.

### Dialect boundaries

| Dialect | Logical `public` maps to | Transaction mode | Behavior |
| --- | --- | --- | --- |
| `postgres` | `public` | `transactional` | Schema-qualified DDL, identity, JSONB, comments and native renames. Type changes need an assignment or implicit cast. |
| `sqlite` | Main database | `transactional` or `sqlite_guarded` | Inline foreign keys, single integer identity primary key, index replacement and optional guarded copies. Only the default logical schema is supported. |
| `mysql` | Current database | `implicit_commit` | InnoDB, AUTO_INCREMENT, full definitions on [MODIFY](https://dev.mysql.com/doc/refman/8.4/en/alter-table.html) and separate DROP forms for keys and checks. Target MySQL 8.0.16 or later with enforced checks. |
| `mssql` | `dbo` | `transactional` | Bracket quoting, Unicode literals, IDENTITY, ID-based default constraint names and [sp_rename](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-rename-transact-sql). Comments remain in the catalog. |
| `oracle` | Current user | `implicit_commit` | Quoted names, NUMBER, VARCHAR2, identity, comments, [constraints](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/constraint.html) and MODIFY. Use an Oracle installation with 128-byte identifier support. |

For `transactional` server plans the caller controls the transaction. For `implicit_commit` plans prepare recovery checkpoints and record each successful statement. After a partial failure, compare the actual database to the starting catalog before retrying. Replaying a plan blindly can repeat a committed change.

Unsupported operations fail compilation with `unsupported_ddl`. Examples include Oracle ON UPDATE actions and TIME columns, SQL Server RESTRICT, MySQL SET DEFAULT, backslash literals with unknown MySQL SQL mode and unsupported identity changes. Physical name collisions raise `physical_name_conflict`. Explicit schema names other than `public` are quoted as supplied on server dialects.

### SQLite table rebuilds

Both compiler functions accept a fourth argument `{ sqliteRebuild: true }`. Leave it off to reject changes requiring a copy. SQLite stores dates, times, UUIDs and JSON as text. NUMERIC affinity cannot guarantee fixed precision. Timezone-aware timestamps and fixed-width padding are rejected.

For a reviewed guarded plan, call `executeSqlitePlan(db, plan)` on a dedicated, idle, synchronous better-sqlite3 connection. Never concatenate the statement list for a guarded plan. The runner preserves the connection's foreign-key mode, opens an immediate transaction, checks source definitions and indexes against compiler output, copies retained columns by ID, restores indexes and checks foreign keys before commit. It preserves a surviving AUTOINCREMENT high-water mark and ordinary hidden rowids when accessible. A failure rolls back the transaction.

The guard is conservative. Temporary objects, views, triggers, unmanaged indexes, schema mismatches, unsafe connection modes and conversions needing a custom backfill may prevent a copy. Resolve these conditions separately. No automatic cast or data repair is attempted. See [SQLite's generalized ALTER TABLE procedure](https://www.sqlite.org/lang_altertable.html#otheralter).
