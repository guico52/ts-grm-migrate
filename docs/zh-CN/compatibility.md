# 兼容性

[English](../compatibility.md) | 简体中文

安装要求和数据库支持表见 [README](README.md)。这里解释 `@ts-grm/core` / `@ts-grm/sql` peer 范围的依据，以及如何重新验证它。

**未发布的工作区版本**已用 npm 的 ts-grm `0.0.14` 和 `ts-grm-patches@0.4.3` 通过独立安装、类型检查、本地测试及 PostgreSQL 17、MySQL 8.4、SQL Server 2022、Oracle Free 23 的隔离测试。已发布的 `0.1.0-alpha.11` 仍要求 ts-grm 低于 `0.0.14`。下列命令中的 `TS_GRM_TEST_VERSION` 也可设为 `0.0.14` 复测该组合。

两个 ts-grm 包必须同版。当前支持 `>=0.0.9 <0.0.15`；`0.0.9` 是完整模型类型检查和本地测试通过的最低版本。`0.0.1`–`0.0.8` 缺少测试模型所需的 API，不列入支持范围。不要仅凭本地 checkout 的版本号扩大范围：验证应安装 npm 上的发布产物。

`0.0.9` 和 `0.0.13` 已进行独立安装包测试，并在 PostgreSQL 17、MySQL 8.4、SQL Server 2022、Oracle Free 23 上验证。中间版本通过类型检查和本地测试，但没有逐一跑完所有真实数据库组合。每次扩大 peer 范围，都应重新验证最低和最高目标版本。

```sh
corepack yarn install --immutable
corepack yarn test:compat 0.0.9 0.0.13 0.0.14
corepack yarn test:package 0.0.9
corepack yarn test:package 0.0.13
corepack yarn test:package 0.0.14
TS_GRM_TEST_VERSION=0.0.9 corepack yarn test:postgres-mysql
TS_GRM_TEST_VERSION=0.0.9 corepack yarn test:servers
```

`test:compat` 在临时目录安装指定版本，并运行包含完整模型的类型检查和本地测试；报告写入临时 JSON 文件，也可以用 `COMPAT_REPORT` 指定路径。数据库脚本需要 Podman，或用 `CONTAINER_RUNTIME=docker` 切换到 Docker。发布前手动检查最低与当前 peer 版本。

Node 最低版本为 `24.11.0`。`@ts-grm/sql@0.0.13` 的发布产物包含 `using` 声明；已检查的 Node 22.18.0、22.22.3 和 22.23.2 均无法解析该语法。本项目没有改写上游产物，因此不声明 Node 22 支持。以后如上游构建产物或 Node 运行时变化，应在干净环境中重新测试后再调整 `engines`。

迁移器读取 ts-grm 返回对象中的内部 `tableDefs`。这不是上游公开类型承诺的一部分；版本变化时应先检查 `src/vendor/ts-grm.ts`，再运行上述矩阵。

## 模型加载兼容性

从 `0.1.0-alpha.10` 起，tgm 通过 `pathToFileURL` 导入模型文件，再让共享的 ts-grm `EntityManager` 读取已注册模型，不重复扫描模型路径。这样绕开上游在 Windows 上直接导入绝对路径的问题，并保留模块未导出模型时的注册副作用。该适配集中在 `src/vendor/ts-grm.ts` 的 `registeredEntityManager`；调整 peer 范围时需重新验证。

已在 Linux 上通过 ts-grm `0.0.9` 和 `0.0.13` 的干净安装包及原生模型加载验证。`tests/model-loader.test.ts` 覆盖 Windows 盘符/UNC URL 转换、含空格/中文/URL 特殊字符路径的原生导入、`.mts`/`.mjs`、声明文件跳过及重复遍历。这不等于 Windows 主机端到端验证；如需声明该覆盖，应在 Windows 上使用目标 Node 和数据库驱动版本运行 `corepack yarn check` 及干净安装包测试。

## 可选列补丁

`ts-grm-patches@0.1.0` 仅支持 ts-grm `>=0.0.13 <0.0.14`，不缩小迁移器的基础 peer 范围。兼容性脚本在 `0.0.13` 的隔离环境中安装补丁，共享该环境的 ORM 实例；较早版本仅运行基础测试，不包含补丁专属模型。JSON 报告注明是否验证补丁。`0.0.13` 的干净安装包测试同时验证补丁安装、`--create-only`、部署与 `check`。

## 框架无关的 DDL 入口

`ts-grm-migrate/ddl` 自 `0.1.0-alpha.11` 起提供。它不加载模型、不连接数据库，也不 import `@ts-grm/*`，因此上面的 ORM peer 范围不适用于它；其 `Schema` 与 `Diff` 类型声明自包含。该入口由 `tests/ddl-isolation.test.ts`（源码与构建后的声明图）和 `yarn test:ddl-package`（不装 ORM 的普通安装、浏览器目标打包、Bun 执行）验证。浏览器主线程、Web Worker 与 Deno 的实际执行不在 CI 范围内。

## 未发布功能的适用范围

| 能力 | 支持与限制 |
| --- | --- |
| PostgreSQL 17、MySQL 8.4 | 支持存储生成列和单表达式 B-tree 索引。复杂混合索引、改写生成表达式及 MySQL 唯一函数索引需手工处理。管理范围内检测到视图、用户触发器或分区时会拒绝自动同步。需要相应 catalog 可见权限。 |
| 原生类型 | 在 metadata 的物理表名下设置 native，按列指定 generated 表达式、PostgreSQL 已有枚举名和 using 表达式、MySQL 枚举值数组。expressions 按索引名指定单个表达式。只使用受信任的 SQL。 |
| 生产计划 | plan 的 impacts 提供目录行数估计、锁与重写风险建议。只有 PostgreSQL 和 MySQL 读取统计量。null 或 unknown 表示信息不足。建议不保证无锁。 |
| 批处理 | SQLite、PostgreSQL、MySQL InnoDB、SQL Server 和 Oracle 已验证事务连接上的数据更新、失败回滚和游标续跑。DDL 仍受方言事务限制。 |
| 第三方适配器 | 独立 ddl 入口提供版本 1 的 SchemaAdapter、adaptSchema 和 checkAdapter。后者重复适配、校验引用、快照往返与 DDL 一致性。另需在真实目标库验证语义。参见[适配器示例](../examples/adapter.ts)。 |

完整操作步骤见[工作流](workflows.md)。使用 `corepack yarn build && corepack yarn test:bundle` 在无业务源码目录中测试交付包。

### 附加验收

构建后运行 `npm run test:native`，在含中文的临时目录干净安装本地包并验证从 alpha.11 升级 SQLite。Windows、macOS 以实际原生 CI 结果为准。`corepack yarn test:scale` 检查长历史和百万行回填。Linux 可用 Podman 或 CONTAINER_RUNTIME=docker 执行 `corepack yarn test:faults`，在独立 PostgreSQL 容器中测试断连、重启及进程终止。需要本地端口，不连接项目配置的数据库。

### 原生对象（工作区）

使用 `tgm catalog --schemas A,B` 只读查询对象定义，JSON 模式仅报告数量。部署前请检查目录权限。SDK 的 nativeCatalog 按指定命名空间读取，nativeStatement 和 enumChanges 只生成供审核的 SQL，表达式必须可信。所有操作仍需放入受审迁移。跨 Schema 外键及未管理对象不自动同步。

| 数据库 | 读取 | 生成 | 手工处理 |
| --- | --- | --- | --- |
| PostgreSQL | 枚举及标签、Domain 基础类型、数组列 | 枚举创建和尾部追加、简单 Domain、metadata.native 的 pgType（如 integer[]） | 删除或重排标签、Domain 复杂约束，新增枚举值需提交后再使用 |
| MySQL | ENUM 及生成列表达式 | metadata.native 的枚举和存储生成列、单表达式索引 | 虚拟生成列变更、混合索引 |
| SQL Server | 多 Schema 计算列与序列 | 计算列含 persisted | 复杂依赖及跨 Schema 引用 |
| Oracle | 多 Schema 序列及函数索引表达式 | 序列、单表达式函数索引 | 当前序列状态和复杂依赖 |
