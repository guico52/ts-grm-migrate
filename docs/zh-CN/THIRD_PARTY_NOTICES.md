# 第三方声明

[English](../../THIRD_PARTY_NOTICES.md) | 简体中文

本项目原创代码使用 MIT，见 [LICENSE](../../LICENSE)。依赖和适配部分保留其各自许可证。

## ts-grm

`src/vendor/ts-grm.ts` 中的 `TableDef`、`ColumnDef` 和约束类型声明改写自 ts-grm 的
`schema_def.ts`：保留迁移器需要的字段，调整类型名称和引用，并添加本项目的适配接口及实现。
`src/schema/model.ts` 中的自包含镜像类型（`Schema`、`Table`、`Column`、约束与 `CascadeType`
形状）同样来自上游声明，但只保留 DDL 子路径需要的字段，从而不依赖 `@ts-grm/*` 的类型。
上游文件署名为陈涛 (Chen Tao)，上游包标记为 Apache-2.0。改写部分保留其许可与署名；
本项目其余原创代码使用 MIT。

- @see https://github.com/babyfish-ct/ts-grm/blob/fe78eb6c323bf335ff23650a414856eb36bfbce7/packages/sql/src/impl/schema_def.ts
- @see https://github.com/babyfish-ct/ts-grm/blob/fe78eb6c323bf335ff23650a414856eb36bfbce7/packages/sql/package.json
- [Apache-2.0 全文](../../LICENSES/Apache-2.0.txt)

发布包将 `@ts-grm/core` 和 `@ts-grm/sql` 保留为外部 peerDependencies，不嵌入上游实现。
两者都标记为 **optional**：只用 `ts-grm-migrate/ddl` 的消费者不必安装 ORM；主入口与 CLI 仍需要宿主安装。
其他数据库驱动也为外部依赖，其许可证由各自包提供。

## proper-lockfile

本地原子租约使用 MIT 许可的外部依赖 `proper-lockfile`。其依赖的许可证由各自发布包提供。

- @see https://github.com/moxystudio/node-proper-lockfile

## picomatch

物理表名的 glob 模式使用外部 MIT 许可的 `picomatch` 包编译。

- @see https://github.com/micromatch/picomatch

## Zod

实验性协议入口使用 [Zod](https://github.com/colinhacks/zod)（MIT 许可）校验文档、推导 TypeScript 类型并导出 JSON Schema。
