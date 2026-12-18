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
| PostgreSQL 17 | Enum type names, partial indexes | Ordinary constraints, indexes, comments | Hand-write enum definitions, USING and concurrent indexes |
| MySQL 8.4 | Character sets, collations | Ordinary InnoDB tables, indexes, comments | Generated columns refused. Verify ALGORITHM=INPLACE and LOCK=NONE per operation |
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
