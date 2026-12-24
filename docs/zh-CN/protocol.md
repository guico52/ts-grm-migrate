# JSON 操作规范与核心抽象

预览版 v1 · [English](../protocol.md) · [完整订单示例](../examples/orders.history.mjs)

一个订单字段从 `user_id` 改名为 `buyer_id`，再改成 `member_id`。后来另一位开发者又新建了 `user_id`。原来的外键应该指向谁？

**外键继续指向 `member_id`。** 客户端写名称，引擎在每一步把名称解析成对象 ID。重命名保留 ID，重新创建分配新 ID。结构、历史和执行计划都沿用这个规则。

## 一个请求经过哪些层

```mermaid
flowchart TD
  Client["CLI、Web UI、AI Agent 等客户端"] -->|"ChangeSet"| Apply["校验、展开复合操作、绑定 ID"]
  Base["上一版 Catalog"] --> Apply
  Apply --> Next["新 Catalog"]
  Next -->|"CatalogQuery"| Query["结构与依赖查询"]
  Apply --> Log["OperationLog"]
  Log --> Store["OperationStore 按版本保存"]
  Store -->|"replayHistory"| Next
  Store -->|"compileHistory"| Plan["每一版的 DdlPlan"]
  Log -->|"compileOperationLog"| Plan
  Plan --> Review["检查步骤、事务策略及风险"]
  Review -->|"inspectDdlPlan"| Report["只读预检报告"]
```

| 抽象 | 回答的问题 | 关键内容 |
| --- | --- | --- |
| `ChangeSet` | 客户端希望修改什么 | 请求 ID、基础版本、有序复合操作 |
| `Catalog` | 某一版有哪些对象 | 版本号、稳定 ID、名称、定义、依赖及已接受的请求 |
| `AtomicOperation` | 每一步具体改变了什么 | 操作 ID、目标 ID、变更前后的对象 |
| `OperationLog` | 怎样复现这一次修改 | 已绑定的原子操作、基础与结果摘要、内容摘要 |
| `CatalogQuery` | 怎样读取结构 | 对象、范围、筛选、投影、依赖方向 |
| `OperationStore` | 如何跨进程保存版本 | `load()`、`append(log)` |
| `DdlPlan` | 应按什么顺序修改一个数据库 | 方言、步骤、事务模式、SQL、风险与删除清单 |
| `HistoryPlan` | 从已部署版本到目标版本还差哪些变更 | 版本区间、目标结构、逐版执行计划 |

`ts-grm-migrate/protocol` 和 `ts-grm-migrate/compiler` 可在浏览器中运行。文件存储通过 Node.js 专用的 `ts-grm-migrate/operation-store` 提供。客户端可以共用 JSON 契约，无须传入驱动、模型类或原始 DDL。

## 订单表的三个版本

在分支根目录安装依赖后运行以下命令。示例使用独立临时目录，结束时清理，不连接数据库。

```sh
npm run build
node docs/examples/orders.history.mjs
```

| 逻辑版本 | 输入 | 原子操作数 | 结果 |
| --- | --- | ---: | --- |
| 1 | [创建用户表与订单表](../examples/orders.changeset.json) | 17 | 建立主键、外键、唯一约束、金额检查及复合索引 |
| 2 | [连续改名](../examples/orders.rename.json) | 4 | 两次表改名和两次字段改名，保留全部对象 ID |
| 3 | [复用旧列名](../examples/orders.reuse.json) | 2 | 新列 `user_id` 有独立索引，允许空值 |

### 1. 用复合定义表达建表意图

`table.create` 的 `definition` 中可以同时声明字段、键、关系、检查与索引。以下是订单表的三个定义片段。

```json
{
  "columns": {
    "id": { "type": "int64", "primary": true, "identity": true },
    "amount": {
      "type": "decimal", "precision": 18, "scale": 2,
      "default": { "decimal": "0.00" },
      "check": { "gte": [{ "self": true }, 0] }
    }
  },
  "relations": {
    "user": { "kind": "manyToOne", "target": "users", "index": true }
  },
  "indexes": {
    "idx_orders_amount": { "columns": [{ "column": "amount", "order": "desc" }] }
  }
}
```

先创建被引用的 `users`。关系简写会根据 `users.id` 的类型创建 `user_id`，并生成外键和索引。需要复用已有列或关联复合键时，显式声明 `foreignKeys`。JSON 对象的字段顺序不控制建表顺序。需要指定列顺序时用 `columnOrder` 完整列出所有显式字段。

### 2. 同一个请求内按顺序解析名称

```json
{
  "protocolVersion": 1,
  "kind": "changeset",
  "id": "orders-v2",
  "baseRevision": 1,
  "operations": [
    { "op": "table.rename", "target": "orders", "name": "purchases" },
    { "op": "table.rename", "target": "purchases", "name": "sales_orders" },
    {
      "op": "table.alter",
      "target": "sales_orders",
      "operations": [
        { "op": "column.rename", "target": "user_id", "name": "buyer_id" },
        { "op": "column.rename", "target": "buyer_id", "name": "member_id" }
      ]
    }
  ]
}
```

第二步能引用第一步刚改出的名称。请求全部通过后，逻辑版本从 1 升到 2。任何一步失败，原结构保持不变。日志记录四步，PostgreSQL 计划只需两条语句。

```sql
alter table "public"."orders" rename to "sales_orders";
alter table "public"."sales_orders" rename column "user_id" to "member_id";
```

合并仅适用于同一对象的相邻重命名。通过临时名称交换两个字段时会保留必要的中间步骤。

### 3. 用查询确认依赖

第 3 版重新创建 `user_id` 后，[查询原字段的依赖](../examples/orders.dependencies.json) 会得到以下结果。

```json
{
  "revision": 3,
  "items": [
    { "kind": "foreignKey", "name": "fk_orders_user" },
    { "kind": "index", "name": "idx_orders_user" }
  ]
}
```

要删除 `member_id`，先处理这两个依赖。直接删除会得到 `dependency_exists`，可从 `ProtocolError.dependencies` 读取阻塞对象。

## 操作语言速查

| 动作 | 适用对象 | 主要字段 |
| --- | --- | --- |
| `create` | 表、列、键、检查、索引 | `name`、`definition` |
| `alter` | 上述七种对象 | `target`、`changes`。表支持嵌套 `operations`，列可用 `unset` 清除默认值、注释或自增属性 |
| `rename` | 上述七种对象 | `target`、`name` |
| `drop` | 上述七种对象 | `target`。删除表会移除所属成员，外部依赖须先处理 |
| `get`、`list` | 表或指定种类的成员 | 查询文档使用 `kind: "query"`、`source: "working"`，支持 `select`，列表可用 `where` |
| `table.find`、`object.list`、`object.dependencies` | 按名称找表、跨种类列举对象、查依赖 | 可以按表限定范围。依赖查询支持 `incoming`、`outgoing` 和 `recursive` |

七种对象是 `table`、`column`、`primaryKey`、`unique`、`foreignKey`、`check`、`index`。操作名由对象和动作组成，例如 `index.create`。查询面向结构元数据，不读取业务行。

- 表引用可写 `"orders"` 或 `{"schema":"shop","table":"orders"}`。独立成员操作可以用 `table` 指定归属，嵌套操作继承所在表。列目标还可写 `{"table":"orders","column":"amount"}`。已有对象可以用 `{"id":"实际对象 ID"}` 引用。
- 数值类型包括 `int16`、`int32`、`int64`、`float32`、`float64`、`decimal`。超出安全整数范围时用 `{"int64":"9223372036854775807"}`。小数可用 `{"decimal":"19.90"}`。
- 其他类型包括 `string`、`fixedString`、`text`、`boolean`、`enum`、`date`、`time`、`timestamp`、`uuid` 和 `json`。列默认非空。时间戳的当前时间默认值写作 `{"fn":"currentTimestamp"}`。
- 表达式用 `self` 指代所在列，用 `{"column":"amount"}` 引用指定列。支持比较、算术、布尔组合、`in`、`notIn`、`between`、`like`、空值判断，以及 `abs`、`lower`、`upper`、`length`、`coalesce`。

## 保存版本与增量编译

```js
import { applyChangeSet, operationLog, replayHistory } from 'ts-grm-migrate/protocol';
import { FileOperationStore } from 'ts-grm-migrate/operation-store';
import { compileHistory } from 'ts-grm-migrate/compiler';

const store = new FileOperationStore('./schema-history');
const base = (await store.load()).catalog;
const result = applyChangeSet(base, input);
if (result.operations.length) await store.append(operationLog(base, result));

const { logs } = await store.load();
const atV1 = replayHistory(logs, 1);
const pending = compileHistory(logs, 'postgres', { fromRevision: 1 });
```

- `input` 是变更集对象或原始 JSON 文本。建议跨客户端使用固定的请求 `id` 和 `baseRevision`。同一请求重试不增加版本，同 ID 不同内容报 `id_conflict`。过期请求报 `stale_revision`。
- 每版保存到一个 `0000000000000001.operation.json` 形式的文件。使用同目录临时文件和硬链接发布，需要支持硬链接的文件系统。并发写入同一版本时只允许一个内容胜出。重复追加同一日志返回 `appended: false`。
- 历史从空目录的第 0 版开始。加载时逐版检查连续性、摘要、对象引用、操作前后状态。缺少中间版本或文件损坏会拒绝加载。摘要无法证明发布者身份。若要发现尾部日志被整体移除，请在存储之外另行保留预期版本和摘要。
- `compileHistory` 先校验整条日志链，按 `(fromRevision, toRevision]` 给出逐版计划。默认从 0 到最新版本。两个边界相等时返回空计划。第 1 版已部署且历史到第 3 版时，传入 `fromRevision: 1` 即可得到第 2、3 版。
- **逻辑版本与数据库部署进度分别记录。** 保存日志不会执行 SQL，也不会写入数据库迁移历史。只有在目标库确实匹配起点时才能跳过历史版本。逐版执行时，应在上一版成功之后再对下一版运行 `inspectDdlPlan`。

## 风险与执行

风险状态按优先级为 `blocked`、`unknown`、`review`、`clear`。分别表示已发现冲突、尚无法确认、需要人工评估和未检测到待处理风险。检查 `steps` 的顺序与 `operationIds` 可以追溯到原子操作。

PostgreSQL 和 SQL Server 使用事务型计划。MySQL 和 Oracle 需要考虑隐式提交与部分成功。SQLite 整表复制须显式启用 `sqliteRebuild: true`，并使用 `executeSqlitePlan(db, plan)`。内置预检与 SQLite 执行器只接受在当前进程中编译出的计划。跨进程传输日志后重新编译。详见[方言能力与执行限制](../protocol.md#dialect-boundaries)。

## 给工具作者的 JSON Schema

| 文档 | 运行时导出 | 使用时机 |
| --- | --- | --- |
| [变更集](../schemas/changeset.schema.json) | `changeSetSchema()` | 编辑器补全、生成写请求 |
| [结构查询](../schemas/query.schema.json) | `querySchema()` | 选择查询操作与返回字段 |
| [结构快照](../schemas/catalog.schema.json) | `catalogSchema()` | 读取、展示及交换版本结构 |
| [操作日志](../schemas/operation-log.schema.json) | `operationLogSchema()` | 传输和保存已绑定的变更 |

四份文件使用 JSON Schema 2020-12，由运行时定义导出。在构建后运行 `node scripts/export-protocol-schemas.mjs` 可刷新文件。结构校验通过后，还要由引擎验证引用、类型兼容性与依赖。原始 JSON 文本还支持重复键检查。
