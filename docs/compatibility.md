# Compatibility

English | [简体中文](zh-CN/compatibility.md)

See the [README](../README.md) for installation requirements and database support. This page explains the `@ts-grm/core` / `@ts-grm/sql` peer range and how to revalidate it.

The **unreleased workspace build** passed clean installation, type checks, local tests and isolated PostgreSQL 17, MySQL 8.4, SQL Server 2022 and Oracle Free 23 tests with the npm releases of ts-grm `0.0.14` and `ts-grm-patches@0.4.3`. The published `0.1.0-alpha.11` still requires ts-grm below `0.0.14`. Set `TS_GRM_TEST_VERSION=0.0.14` in the database commands below to reproduce this combination.

The two ts-grm packages must use the same version. The supported range is `>=0.0.9 <0.0.15`; `0.0.9` is the minimum version that passed full model type checking and local tests. Versions `0.0.1`–`0.0.8` lack APIs required by the test models and are excluded. Do not expand the range based only on a local checkout: install the artifacts published to npm for verification.

Versions `0.0.9` and `0.0.13` passed isolated package tests and were verified against PostgreSQL 17, MySQL 8.4, SQL Server 2022, and Oracle Free 23. Intermediate versions passed type checking and local tests but have not each been tested against every real database combination. Revalidate both the minimum and maximum target versions when expanding the peer range.

```sh
corepack yarn install --immutable
corepack yarn test:compat 0.0.9 0.0.13 0.0.14
corepack yarn test:package 0.0.9
corepack yarn test:package 0.0.13
corepack yarn test:package 0.0.14
TS_GRM_TEST_VERSION=0.0.9 corepack yarn test:postgres-mysql
TS_GRM_TEST_VERSION=0.0.9 corepack yarn test:servers
```

`test:compat` installs specified versions in temporary directories and runs type checking with full models and local tests. It writes a temporary JSON report, or to the path specified by `COMPAT_REPORT`. The database scripts require Podman; set `CONTAINER_RUNTIME=docker` to use Docker. Check the minimum and current peer versions manually before release.

The minimum Node version is `24.11.0`. The published `@ts-grm/sql@0.0.13` artifact contains `using` declarations; the checked Node versions 22.18.0, 22.22.3, and 22.23.2 could not parse that syntax. This project does not transform the upstream artifact, so it does not claim Node 22 support. If upstream build output or Node changes, retest in a clean environment before adjusting `engines`.

The migrator reads the internal `tableDefs` of objects returned by ts-grm. These fields are not part of an upstream public type guarantee. Inspect `src/vendor/ts-grm.ts` and run the compatibility matrix when changing versions.

## Model-loading compatibility

Since `0.1.0-alpha.10`, tgm imports model files through `pathToFileURL` and asks the shared ts-grm `EntityManager` to read already registered models without scanning model paths again. This avoids the upstream absolute-path import on Windows and preserves registration side effects even for models not exported by their module. The adaptation is isolated in `registeredEntityManager` in `src/vendor/ts-grm.ts`; revalidate it when changing the peer range.

Clean package installation and native model-loading checks passed with ts-grm `0.0.9` and `0.0.13` on Linux. `tests/model-loader.test.ts` checks Windows drive and UNC URL conversion, native imports under paths containing spaces/Unicode/URL-sensitive characters, `.mts`/`.mjs`, declaration-file exclusion and duplicate traversal. This is not a Windows-host end-to-end result. Before claiming that coverage, run `corepack yarn check` and the clean package tests on Windows with the intended Node and database driver versions.

## Optional column patches

`ts-grm-patches@0.1.0` supports only ts-grm `>=0.0.13 <0.0.14`. This does not narrow the migrator's base peer range. The compatibility script installs the companion in the isolated environment at `0.0.13`, sharing that environment's ORM instance. Earlier versions run base tests without companion-only fixtures; the JSON report states whether patches were tested. The `0.0.13` clean package test also verifies companion installation, `--create-only`, deployment, and `check`.

## Framework-agnostic DDL entry

`ts-grm-migrate/ddl` is available since `0.1.0-alpha.11`. It does not load models, connect to a database, or import `@ts-grm/*`, so the ORM peer range above does not apply to it; its `Schema` and `Diff` declarations are self-contained. The entry is verified by `tests/ddl-isolation.test.ts` (source and built declaration graphs) and `yarn test:ddl-package` (plain install without the ORM, browser-target bundling, and Bun execution). Browser, Web Worker, and Deno execution are not part of CI.

## Unreleased feature boundaries

| Feature | Scope and limits |
| --- | --- |
| PostgreSQL 17 and MySQL 8.4 | Stored generated columns and single-expression B-tree indexes. Handle mixed indexes, changed generated expressions and MySQL unique functional indexes manually. Visible in-scope views, user triggers and partitioning block automatic synchronization. Grant catalog visibility. |
| Native types | Under the physical table in metadata, use native per column for generated expressions, an existing PostgreSQL enum name with using, or an array of MySQL enum labels. Set expressions by index name for one expression per index. Supply trusted SQL only. |
| Production planning | The impacts field of plan provides catalog estimates and lock/rewrite guidance. Only PostgreSQL and MySQL query statistics. A null or unknown value indicates missing information. Recommendations do not guarantee nonblocking execution. |
| Batches | Transactional data changes, failure rollback and cursor resumption are exercised on SQLite, PostgreSQL, MySQL InnoDB, SQL Server and Oracle. Dialect-specific DDL transaction limits still apply. |
| External adapters | The independent ddl entry exports version 1 SchemaAdapter, adaptSchema and checkAdapter. The checker repeats adaptation, validates references and checks snapshot and DDL consistency. Verify semantics on the target engine separately. See the [example](examples/adapter.ts). |

See [workflows](workflows.md). Run `corepack yarn build && corepack yarn test:bundle` to exercise standalone installation outside the application.

### Additional release checks

After building, run `npm run test:native` for a clean tarball install and SQLite upgrade from alpha.11 under a Unicode path. Windows and macOS require actual native CI runs. Run `corepack yarn test:scale` to measure long SQLite history and a million-row backfill. Run `corepack yarn test:faults` on Linux with Podman or CONTAINER_RUNTIME=docker to interrupt a disposable PostgreSQL deployment. It needs local port binding and never targets your configured database.

### Native objects

Use `tgm catalog --schemas A,B` for read-only catalog definitions. JSON returns counts only. The nativeCatalog SDK reads PostgreSQL enum labels and domain bases, MySQL enums and generated columns, SQL Server computed columns and sequences, and Oracle sequences and function indexes across accessible schemas. Use enumChanges for PostgreSQL creation and append-only evolution. Commit before using new labels. Use metadata.native pgType for existing domains or integer[] columns. nativeStatement generates simple domains, SQL Server computed columns and Oracle sequences or function indexes. Review these statements as manual migrations. Expressions must be trusted. Cross-schema foreign keys and unmanaged dependencies still require manual handling.
