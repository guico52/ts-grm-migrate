# Releases

English | [简体中文](zh-CN/releasing.md)

`ts-grm-migrate` is published to npm as an alpha package. [GitHub Actions](../.github/workflows/ci.yml) verifies pull requests and pushes to `main`; require the **CI gate** status check in the branch ruleset. The maintainer still publishes releases manually.

The next release is stable `0.1.0`. Wait for the next published ts-grm, verify compatibility, close every issue and run the full suite on one candidate commit. Do not publish interim builds.

Before each release:

1. Update the version in `package.json`, [CHANGELOG.md](../CHANGELOG.md), and its [Chinese translation](zh-CN/CHANGELOG.md). A version cannot be republished. Before expanding the peer range, revalidate it as described in [compatibility](compatibility.md).
2. On Node 24.11 and the current Node 24 release, run `corepack yarn install --immutable`, `corepack yarn check`, `corepack yarn test:ddl-package`, `corepack yarn test:compat 0.0.9 0.0.13 0.0.14`, `corepack yarn test:package 0.0.9`, and `corepack yarn test:package 0.0.13`. `test:ddl-package` is required for any change that touches the `ts-grm-migrate/ddl` entry, `src/schema/model.ts`, `src/ddl.ts`, or identifier naming: it verifies a plain install does not pull in `@ts-grm/*`, that the entry bundles for a browser target, and that it runs under Bun. For changes to database migration behavior, also run `corepack yarn test:postgres-mysql` and `corepack yarn test:servers`. Also run `corepack yarn test:package 0.0.14`, `corepack yarn test:upgrade`, `TGM_PROBE_RUNTIME=podman corepack yarn vitest run tests/dialect-boundaries.test.ts`.Repeat the matrix with the new upstream pair.
3. Run `npm pack --dry-run` and inspect entry points, type declarations, licenses, third-party notices, and the README. Confirm the worktree state and version to be published.
4. The maintainer signs in to npm, runs `npm publish --tag latest`, and then checks the npm registry for the version and dist-tag. Replace pending changelog status with the confirmed publication date (Asia/Shanghai), and keep each feature under the version whose published package first contains it.

Confirm that the `repository`, `bugs`, and `homepage` URLs in `package.json` point to the maintained repository. Check Git history and the package contents for credentials and local configuration before publishing.

Column-patch changes must pass the companion tests at `0.0.13` in addition to base compatibility at `0.0.9`. Confirm `--create-only` writes no history, `check` has no database writes, and independent indexes survive model evolution. Apply the complete history to an isolated empty database before releasing changes to generated SQL. For adoption changes, verify that baseline preserves existing rows, excluded query models do not create or alter tables, exact/glob/RegExp filters have consistent scope, foreign-key guards remain active, and the baseline can be replayed on an empty database.

For model-loading changes, run `tests/model-loader.test.ts` after building and repeat clean package tests at both peer endpoints. Verify drive-letter/UNC URL conversion, paths with spaces and URL-sensitive characters, declaration-file exclusion, and lazy behavior for `status`/`resolve`. Record Windows-host tests separately from cross-platform path conversion tests. For table-drop changes, verify that omission/`false` preserves tables, explicit `true` generates drops, `--force` does not enable drops, and existing migration SQL still executes unchanged.
