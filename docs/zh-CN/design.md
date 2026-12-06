# 设计

[English](../design.md) | 简体中文

使用方法和数据库限制见 [README](README.md)。这里记录代码的主要边界，便于修改迁移行为时找到对应模块。

## 从模型到 SQL

`src/runtime.ts` 同时组装 CLI 和程序化入口。它创建 ts-grm 的 `SqlClient`，在首次推导结构时通过 `src/model-loader.ts` 延迟加载 `models`，再将模型转换成迁移器使用的 `Schema`。导入使用 `pathToFileURL` 兼容 Windows；`status` 和 `resolve` 不导入模型文件：

```text
ts-grm models → src/vendor/ts-grm.ts → src/schema/adapter.ts → Schema
                                                       ↕
database → introspector → Schema → differ → DDL generator → executor
                                                       ↕
                                              migration files / history
```

`src/vendor/ts-grm.ts` 是唯一读取上游内部 `tableDefs` 的位置。上游公开的 `Schema` 类型没有结构化表定义，因此这个适配点需要随 peer 版本验证。`src/dialect.ts` 集中维护方言名称和支持状态；具体的读取、DDL 与执行逻辑分别放在 `src/introspector/`、`src/ddl/` 和 `src/executor/`。

ts-grm 的模型注册表是进程级单例。CLI 在独立进程中加载模型，程序化使用时应避免在同一进程中混用互不相关的模型集合。`loadModelFiles` 在遍历前解析真实路径，对重复文件及目录循环去重，再通过 file URL 导入。vendor 适配器中的 `registeredEntityManager` 只读取注册模型，不再触发上游文件扫描；空路径调用的类型放宽已在支持范围的 peer 两端验证，保留仅通过模块副作用注册的模型。

## 框架无关的 DDL 入口

`src/ddl-entry.ts` 是 `ts-grm-migrate/ddl` 子路径唯一的公开入口，重新导出纯 `Schema` / `Diff` 类型、`SchemaDiffer`、五个方言生成器和共享 SQL 工具。它的运行时 import 图不得出现 `node:*`、`@ts-grm/*` 或 `proper-lockfile`；`tests/ddl-isolation.test.ts` 会同时校验源码与构建产物。

两条实现约束保证这个边界真实成立：

- `src/schema/model.ts` 与 `src/diff/types.ts` 使用结构镜像类型，而不是继承上游 `TableDef` / `ColumnDef`，因此生成的 `.d.mts` 不会引用 `@ts-grm/core`。
- `src/support/sha256.ts` 用纯 JS 提供 SHA-256 与 UTF-8 字节长度，不依赖 `node:crypto` 或 `Buffer`，且必须与 Node 摘要逐字节一致：MySQL（64）与 SQL Server（128）的超长标识符截断依赖它生成稳定名称，换哈希会让已有数据库与生成的 DDL 对不上。

主入口（`src/index.ts`）仍然重新导出同一批生成器，程序化调用方不受影响。

## 差分规则

数据库现状和模型目标都转成 `Schema` 后，由 `src/differ.ts` 比较。列按名字匹配；约束和索引按内容匹配，因为数据库或 ts-grm 生成的名字不一定稳定；列顺序不参与比较。

安装可选的 `ts-grm-patches` 包（`applyPatches()`，见 `src/schema/patches.ts`）后，列默认值与自增由模型提供：此时模型是这两个属性的权威 —— 没有 `default(...)` 的列目标态就是「无默认值」，`autoIncrement()` 通过 `autoIncrementManaged` 标记参与差分。未安装补丁时两者都不管理，只在数据库里存在的默认值与自增列不会被改动。列注释始终不管理。约束以目标态为准。模型派生表设置 `indexesManaged: false`，保留独立索引；程序化目标态可以明确管理它们。默认值比较位于 `src/schema/defaults.ts`，按列类型和方言进行精确数值比较；getter 异常会中止适配。模型的多态字段在适配时转换成普通列和数据库约束，之后不再保留 ts-grm 的模型语义。

SQLite 读取不到约束名，因此按内容比较尤其必要。部分 CHECK 表达式在数据库中会被重新格式化；等价表达式仍可能被判定为变更。需要扩大归一化范围时，应先补对应方言的真实数据库测试。

## 表管理范围

`src/table-filter.ts` 按操作编译 `excludeTables`：字符串使用完整表名 glob，RegExp 使用原生匹配且拒绝有状态的 `g`/`y` flags。各方言在解析不支持的结构之前过滤被排除的 catalog 行，并通过 `onExcludedReference` 保留这些表的外键依赖。

`Migrator` 在差分前同时过滤数据库现状和模型目标，将过滤后的结构传给 DDL 生成器。被排除表可以保留查询模型，缺表和结构差异均不参与管理。迁移历史表始终保留。受管理表引用被排除表时拒绝操作；被排除表引用受管理表时，阻止对被引用表生成结构变更。已有 SQL 文件仍按原文执行。

从 `0.1.0-alpha.10` 起默认禁止自动删表，仅显式设置 `allowDropTables: true` 才启用。该配置改变生成计划，不改变结构比较：原始 diff 仍用于严格 drift 检查及 baseline 校验；保留表仍放入 DDL 目标上下文，以便恢复临时拆除的入向外键。删列和已有 SQL 文件不受影响。参见[自动删表控制](migrations.md#控制自动删表)。

## 迁移与恢复

`src/migrator.ts` 管理 `baseline`、`dev`、`deploy`、`push` 和 `resolve`；`dev --create-only` 仅生成文件。`dev`、`deploy` 和 `push` 共用历史完整性与连续前缀校验，待应用文件阻止生成新迁移。PostgreSQL DDL 按解除依赖、表和列变更、键与索引、外键的阶段排序。迁移文件使用独占创建，并用 checksum 检查已应用文件是否被修改。执行前先写入未完成记录；进程中断或记账失败后，后续部署不会自动重放，需先检查数据库，再使用 `resolve`。

`baseline` 要求迁移文件及历史为空、受管理结构与模型一致。从数据库现状生成初始 SQL 后，先写文件再记录已应用，不执行文件中的业务 DDL。记账失败会保留文件，可核验后通过 `resolve --applied` 恢复。该流程使用与其他迁移操作相同的进程锁和数据库锁。

同一项目的本地并发由 `src/lock.ts` 的进程锁限制，跨机器并发由数据库锁限制。PostgreSQL、SQLite 和 SQL Server 把迁移 SQL 与成功记录放在同一事务中。MySQL 和 Oracle 的 DDL 可能隐式提交，失败后必须根据实际数据库状态决定如何恢复。

`src/drift.ts` 在迁移后再次读取数据库，并比较它与当前模型。它不重放全部迁移文件，因此不能证明历史文件与数据库从未发生偏离；已应用文件的 checksum 检查覆盖的是文件修改。

SQLite 需要重建表的变更目前明确报错。安全重建还需要处理外部外键、索引及数据搬迁，不能仅靠把旧表改名解决。其他方言的结构限制见 [README](README.md#数据库支持与配置)。

## 验证修改

运行 `corepack yarn check` 做静态检查、构建和本地测试。数据库测试使用 `corepack yarn test:postgres-mysql` 和 `corepack yarn test:servers`；没有相应数据库环境时，普通测试会跳过这些用例。版本范围的验证步骤见 [兼容性](compatibility.md)。

支持从空数据库开始，或为受支持的存量表建立经过校验的基线。`excludeTables` 定义不受管理的物理表，对跨范围外键采用保守限制。主动省略影子库，避免实例准备与历史重放成本。`check` 是只读的严格模型比较，不重放迁移历史。参见 [迁移工作流](migrations.md)。
