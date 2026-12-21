# Generating, reviewing and deploying migrations

[简体中文](zh-CN/workflows.md) · These instructions apply to the unreleased workspace build. See [compatibility](compatibility.md) for dependencies.

## Start or upgrade

For an empty project, use the sequence below. Use `memory` for SQLite. Server databases require local `podman` or `docker`, image access and loopback ports. Review and accept the SQL Server image license before using that target.

```sh
tgm generate -n init --preview
tgm generate -n init
tgm history --markdown
tgm verify --target memory
tgm deploy --strict --json
tgm status --strict --json
tgm diff
```

- Before deploying to an existing database, run `tgm validate --json` to check history. This command is read-only. Skip it when deploying to a new SQLite file that does not exist yet.

- Upgrading from alpha.11? Back up the database and migration directory. Run `validate`. Keep SQL bytes, IDs, checksums and `_migrations` intact. With models matching the history tip, run `tgm verify --target memory --init-snapshot`. A successful replay writes `<id>.snapshot.json`. Then change models and generate the next migration. Existing histories need no new baseline.
- For existing data without history, preview `tgm pull --tables PERSON,TEAM --out ./models.ts` before adding `--write`. Use `modelNames: { PERSON: 'Person' }`, `excludeTables` and dialect-specific `--schema` as needed. Check REVIEW messages, external references, association directions and inferred two-column join tables. A content hash protects local edits. Configure the models, run `check`, then `baseline` and initialize the snapshot as above. A push-only database has no creation history to replay.
- `generate` compares the last snapshot to models offline. One directory rename publishes `<id>.tgm/{migration.sql,snapshot.json}`. Commit the whole directory. Keep shared migrations immutable. Duplicate IDs, conflicting parents and invalid hashes stop history loading. Preview a merge with `generate --from <common-id> --preview` or `--from root --preview`. Only after confirming your suffix was never deployed, move it outside the directory, keep mainline history, regenerate and replay.
- `verify` provisions a fresh target and compares replay to the tip snapshot and the snapshot to models. It rejects application URLs. Run only trusted configuration, models and SQL. A disposable database cannot sandbox arbitrary code. `diff` uses the last applied ID, ignores pending migrations and stops if that checkpoint is missing. `check` compares the live database to current models.

## Review changes

```ts
// Physical names in defineConfig
renames: [{ from: 'PERSON', to: 'MEMBER' }, { table: 'MEMBER', from: 'NAME', to: 'LABEL' }],
metadata: { MEMBER: {
  indexes: [{ name: 'member_label', columns: ['LABEL', 'ID'] }],
  comments: { LABEL: 'Display label' },
} },
```

MySQL reads unique indexes as UNIQUE constraints. Review constraint changes before removing declarations. Map tables before columns or use `generate --interactive` to choose explicitly. Use generate and deploy for configured renames, then remove the mappings. Column comments require PostgreSQL or MySQL. Equivalent index or constraint name changes produce no DDL. Removing a declaration leaves manual indexes alone. Write explicit SQL where needed.

`plan --offline` prints ordered SQL and outstanding checks. Online `plan` probes NULLs, duplicate values, orphan references and length limits. Blocked or online unknown checks return 1. Concurrent writes can invalidate results. Review lock duration and disk usage for large indexes.

Expand with a nullable column and start dual writes. Backfill by primary key in committed batches. The predicate `WHERE display_name IS NULL` tracks remaining work across restarts. Report remaining rows after each batch. See the repository [SQLite example](../scripts/example-backfill.ts). Verify zero NULLs, switch reads, retire legacy writes, enforce constraints and finally drop obsolete columns.

## Custom SQL and recovery

`tgm create -n online --rollback` creates an editable SQL file and optional `rollback/<id>.sql`. Fill in reviewed SQL before deployment. Verify and initialize a new tip snapshot after manual files. For PostgreSQL concurrent index creation use a dedicated file.

```sql
-- tgm:transaction off
-- tgm:lock-timeout 4s
-- tgm:statement-timeout 60s
-- tgm:before select 1 as ok
-- tgm:after select count(*)::int as ok from pg_indexes where schemaname=current_schema() and indexname='author_partial'
create index concurrently author_partial on author(name) where age is not null;
```

Only PostgreSQL accepts the first three directives. Assertions require a single-line SELECT without semicolons returning one row with ok equal to 1, '1' or true. MySQL and Oracle can implicitly commit DDL. After interruptions, timeouts or bookkeeping failures, inspect status, actual objects and committed files. Only use `resolve --applied <id>` after confirming success. To retry, manually undo and verify partial changes before `resolve --rolled-back <id>`. It updates history only. Strict deployment drift leaves committed changes in place.

## Dialect boundaries

| Tested environment | Read | Generate and execute | Manual or refused |
| --- | --- | --- | --- |
| SQLite / better-sqlite3 | Keys, CHECK, partial indexes | Basic tables, guarded rebuild, copy, index restoration and FK check | Triggers, views and AUTOINCREMENT can block rebuilds. Memory replay refuses ATTACH and VACUUM |
| PostgreSQL 17 | Enum type names, partial indexes | Ordinary constraints, indexes, comments | Explicit USING for existing enums. Hand-write enum definitions and concurrent indexes |
| MySQL 8.4 | Character sets, collations | Ordinary InnoDB tables, indexes, comments | Stored generated columns supported. Virtual generated columns refused. Verify ALGORITHM=INPLACE and LOCK=NONE per operation |
| SQL Server 2022 | Identity, named defaults | Ordinary single-schema tables and constraints | Cross-schema FKs refused. Change Identity manually |
| Oracle Free 23 | Identity, ordinary constraints | Ordinary tables and indexes | Write Sequence SQL manually. Run PL/SQL blocks externally |

The schema engine preserves composite key order. Pull supports a narrower subset and filters non-selected tables before catalog parsing. Review complex references and CHECK expressions after catalog round trips. Verification covers managed objects. Keep shared history intact until fresh and populated upgrade copies prove equivalent schema, row values and future upgrades for both full and baseline paths. Run seed explicitly with unique keys and idempotent updates. Keep hooks in CI with separate retry records.

## Contracts and GitLab CI

`validate` permits pending files. `status --strict` requires none. `check` and `deploy --strict` fail on drift. These commands accept `--json` and exit 0 on success or 1 on failure. Read command, ok, exitCode and reason, allowing additional fields. Reasons are null, invalid_options, history_error, pending, drift or execution_error. Deployment adds durationMs and applied, with failedAt and recovery on file failures. Avoid parsing localized text.

History retains id, checksum, applied_at, rolled_back_at, failed, error and logs. Checkpoint version 1 includes dialect, id, parent, SQL prefix hash, body digest and a formatVersion 1 Schema snapshot. Hashes detect accidental edits and provide no authentication. Unknown formats stop loading. Back up before upgrading and verify with a compatible reader. Public TypeScript entry points are the package root and `ts-grm-migrate/ddl`. Map external fields into Schema, then use toSnapshot / fromSnapshot, SchemaDiffer, planRisks and dialect generators. The [standalone consumer](examples/adapter.ts) demonstrates browser bundling and Bun without ORM or drivers.

Use a trusted GitLab Runner with locked dependencies installed and a local Docker daemon. Restrict container access to reviewed code.

```yaml
verify_migrations:
  script:
    - npx --no-install tgm history --markdown > migrations.md
    - npx --no-install tgm verify --target docker
  artifacts:
    paths: [migrations.md]
```

### Reviewing SQL files

`plan` compares schemas. Use `plan --pending` against a readable database to validate history and display the exact pending SQL in order, including data-only changes. Keep its output private. Use `lint` offline for all files. Both report IDs, SHA-256 and numbered lexical classifications. Exit 1 requires inspection for anything beyond recognized simple table creation, including indexes, data changes, destructive operations and unknown constructs. Comments and quoted strings are tokenized, but procedural SQL and dialect extensions can obscure boundaries. This is a heuristic, never a safety certification. Neither command executes migration SQL.

### Deploying a reviewed plan

```sh
tgm plan --pending --out review.json
tgm verify --target memory --plan review.json
tgm deploy --require-plan review.json.verified.json
```

Use a readable database, even for an empty starting state. Initialize missing legacy snapshots before planning. Use docker or podman for servers. Keep each new JSON file in trusted CI storage. These checksums detect changes but provide no signature or authorization. The plan binds the dialect, schema scope, model, ordered SQL and snapshots, and applied prefix. It can be reused across equivalent databases. No SQL text or credentials are included. A review finding still writes the plan and exits 1. Inspect the SQL before continuing and pass `--accept-risk <reviewed digest>` on deploy only after approval. Never automatically approve the current digest. Under both locks, deploy checks the verified file and applied snapshot before executing migrations, then enforces strict drift checks after commit. Unexpected drift after commit requires investigation. Regenerate after any history change, including partial success.

### Editing before deployment

Run `tgm generate --draft -n init`, edit `<migrationsDir>/.drafts/<id>/migration.sql`, then run `tgm finalize --id <id> --target memory` (docker or podman for servers). Only finalize after reviewing the SQL. Drafts stay outside deployable history. Finalize replays the full prefix and edited draft in isolation, compares the model and publishes a new migration and snapshot. The draft remains available for inspection. A changed prefix requires a new draft. Never edit a sealed or shared migration. Review the finalized SQL with `plan --pending` before deployment.

### Machine-readable workflows

All operational commands support `--json`. Keep configuration and model imports silent. Avoid `--detail`, `--interactive` and `--markdown` in this mode. The CLI emits one summary and omits SQL, generated source and raw driver errors. Seed child streams are disabled and its exit code is preserved. Destructive confirmations are noninteractive. In addition to the common fields, inspect `reviews` for lint and pending plans, `risks` for model plans, `history` for migration history, `replayed` for verification, `differences` for diff, `migrationId` for new files and `tables` for pull. Additional failure reasons include `review_required`, `risk` and `cancelled`. A plan digest identifies the reviewed content and does not grant approval.

## Team workflows and production recovery (unreleased)

### Setup and review

After installing the dependencies, run `tgm init --dialect sqlite`. Other templates support postgres, mysql, mssql and oracle. Existing configuration and starter files are protected. Server templates read JSON connection settings from TGM_DATABASE. Review the model and configuration, run `tgm generate -n init`, then `sh tgm-ci.sh`. Investigate lint findings individually. Empty replay cannot establish data safety.

- `tgm graph --out history.html --other ../feature/migrations` shows the shared prefix and both branches offline. Omit --other for local execution order only.
- `tgm lint --sarif review.sarif` produces editor findings at lexical statement starts. File diagnostics use line one. Reports contain migration names and relative paths without SQL text.
- `tgm conflicts --other ../feature/migrations` checks object overlap, references and unknown SQL. Only after confirming the incoming suffix was never shared or deployed, run `tgm rebase --other ../feature/migrations --unpublished --target memory`. It replays both orders separately and creates an incoming draft only if the structures agree. Review the merged model before finalizing. Keep originals. Split data changes, policy headers and conflicts manually. Static analysis cannot infer every runtime dependency.
- Use `tgm pull --merge --out models.ts --write` from the first generation onward. Keep the adjacent `.tgm-bases/` directory. Git performs a three-way text merge, refusing conflicts or missing bases. Omit --write to preview. Type-check and reconcile the result.

### Controlled rollback

Back up first and exercise each `rollback/<id>.sql` on a copy. Run `tgm rollback --steps 2 --preview`, inspect the reverse order, then run `tgm rollback --steps 2 --digest <approved-digest>`. The default is one step. Alternatively use --to with the applied ID to retain, or root for all. Missing, empty or changed scripts prevent execution. Each script commits independently. On failure check status and actual rows. Use resolve --rolled-back after confirming the previous state or resolve --applied if the original migration remains fully effective. Repair partial changes first. Preview again after recovery. Rolled-back migrations become pending.

### Data backfills

Create the progress table with reviewed SQL. Exclude its physical name via excludeTables or model it explicitly. Unquoted Oracle table names are uppercase. Use transactional storage.

```sql
CREATE TABLE tgm_progress (
  job_id varchar(80) PRIMARY KEY,
  digest varchar(64) NOT NULL,
  position_value decimal(18,0) NOT NULL,
  finished int NOT NULL
);
```

Run `tgm data --id names --script ./names.mts --lockfile yarn.lock --batches 10 --json` until done is true. The default limit is one batch. Default-export an async DataBatch function taking the transaction connection and a cursor starting at zero. Return a strictly increasing safe integer, or null on completion. Use only idempotent DML on that connection. Each batch commits with its cursor. Resume with the same ID after interruption. A changed entry script or lockfile stops resumption. Use frozen installs and pin local helpers separately. Generate the progress migration with `tgm create -n progress --progress-table`, review and deploy it once. The default digest covers the entry script and lockfile. Include a dedicated helper tree with `--inputs DIR` (relative names and contents, no symlinks). Pin dependencies outside it separately. Use `--preview` to compute the digest offline without importing the job and `--digest SHA256` to enforce it before import. Avoid module-level writes, DDL, manual commits and external side effects.

### Deployment artifacts and compact history

`tgm bundle --plan review.json.verified.json --out deploy-dir --json` packages SQL, the frozen model, runtime and npm lock. Keep bundleDigest separately in trusted storage. Authenticate the artifact before running npm ci in its directory. Supply TGM_BUNDLE_SHA and TGM_DATABASE securely and set TGM_ACCEPT_RISK to the approved plan digest only when required. Run node deploy.mjs with a compatible Node and driver environment. Checksums cannot authenticate the launcher itself.

Use `tgm squash --through <id> --preview` for a prefix of at least two files. Replace --preview with --out and a new directory to create the copy. Omit --through for the entire history. The SQL is retained in a single execution unit with different transaction boundaries. Policy files, nested compaction and automatic rollback across a compacted prefix are unsupported. Retain the original directory and recovery scripts. Test fresh and populated copies before switching migrationsDir. An exact legacy prefix skips the combined file. Partial databases must finish that prefix with the original files first. Regenerate review plans after switching.

### Readiness

Run `tgm doctor --json` after configuring a trusted project. It checks the loaded Node and ORM versions, driver resolution, models, local history, snapshot availability, catalog reads and applied history. Pending files, a missing head snapshot and unavailable Docker/Podman for server replay are advisory. Failures exit 1. Successful reads do not establish DDL privileges. The tool does not create a missing SQLite file. Configuration and models still run as application code.

### Before commit and in CI

Use `dev -n name` to generate and apply, or `generate -n name` for offline changes. Run `tgm review --json` to check local history, all SQL and model differences against the last snapshot. A SQL-only head reports null differences until replay. Risk or drift exits 1. Run `tgm ci --json` to combine review and isolated replay under one lock. SQLite defaults to memory. Servers require --target docker or podman. After reviewing trusted files, supply --accept-risk with the review digest to ci. Never approve automatically. This covers the full history from empty. Production still uses plan --pending, verify --plan and deploy --require-plan.

Add `-- tgm:requires-data names <64 lowercase hex digest>` in the leading comment block of a SQL migration to require a completed job. Deployment pauses before that file without a failed record. Earlier files stay committed. Finish the job, renew stale plans and deploy again. Empty isolated replay reports unverifiedDataJobs and only validates structure. Test actual data on an upgrade copy.

Use a single digest per job ID across history. Declared jobs can run only when the next pending file requires them. Deploy the expansion first, run data on data_required, then deploy the contract. Keep directives above the SQL body. Undeclared jobs can still run independently.

### Reverse verification and phased changes

Run `reverse` to assess the latest snapshot. For exact supported operations such as ordinary indexes, `reverse --target memory --write` replays forward and backward before creating a new rollback file. Servers use docker or podman. Review with rollback before execution. Unknown SQL needs manual recovery.

`plan --online` reports version-specific candidates without executing online DDL. Prefix each file with `-- tgm:phase names expand`, then use dual-write, backfill, validate and contract in order with the same ID. All phases require before and after assertions. Backfill also requires requires-data. Use trusted rollout state in assertions for application readiness.

Use `squash --mode schema --target memory --through ID --out compact` for a reproducible DDL prefix. Two isolated replays compare the original schema and the direct build. Stop before manual SQL or DML, which stays in separate tail files. Retain the old directory. After switching to compact, run `transition --other ./old --preview` on partially upgraded databases. Remove --preview after review to execute the exact remaining original prefix under its old IDs, then deploy. Complete and fresh installations deploy directly. Never roll back across this boundary.

Use `pull --merge --strategy ast --split --out ./entities --write` for one .mts per model. Physical table and generated property names drive AST updates. Independent methods and comments survive. Resolve renamed entities, edited fields and unsupported mappings manually. Preview without --write. Files are checked together but replaced individually. Removed tables do not delete files.

Use `create -n progress --progress-table --keys` or add nullable position_key varchar(1000) to existing progress tables. Run data --keys --delay-ms 200. Receive null initially and return a lexicographically increasing tuple of strings or safe integers, or null when finished. Match database ordering to JS comparisons. Use stable keys, dual writes and a final gap check. Limit batches with --batches and rerun to resume.

Build `bundle --plan review.json.verified.json --out artifact --offline --sign-key /secure/private.pem` on a trusted matching OS, architecture and libc. npm installs at build time. The artifact includes Node, dependencies, a Dockerfile, a compact sbom.json and detached Ed25519 signature. Verify with an external trusted `tgm attest --dir artifact --public-key /trusted/public.pem --json` and independently trusted public key before executing anything. Use its bundleDigest as TGM_BUNDLE_SHA. Run ./node deploy.mjs in a read-only artifact with writable temp storage. Keep the private key outside. Verify ordinary bundles before npm ci.

PostgreSQL supports `bundle --format sql --plan review.json.verified.json --accept-risk DIGEST --out migrate.sql` for trusted transactional linear SQL. Review all history. Scripts serialize deployment and reject inconsistent prefixes. Policies, squashes and nontransactional indexes are excluded. Run diff separately.

### Dependency branches

Before deploying a SQL branch, put `-- tgm-parents-v1 ["001"]` on its first line. An empty array starts a root. Inspect heads, review compatibility and create a join with `join -n merge`. Deployment rejects multiple heads and invalid graphs and applies missing nodes in topological order. Only declared SQL branches can join. Do not edit published checksums or linear snapshots. Plans, fleet and diff use the applied node set. Rollback --to keeps only the named node and its ancestors. With complete branch snapshots, join merges independent edits from a common base and rejects conflicting changes. Missing snapshots block strict comparison. Squash and standalone SQL still require linear history. Verify the merged snapshot afterwards.

### Fleets and policies

Configure tenants as a record of aliases to {database, schema?} sharing the project dialect and models. `fleet --tenants a,b --concurrency 2 --json` compares applied heads, pending counts and snapshot drift without writing. Add --require-plan verified.json and any required --accept-risk digest to deploy. Use a separate cohort per plan and schema. The first tenant (or --canary N) must pass before rollout. Select the returned retry aliases after reconciliation. Commits remain per database.

An optional trusted deploymentPolicy function receives a frozen {version:1, dialect, id, checksum, statements} per pending SQL file. Only literal true allows normal deploy checks to continue. Exceptions deny execution. Policies also apply to replay. Bundles refuse policies they cannot carry. This is a deployment hook, not a sandbox or permission system for direct dev, push, data or manual recovery.

The [Drizzle SQLite adapter](./examples/drizzle.mjs) exercises integer primary keys and integer/text columns in an isolated consumer without ts-grm. Run `corepack yarn test:ddl-package` to check snapshot conversion and SQLite catalog output. Extend the adapter before using other constraints or defaults.

### Schema and editor review

Run `graph --out review.html` for a local before/after table with foreign keys. An absent parent snapshot or a merge shows the current inventory only. Expressions and defaults are hidden. Open the repository's `extensions/vscode` directory in an Extension Development Host (`code --extensionDevelopmentPath=/absolute/path/to/extensions/vscode /project`). From the project root run `lint --sarif review.sarif`, then use **TGM: Load SARIF from Workspace**. Open the target SQL, choose **TGM: Preview SQL Replacement** and select another SQL file. **TGM: Apply Preview to Editor** requires confirmation and unchanged documents. It edits the buffer without running SQL or saving the file.

### Execution metrics and audit

Use `--json` on deploy, data, rollback or a fleet deployment (per tenant) for elapsed and lock wait milliseconds, committed batches, applied migrations and failure count. Set `TGM_AUDIT_FILE` to a protected, writable NDJSON path outside the artifact to record these operations and bundle deployments. Records use a random run ID, timestamps, metrics and, when available, the matched plan digest, explicit risk acceptance and bundle digest. No SQL, credentials, paths, tenant names or error text are stored. A verified record means the plan matched. Check the final outcome separately.

Run `tgm audit --file /secure/runs.ndjson --json` to validate and export. Preserve the returned head independently and pass `--digest SHA` to verify that exact log. The SHA-256 chain alone cannot detect deletion of a suffix or wholesale replacement. Rotate large logs between runs because each append validates the chain. A start without a final record or an append failure requires database inspection before retrying. Database commits and file writes are separate.

### Migrate before serving traffic

Ship the runtime dependencies, drivers, config, models and migration directory with your backend. Await `migrateOnStart()` from `ts-grm-migrate` before listening. Options include cwd, config (object or path), requirePlan and acceptRisk. It validates history under lock, applies pending SQL, checks final drift and closes its own connection. Restarts without pending files do not consume a plan again. Let failures stop startup. Inspect committed changes before retrying. Use a writable lockPath, bounded restart retries for replica contention and separate short-lived DDL credentials. Long backfills belong outside startup.

Run `tgm preflight --json` with read-only credentials to check the managed database against the target model. It counts potential violations of nullability, unique and foreign keys, length and supported numeric conversions. Review, unknown and blocked results exit nonzero. Counts may require full scans. This does not validate arbitrary SQL or guarantee future writes. It also validates history and reports pending SQL separately in `reviews`. A nonzero `reviewRequired` file count fails the check even with no model changes.

Startup requires an existing server schema. Before pending SQL, it compares the managed tables with the applied snapshot under lock. Explicitly baseline existing tables and supply missing snapshots before starting. For production, provide a trusted read-only `verifyTarget: async ({query}) => …` returning exactly true after checking project, environment and database instance against external deployment settings. The callback runs even on restarts. Use an identity independent of cloned application data. Without this check, identical schemas cannot distinguish environments. With it, a SQLite file must already exist.

Inspect `StartupMigrationError.recovery` or the `failure` field of a failed `deploy --json`. `committed` lists migrations confirmed in this attempt. For `WAITING_FOR_DATA`, complete the named job outside startup. For `WAITING_FOR_APPROVAL` or after a backfill, regenerate the pending plan, verify and approve the new digest. For `FAILED`, `PARTIALLY_APPLIED` or `UNKNOWN`, inspect history and the database before resolving anything. A missing acknowledgement does not prove rollback.

### Rehearse an upgrade with sample data

`tgm rehearse --target memory --through 001 --fixture seed.sql --assert check.sql --json` replays 001 and its ancestors, loads trusted sanitized sample SQL, then deploys the remaining files. Use memory for SQLite and docker or podman for server databases. This reconstructs history without copying your live database. Use only trusted migrations, fixtures and assertions. The fixture must populate at least one managed table. The single SELECT assertion must return one row with ok equal to 1, for example `SELECT COUNT(*) AS ok FROM users WHERE id = 1 AND active = 1`. Changed row counts on existing tables, drift, unverified historical data jobs and failed checks exit nonzero. Pending jobs require completion records. This command does not run backfills.

SQL reviews expose a `levels` array parallel to `statements`. SAFE covers recognized plain table creation, LOW includes simple inserts, MEDIUM includes ordinary indexes, HIGH includes filtered updates and unique indexes, CRITICAL includes destructive or unfiltered changes, and UNKNOWN requires inspection. These lexical estimates never waive review. Only preflight considers live PostgreSQL and MySQL row estimates for simple index targets. A million estimated rows raises index risk to HIGH. PostgreSQL 12+ concurrent non-unique indexes with smaller known estimates score LOW. Regenerate old review plans after upgrading the classifier.

### Restrict database writes

Set `writePolicy: ({source, operation, tenant}) => source === 'startup' && operation === 'deploy'` to allow only startup deployment. Only literal true permits a write. Other sources are cli, sdk, fleet, transition and bundle. Operations include deploy, dev, push, data, rollback, baseline, resolve and seed. The existing deploymentPolicy still reviews individual pending files. A configured verifyTarget runs under lock before initialization. Pre-provision schemas and SQLite files when using either guard. External seed commands cannot use the locked session and are blocked with verifyTarget. Bundle creation refuses nonportable callbacks. A trusted caller can supply writePolicy and verifyTarget to deployBundle as its fourth argument. Isolated replay does not use target guards. These hooks govern migrator operations only. Restrict raw database and script access separately.

### Signed production approval

Set `signedApproval` and a trusted `verifyTarget` in the deployment configuration. Only deploy is allowed to write in this mode. Use independent trusted inputs for project, environment, target, actor, policyVersion and the actor's Ed25519 publicKey (PEM). Pin the target to an actual database identity with verifyTarget. Set planFile to the verified JSON and approvalFile to a separate grant. Paths resolve from the project root, or bundle root for deployBundle. Keep trust settings outside the supplied artifacts.

In the external approval service, after reviewing the verified digest, sign `Buffer.from(approvalPayload(scope, digest, expiresAt))` with Node's `sign(null, bytes, privateKey)`. Write JSON with digest, expiresAt (Unix milliseconds) and signature (base64). Grants authorize the same pending state until expiry. A clone with an identical identity needs a separate external identity check. A changed history requires a fresh grant. No private key is needed by the backend.

For tracked deploy, startup, fleet, bundle, data and rollback runs, supply opaque execution labels via TGM_AUDIT_ACTOR and TGM_AUDIT_TARGET. The log hashes these labels, the tenant and signed approver. These are correlation identifiers, not proof of operator identity. Keep the trusted head separately. The audit command lists incomplete run IDs, which can be active or interrupted. Inspect outcome and committed counters before recovery. An optional async auditSink(event) can append to external storage. A failed initial delivery blocks execution. Failed final delivery cannot undo a commit. Reconcile with the database before retrying.

`migrateOnStart({lockRetries: 4})` retries confirmed contention up to four times per lock with exponential delays from 50 ms to 1 s. The default is zero and the maximum is 20. Database timeouts apply to each attempt. Budget for these in startup probes. History is read after both locks are held. SQL, approval checks and lock releases are never retried by this option.

### Rolling releases

Use `migrateOnStart({rolling:{expansions,retired}})` with an externally reviewed map of migration IDs to SQL checksums. Only pinned table additions and simple nullable column additions with known snapshots qualify. Every other step requires `await retired(id)` to confirm old instances have drained. The callback must consult deployment state. A direct rename requires retirement. See `plan --json` under rolling for the staged alternative.

For application rollback, mount the newer official migration directory read-only alongside the old models and call `checkRollingCompatibility(config, expectedDigest)` before listening. Pin the approved head snapshot digest outside that directory. This read-only check requires exact history, the live schema and a compatible expansion. It never downgrades the database. Separately test application reads and writes, including positional inserts.

### Declare a scalar rename

Import `'ts-grm-migrate/patches'` before defining models. For example, declare `displayName = prop.str(50).renameFrom('oldName')`. The string names a property in the previous generated snapshot. For older snapshots without property metadata use `renameFrom({column: 'OLD_NAME'})`. Use generate and verify, then deploy the files. The snapshot retains field identity and consumed declarations so later generation can reuse the old name. Missing or conflicting sources stop generation. For a chain of changes, publish each intermediate checkpoint. Avoid dev and push for models with rename hints.

Use `generate --intents changes.json` for reviewed SQL that cannot be inferred from the final model. Example input is `{"version":1,"changes":[{"id":"fill","phase":"after","sql":"UPDATE items SET active=1 WHERE active IS NULL;","dependsOn":[]}]}`. Each ID runs once in generated history. Before steps run before the generated DDL and after steps follow it. Dependencies must already be consumed or resolve in phase order. Cycles, missing dependencies, duplicate IDs and edits to consumed changes fail. Use a new ID to correct a past change. Keep long-running jobs separate. Intent input cannot be combined with draft editing or a historical preview.

### Central generation

Run `tgm central --source "$SOURCE_SHA" --baseline "$TRUSTED_HISTORY" --target memory --json` in a disposable checkout with pinned dependencies. Use a full source commit ID and a previously trusted baseline from `history --json` (root only for empty history). Pass the same optional `--intents FILE` on every run. Two independent processes generate into scratch directories. A change must pass isolated replay. Review required SQL using the same command without JSON and resubmit its digest via --accept-risk only after review. A successful change adds one .tgm directory including source.json. Preserve the new baseline externally. Never trust a baseline taken from the incoming change.

Before building run `tgm central-check --baseline "$TRUSTED_HISTORY" --json` against the approved history. It fails on a changed model needing generation, missing snapshots or rewritten history. This checks consistency, not authorization. Run model code without credentials or repository write permissions. Keep the publisher separate.

Before official migrations arrive, `tgm sandbox --target memory --fixture seed.sql --assert check.sql` builds the current model in a disposable SQLite database. Use docker or podman for server engines. Both SQL files are optional and must be trusted. After pulling, run `tgm reconcile --json` against a local development database. Resolve local changes and unpublished model differences separately. If only official files are pending, review them before deploying. Reconciliation performs no reset, history repair or migration.

For push CI, import `runCentralQueue` from `ts-grm-migrate/publisher` in the trusted job. Set lockPath on a shared workspace, or serialize hosted jobs by branch in CI. Supply four callbacks.

- head reads the actual remote source SHA and externally pinned baseline.
- prepare dispatches an isolated generation worker. Supply its directory and an independently approved digest, or null for a verified no-op. Never treat an untrusted worker's own digest as authorization.
- commit receives only the verified ID and file contents. Write migration.sql, snapshot.json and source.json under that ID's .tgm directory. Conditionally append to the expected source, returning the commit SHA or null on a stale head. Never force push. The queue recomputes up to three times by default.
- build runs central-check on the exact resulting commit before building. Exclude the publisher identity from recursive generation. Trigger this job directly even when bot commits suppress push events.
