# Changelog

English | [简体中文](docs/zh-CN/CHANGELOG.md)

<!-- @see https://registry.npmjs.org/ts-grm-migrate -->

Release dates use Asia/Shanghai. Versions and feature ownership were verified against npm registry metadata and published packages.

## Unreleased

- Added pending SQL review, verified manifests, draft finalization, controlled rollback, resumable data jobs, branch checks, history compaction, standalone bundles and offline reports. See [compatibility](docs/compatibility.md) for native dialect limits and the adapter contract.

- Added strict history checks, JSON deployment reports, snapshot generation, isolated replay, risk checks, guarded SQLite rebuilds, model discovery and standalone DDL exports. See [upgrade steps and limits](docs/workflows.md).

## 0.1.0-alpha.11 (2026-11-30)

- Add the `ts-grm-migrate/ddl` subpath: a framework-agnostic DDL layer (plain `Schema`/`Diff` types, `SchemaDiffer`, five dialect generators, shared SQL helpers) whose runtime graph and type declarations import neither `node:*` nor `@ts-grm/*`. Intended for runtime metadata (tenant/low-code schemas) and browsers, Workers, Deno, or Bun. The embedded SHA-256 matches `node:crypto` byte-for-byte, so long-identifier truncation is unchanged.
- Mark `@ts-grm/core` and `@ts-grm/sql` as **optional** peers: a plain `npm install ts-grm-migrate` no longer pulls the ORM into the dependency tree. The main entry and CLI still require the host to install them; `ts-grm-migrate/ddl` does not.
- Add GitHub Actions CI: `check` and isolated DDL packaging on Node 24.11 and 24.x, peer compatibility and clean package installs at both peer endpoints, and Docker suites for PostgreSQL/MySQL and SQL Server/Oracle. A fixed `CI gate` job is the only required status check; publishing remains manual.
- Convert every repository script to TypeScript (`scripts/*.ts`), executed directly by Node's native type stripping. There is no `tsx`/`ts-node` dependency and no separate build step for scripts; `tsconfig.json` now type-checks `scripts/` alongside `src/` and `tests/`.
- Fix `test:compat` to build once and copy `dist/` and `scripts/` into each temporary version directory. Seed, CLI and DDL-entry isolation tests failed there because `dist/` was missing.

## 0.1.0-alpha.10 (2026-11-28)

- Fix Windows model loading by importing file URLs instead of passing drive-letter paths to the ESM loader. Preserve lazy loading and the shared ts-grm registry; support `.mts`/`.mjs`, skip declarations, and handle URL-sensitive path characters.
- **Behavior change:** default `allowDropTables` to `false`. Omitting the option now preserves tables absent from models; explicitly set `true` to keep automatic table deletion. Strict drift checks, other DDL operations, baseline validation and existing migration SQL are unchanged.

## 0.1.0-alpha.9 (2026-11-28)

- Add `allowDropTables` (default `true`); `false` skips automatic table drops while retaining strict drift checks, other DDL and existing migration SQL.

## 0.1.0-alpha.8 (2026-11-28)

- Add exact, glob and RegExp physical-table exclusions across all five introspectors and migration/drift workflows, while allowing excluded tables to remain in query models, with conservative cross-boundary foreign-key guards.
- Add `tgm baseline [-n name]` and `Migrator.baseline()` to verify supported existing tables, generate replayable initial SQL, and record it without modifying business data.
- Document partial adoption, recovery, scope changes and SQL replay limits in English and Chinese; add SQLite end-to-end and catalog regression tests.

## 0.1.0-alpha.7 (2026-10-26)

- Restore the SQLite introspection lost in 0.1.0-alpha.6: CHECK constraints, parent primary-key columns for foreign keys without explicit references, partial index predicates, explicit rejection of unsupported table/column/index structures, and NUMERIC affinity. Users of 0.1.0-alpha.6 with SQLite should upgrade.
- Failure logs state that a transaction was rolled back only when the executor confirms it, instead of matching error text. SQLite now reports an unconfirmed rollback when `ROLLBACK` itself fails.
- Document that programmatic `dev()` and `push()` apply destructive changes without asking unless a `confirm` hook is supplied.
- Enforce Biome's recommended lint rules and formatting in `check`; code comments are now written in Chinese.

## 0.1.0-alpha.6 (2026-10-20)

- Add explicit `tgm seed` with executable/argument configuration, literal argument forwarding after `--`, local binary lookup, inherited environment and terminal I/O, exit-code propagation and interruption handling.
- Keep seeding independent of migration runtime, schema changes and history; add bilingual examples and subprocess/SQLite integration tests.
- **Known issue:** this release accidentally reverted the SQLite introspection hardening from 0.1.0-alpha.5. SQLite CHECK constraints are regenerated on every `dev`, foreign keys referencing an implicit primary key are misread, and unsupported structures are not rejected. Fixed in 0.1.0-alpha.7.

## 0.1.0-alpha.5 (2026-10-11)

- Add `push --dry-run`. `push` is blocked by pending, failed, missing or modified migration files, and returns 1 when differences remain after synchronization or the user cancels. Applied migrations must form a continuous prefix of the ordered files.
- Round-trip supported CHECK expressions through catalog formatting and compare other expressions conservatively.
- SQLite keeps NUMERIC affinity separate from REAL, reads CHECK constraints and partial index predicates, drops referencing tables before their parents, and rejects cyclic drops, generated/hidden columns, special indexes that would be rewritten, and unsupported constraint semantics.
- Use atomic renewable directory leases (`proper-lockfile`) for local locks; crashed leases expire after 10 seconds. PostgreSQL runs the lock and all migration work on one session; SQLite file databases also lock the canonical file path.
- Document running the CLI in workspaces with non-hoisted dependencies (`npx --workspaces=false tgm`).

## 0.1.0-alpha.4 (2026-10-09)

- Localize configuration, history, locking, DDL, transaction and drift explanations throughout the CLI; preserve technical identifiers and expose original external diagnostics with `--detail`.
- Explain model naming errors in the selected language and restrict ESM troubleshooting hints to module-format failures.

## 0.1.0-alpha.3 (2026-10-09)

- Add `dev --create-only` and read-only `check`, validate history before development generation, preserve unmanaged indexes, order PostgreSQL dependencies, and handle MySQL identity/default changes together.
- Compare defaults by dialect and column type without numeric precision loss; abort on patch metadata errors; report all unproven CHECK differences.
- Support column-level `default` and `autoIncrement` declared through the optional [`ts-grm-patches`](https://www.npmjs.com/package/ts-grm-patches) package, including the matching DDL for PostgreSQL, MySQL, SQLite, SQL Server, and Oracle, and normalize catalog default forms (`::type` casts, parentheses, `N` prefixes, numeric quoting) so migrations are not regenerated.
- Repair isolated companion compatibility tests and add bilingual migration review, custom SQL, transaction recovery, and scope documentation.

## 0.1.0-alpha.2

Removed from the npm registry; not available for installation.

## 0.1.0-alpha.1 (2026-09-26)

- Make CLI output concise and English by default, with `--detail` diagnostics, `--lang zh-CN` Chinese messages, and a configuration setting for the default language.
- Reduce default test output while retaining failure reasons and post-migration drift warnings.
- Remove the automatic GitHub Actions workflow; maintainers now run pre-release verification and publishing manually.
- Make English the primary documentation language and provide corresponding Simplified Chinese documents.

## 0.1.0-alpha.0 (2026-09-24)

- Add basic PostgreSQL and SQLite migrations and MySQL, SQL Server, and Oracle dialects.
- Add durable unfinished-migration state, transactional success recording, exclusive migration-file creation, and stable database locks.
- Add historical ts-grm compatibility checks, isolated package tests, and container database test scripts.
- Align the development toolchain with ts-grm, use MIT for original code, and retain third-party adaptation notices.

No stable version has been released. See the [README](README.md) for database support boundaries. Future releases will record breaking changes and recovery steps here.
