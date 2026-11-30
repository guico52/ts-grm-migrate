# 参与开发

[English](../../CONTRIBUTING.md) | 简体中文

本项目处于 Alpha 阶段。提交 issue 时请给出最小模型、数据库/驱动/Node/core/sql 版本，
并移除连接口令与业务数据。

## 环境与验证

开发工具与 ts-grm 对齐：Yarn 4.1.0、TypeScript 7、tsdown、Biome、Vitest 4。
Node 要求为 `>=24.11.0`，由上游发布产物的 `using` 语法及当前 tsdown 的运行要求共同决定；发布前应在 Node 24.11 和当前 24 上验证。
不照搬上游根 package.json 的 Node ≥18 声明，因为它不满足当前构建工具和 SQLite 驱动要求。

```sh
corepack enable
corepack yarn install --immutable
corepack yarn check
corepack yarn test:ddl-package
corepack yarn test:package 0.0.9
corepack yarn test:package 0.0.13
corepack yarn test:compat 0.0.9 0.0.13
corepack yarn test:postgres-mysql
corepack yarn test:servers
```

`check` 包含 Biome lint 与格式检查、类型检查、构建、本地测试。本地测试没有数据库环境变量时会跳过服务器测试，
不能将其当作完整数据库验证。两个容器脚本默认使用 Podman，可设置 `CONTAINER_RUNTIME=docker`。
脚本创建临时容器与随机端口，只清理自身资源；请预留镜像空间，不使用业务数据库测试。

GitHub Actions 在每次 pull request、推送到 `main` 和手动触发时运行。[CI workflow](../../.github/workflows/ci.yml) 在 Node 24.11.0 与当前 Node 24 上执行 `check`、DDL 隔离安装验证（含浏览器打包和 Bun 1.3.14）、ORM 兼容性检查及两个 peer 端点的干净安装验证。独立 Docker 作业在 Node 24 上运行 PostgreSQL/MySQL 与 SQL Server/Oracle 测试。请在 `main` 分支 ruleset 中将 **CI gate** 设为必需状态检查；仅添加 workflow 不会阻止合并。所有矩阵作业成功后，该检查才会通过。发布仍由维护者手动执行。

`TS_GRM_TEST_VERSION=0.0.9 yarn test:servers` 在隔离目录安装指定历史版本再执行真实数据库测试。
兼容测试不改变仓库的依赖或 lockfile。支持范围和复现方法见 [兼容性](compatibility.md)。

## 修改约定

- 新方言须覆盖模型适配、introspection、DDL、执行器、历史、锁和文档。
- 验证 schema → SQL → introspection → diff 的闭环，并测试数据保留、失败恢复和并发。
- 不支持的数据库结构应明确拒绝，不能静默丢弃。
- ts-grm 内部字段访问集中在 `src/vendor/ts-grm.ts`；改变 peer 范围前验证候选版本。
- 发布包保持 ESM，避免宿主模型注册表被重复加载。不要把 ts-grm 打进 bundle。
- 外部实现参考使用 `@see` 标注来源；引入代码需保留其适用的许可证和作者声明。
- Biome 使用上游的格式偏好并启用 recommended lint 规则；`yarn check` 会执行 `biome check`（lint 与格式），提交前先运行 `yarn format`。每次提交前都要运行 `yarn check`；GitHub Actions 会在 pull request 和 `main` 上重复执行这些检查。
- 代码注释使用中文；技术术语、标识符、代码示例和 `@see` 链接保留原文。面向使用者的文档仍以英文为主，并提供简体中文版本。

本项目原创贡献使用 MIT；第三方适配声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

`yarn test:coverage` 使用 V8 生成源码覆盖率与 LCOV，不将测试夹具计入覆盖范围。
仅本地测试的覆盖率不代表所有方言覆盖率；当前没有凭单次数字设置全局覆盖率门槛。
