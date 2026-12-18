# 发布

[English](../releasing.md) | 简体中文

`ts-grm-migrate` 已发布到 npm，当前采用 Alpha 版本。[GitHub Actions](../../.github/workflows/ci.yml) 验证 pull request 和推送到 `main` 的改动；应在分支 ruleset 中要求 **CI gate** 状态检查通过。发布仍由维护者手动执行。

下一次发布为正式版 `0.1.0`。等待 ts-grm 新版正式发布并完成适配、问题核销和同一候选提交的全量测试。此前不发布任何版本。

每次发布前：

1. 更新 `package.json` 版本和中英文 `CHANGELOG.md`；一个版本号不能重复发布。扩大 peer 范围前按[兼容性说明](compatibility.md)重新验证。
2. 在 Node 24.11 和当前 24 上运行 `corepack yarn install --immutable`、`corepack yarn check`、`corepack yarn test:ddl-package`、`corepack yarn test:compat 0.0.9 0.0.13 0.0.14`、`corepack yarn test:package 0.0.9`、`corepack yarn test:package 0.0.13`。任何涉及 `ts-grm-migrate/ddl` 入口、`src/schema/model.ts`、`src/ddl.ts` 或标识符命名的改动都必须运行 `test:ddl-package`：它验证普通安装不会拉入 `@ts-grm/*`、入口能以浏览器为目标打包，并能在 Bun 下运行。涉及数据库迁移行为时，还要运行 `corepack yarn test:postgres-mysql` 和 `corepack yarn test:servers`。 另外运行 `corepack yarn test:package 0.0.14`, `corepack yarn test:upgrade`, `TGM_PROBE_RUNTIME=podman corepack yarn vitest run tests/dialect-boundaries.test.ts`. 所有测试须覆盖新的上游组合。
3. 运行 `npm pack --dry-run`，核对入口、类型声明、许可证、第三方声明和 README。确认工作区状态及要发布的版本。
4. 由维护者登录 npm，运行 `npm publish --tag latest`，再查询 npm registry 确认版本与 dist-tag。确认发布后，将 CHANGELOG 的待发布状态改为实际发布日期（Asia/Shanghai），并按首次包含功能的发布包归档变更，避免把多个已发布版本合并成一个条目。

确认 `package.json` 中的 `repository`、`bugs` 和 `homepage` 指向当前维护的仓库。发布前检查 Git 历史和打包清单，不携带凭据或本地配置。

列补丁修改需同时通过 `0.0.13` 的补丁测试与 `0.0.9` 的基础兼容性测试。确认 `--create-only` 不写历史、`check` 不写数据库、独立索引在模型演进后保留。修改生成 SQL 时，发布前在隔离的空数据库中应用完整迁移历史。涉及接管功能时，核验 baseline 保留既有数据、被排除的查询模型不会触发建表或结构修改、精确名称/glob/RegExp 的管理范围一致、外键保护有效，以及基线能在空数据库重放。

涉及模型加载时，构建后运行 `tests/model-loader.test.ts`，并在 peer 范围两端复验干净安装包。检查盘符/UNC URL 转换、空格及 URL 特殊字符路径、声明文件跳过，以及 `status`/`resolve` 的延迟加载行为。Windows 主机实跑与跨平台路径转换测试应分别记录。涉及删表行为时，检查省略配置/`false` 保留表、显式 `true` 才生成删表、`--force` 不开启删表，以及已有迁移 SQL 仍按原文执行。
