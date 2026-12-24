# ts-grm-migrate

[English](../../README.md) | 简体中文

面向 [ts-grm](https://github.com/babyfish-ct/ts-grm) 的数据库结构管理工具，支持 PostgreSQL、MySQL、SQLite、SQL Server 和 Oracle。可以从模型生成可审核的 SQL 迁移文件，记录部署历史，检查实际库与模型的差异。独立的 `ts-grm-migrate/ddl` 入口也可以直接接收普通 Schema 对象。

支持从空数据库开始，也支持通过 `tgm baseline` 接管受支持的既有表。使用 `excludeTables` 的精确名称、glob 或 RegExp 可将指定物理表排除在管理范围外。未发布版本支持从部分表生成模型、离线生成迁移和隔离重放。见[升级与部署指南](workflows.md)。

## JSON 操作协议预览

先看[中文规范与核心抽象](protocol.md)。构建后运行 `node docs/examples/orders.history.mjs`，可以观察同一张订单表如何跨三个版本保存、重放、复用旧名称并生成增量 SQL。

`json-operation` 分支新增了实验性入口 `ts-grm-migrate/protocol`，供客户端在内存中编辑数据库结构。客户端按名称提交操作，引擎分配稳定的对象 ID、展开复合操作并检查依赖。字段改名后，外键、索引和结构化 CHECK 仍然引用原字段。

在本分支安装依赖并执行 `npm run build` 后，可以在仓库根目录用 Node ESM 运行下面的例子。

```js
import { readFileSync } from 'node:fs';
import { emptyCatalog, queryCatalog } from 'ts-grm-migrate/protocol';
import { compileChangeSet } from 'ts-grm-migrate/compiler';

const orders = readFileSync('docs/examples/orders.changeset.json', 'utf8');
const initial = compileChangeSet(emptyCatalog(), orders, 'postgres');
const next = compileChangeSet(initial.catalog, {
  protocolVersion: 1, kind: 'changeset', id: 'rename-orders', baseRevision: 1,
  operations: [
    { op: 'table.rename', target: 'orders', name: 'purchases' },
    { op: 'table.rename', target: 'purchases', name: 'sales_orders' }
  ]
}, 'postgres');
console.log(next.statements);
// [ 'alter table "public"."orders" rename to "sales_orders"' ]
const { items } = queryCatalog(next.catalog, {
  protocolVersion: 1, kind: 'query', source: 'working',
  op: 'table.get', target: 'sales_orders'
});
console.log(items[0].name, next.operations[0].target.id === items[0].id);
// sales_orders true
```

只编辑内存中的结构时，可以使用 `ts-grm-migrate/protocol` 的 `applyChangeSet`。`ts-grm-migrate/compiler` 支持离线生成 PostgreSQL、SQLite、MySQL、SQL Server 和 Oracle 的迁移计划。执行前请查看 `steps`、`transaction`、`risks` 和 `drops`。调用 `inspectDdlPlan(plan, connection)` 可在原库只读检查空值、重复键、孤立外键和类型收窄等风险。

SQLite 重建表需要显式传入第四个参数 `{ sqliteRebuild: true }`，并使用 `executeSqlitePlan(db, plan)` 执行，不能直接拼接 SQL。MySQL 和 Oracle 的 DDL 可能隐式提交，需要提前准备恢复方案。已发布的 alpha.11 暂不包含这两个入口。详见[执行计划与风险说明](../protocol.md#execution-and-risk-review)和[完整订单表示例](../examples/orders.changeset.json)。

## 功能清单

- **增量迁移**：对比你的模型与数据库现状，生成可读的 SQL 迁移文件，并记录应用历史
- **部分接管存量库**：为受支持的既有表建立 baseline，按精确名称、glob 或 RegExp 排除其他表，并保留其查询模型
- **SQL 审核**：`dev --create-only` 生成待应用文件，审核和编辑后再部署
- **严格检查**：`check` 对模型与数据库的差异返回非零退出码
- **按序部署**：把所有未应用的迁移依次应用到目标库（部署 / CI 场景）
- **快速同步**：快速执行迁移SQL，将数据库同步为model定义的形状
- **迁移后对账**：应用完再核对数据库与模型，不一致就指出「哪个库、哪张表、差在哪」
- **失败可恢复**：迁移中途失败会记入历史并阻止后续部署，用 `resolve` 修正状态后继续
- **列默认值与自增**：安装可选包 [`ts-grm-patches`](https://www.npmjs.com/package/ts-grm-patches) 后，模型可声明 `default(...)` 与 `autoIncrement()`，迁移会生成对应的数据库能力

## 状态与安装

**Alpha，已发布到 [npm](https://www.npmjs.com/package/ts-grm-migrate)。** 首版为 `0.1.0-alpha.0`；
仅承诺下表列出的验证范围，不保证任意数据库结构或历史版本兼容。
运行环境与当前 ts-grm 工具链一致：Node `>=24.11.0`、ESM。
开发使用 Yarn 4.1.0、TypeScript 7、tsdown、Biome 与 Vitest 4。仓库脚本全部是 TypeScript，由 Node 原生类型擦除直接执行，无需 `tsx` 或 `ts-node`。

在使用者项目中安装。以下命令对应下方的 PostgreSQL 快速开始示例：

```sh
npm install @ts-grm/core@0.0.13 @ts-grm/sql@0.0.13 pg
npm install -D ts-grm-migrate@next
```

- core/sql 是 **optional** peerDependencies：主入口与 CLI 需要宿主安装，`ts-grm-migrate/ddl` 不需要。使用时要保持**相同版本**；已发布的 `0.1.0-alpha.11` 支持 `>=0.0.9 <0.0.14`。
  这是已验证范围，不自动承诺未来版本；验证方法见 [兼容性](compatibility.md)。
- 数据库驱动按需安装，完整列表见下方支持表。
- `@next` 跟随预发布版本；需要固定版本时请写明版本号，例如 `ts-grm-migrate@0.1.0-alpha.11`。
- 安装后使用 `npx tgm`，或通过包管理器运行 `tgm` / `ts-grm-migrate`。

在依赖未提升到根目录的 workspace 中（例如 Bun 安装布局），npm 的 workspace 查找可能漏掉子项目中的 CLI，或启动根目录中的其他版本。在子项目目录中可使用：

```bash
npx --workspaces=false tgm dev --create-only -n init
```

这样 npm 会在当前项目中查找命令。如果 npm 报 `No versions available for tgm`，说明未找到本地可执行文件，正在查找名为 `tgm` 的 npm 包；应该安装的包是 `ts-grm-migrate`。请确认 `node_modules/.bin/tgm` 最终指向实际存在的 `dist/bin.mjs`；链接损坏时，使用项目原有的包管理器重新安装依赖。此时 CLI 尚未启动，不能由迁移工具修复 npm 的命令解析。[npm exec 的 workspace 行为](https://docs.npmjs.com/cli/npm-exec/)。

## 快速开始

> **前置：项目需是 ESM** —— 给 `package.json` 加上 `"type": "module"`。
> ts-grm 的模型注册表是**模块级单例**，migrate 必须与你的模型共用同一份 **ESM** 实例；
> 若模型是 CommonJS，它会把模型注册到另一份实例上，migrate 看不到任何模型。

在项目根建一个配置文件：

```ts
// ts-grm-migrate.config.ts
import { defineConfig } from "ts-grm-migrate";

export default defineConfig({
  dialect: "postgres",
  database: { host: "localhost", database: "app", user: "postgres" },
  models: ["./src/models"], // 交给 ts-grm 加载你的模型（.ts 或编译后的 .js）
  // language: "zh-CN",    // 可选：项目中的 CLI 命令默认使用中文
});
```

然后：

```sh
npx tgm dev --create-only -n init  # 生成 SQL 供审核
# 审核生成文件后：
npx tgm deploy                    # 应用初始迁移
npx tgm check                     # 检查模型是否一致
npx tgm dev              # 不写名字也行：迁移只用时间戳命名
npx tgm status           # 看看应用了哪些、还剩哪些
```

### 接管存量数据库

`baseline` 与 `excludeTables` 从 `0.1.0-alpha.8` 起提供；`allowDropTables` 从 `0.1.0-alpha.9` 起提供，并从 `0.1.0-alpha.10` 起默认 `false`。

保留应用查询需要的全部模型，用排除规则指定由其他系统维护结构的表：

```ts
export default defineConfig({
  dialect: "postgres",
  database: { connectionString: process.env.DATABASE_URL },
  models: ["./src/models"],
  excludeTables: ["sys_*", /^archive_\d{6}$/, "external_users"],
});
```

```sh
npx tgm check                      # 先对齐受管理表与模型的差异
npx tgm baseline -n initial        # 生成初始迁移，并记录为已应用
```

`baseline` 要求迁移文件及历史为空，且受管理结构与模型一致，不修改业务表或数据。被排除模型仍可供应用查询，但 tgm 不创建对应表、不同步其结构、不报告其 drift。排除配置不会阻止已有迁移 SQL 执行。跨管理范围外键仍有限制，详见[接管流程、匹配规则与恢复方式](migrations.md#接管存量数据库与忽略表)。

### 配置项

- **`dialect`**：数据库方言，可选 `postgres`、`sqlite`、`mysql`、`mssql`、`oracle`，默认 `postgres`。
  它决定使用哪个数据库驱动，以及结构读取、SQL 生成和迁移执行的具体实现；各方言的驱动依赖与支持范围见下表。
- **`database`**（必填）：数据库连接，字段含义随方言变化，见下文示例
- **`models`**（必填）：模型文件或目录，相对项目根，必须写成 `./xxx` 或 `../xxx`。
  支持 `.ts`、`.mts`、`.js`、`.mjs`，跳过声明文件。**必须是 ESM** —— 项目声明 `"type": "module"`、使用 `.mts`/`.mjs`，或指向编译后的 ESM 产物（`.js`）。tgm 内部将文件路径转成 `file:` URL，支持 Windows 盘符及 UNC 路径；配置继续使用相对文件路径。
- `allowDropTables`：是否允许自动删表，`0.1.0-alpha.10` 起默认 `false`。仅显式设为 `true` 才自动删表；省略或设为 `false` 时，生成迁移和 `push` SQL 均跳过 `DROP_TABLE`；严格 drift 检查、列变更和已有迁移 SQL 不受影响，见[自动删表控制](migrations.md#控制自动删表)
- `excludeTables`：可选的 `(string | RegExp)[]`，匹配物理表名；字符串使用 glob，RegExp 使用 JavaScript 语义且不能带 `g`/`y` flags。被排除表可以保留查询模型
- `language`：项目的 CLI 默认语言，可选 `en` 或 `zh-CN`，默认 `en`；命令行 `--lang` 可临时覆盖
- `migrationsDir`：迁移文件目录，默认 `./src/ts-grm`
- `schema`：目标 schema，PostgreSQL 默认 `public`，SQL Server 默认 `dbo`，Oracle 默认登录用户
- `lockPath`：进程锁文件，默认 `./.ts-grm-migrate.lock`
- `seed`：可选的 `{ command: string, args?: string[] }`，供 `tgm seed` 执行，见下文

配置文件在项目根自动查找（`.ts` / `.mts` / `.mjs` / `.js`），也可以用 `--config <path>` 指定。
`.ts` 的模块类型跟随项目：CommonJS 项目请用 `.mts`，或给 `package.json` 加 `"type": "module"`。

## 数据初始化（seed）

在现有配置中添加可选的 `seed` 可执行文件及参数数组：

```ts
seed: {
  command: "node",
  args: ["./src/ts-grm/seed.ts"],
},
```

部署 schema 后显式执行：

```sh
npx tgm deploy && npx tgm seed
npx tgm seed -- --environment development
```

脚本可以使用应用自身的 ts-grm client 工厂或数据库驱动。连接配置与目标 schema 应复用应用的设置。例如，使用快速开始中的 PostgreSQL 配置，且迁移已在 `public` 中创建 `app_role(code, label)` 表时：

```ts
// src/ts-grm/seed.ts
import { Pool } from "pg";
import config from "../../ts-grm-migrate.config.ts";

const pool = new Pool(config.database);
try {
  await pool.query(
    `insert into app_role(code, label) values ($1, $2)
     on conflict(code) do update set label = excluded.label`,
    ["reader", "Reader"],
  );
} finally {
  await pool.end();
}
```

- `command` 是可执行文件，不是 shell 命令字符串。每个参数分别放入 `args`；引号、空格及 shell 字符按字面量传入。项目及其祖先目录的 `node_modules/.bin` 优先于继承的 PATH。Windows 请使用 `node` 等原生可执行文件并传入 runner 的 JavaScript 入口，不要直接执行 `.cmd` / `.bat` 包装脚本。
- 相对路径均以 CLI 工作目录解析，即使 `--config` 指定了其他目录的配置文件。脚本继承环境变量及终端输入输出。CLI 不自动加载 `.env`，请在配置或脚本中加载，或在启动时提供环境变量。
- Node 可以运行原生类型剥离支持的 TypeScript；需要额外转换或路径别名时，使用编译后的 ESM 脚本或项目已安装的 TypeScript runner。
- `--` 后的参数原样追加到配置参数之后，由脚本自行解析环境、数据集等业务选项。
- 每次调用都执行脚本。迁移命令不自动 seed，seed 不创建迁移历史或锁。连接关闭、事务、依赖顺序及幂等性由脚本负责。并发 seed 或 seed 与迁移重叠执行，由应用或部署流程协调。
- 未配置 seed、启动失败或中断均视为失败；保留脚本的数字退出码，SIGINT / SIGTERM 对应 130 / 143。POSIX 下会向 seed 进程组转发信号，五秒内未退出则强制结束。Windows 中断会结束直接子进程，后代进程的清理由 runner 负责。

随 schema 版本执行一次的数据变更放入 migration SQL，可重复初始化的数据放入 seed。这一划分参考 [Prisma 的显式 seed 工作流](https://docs.prisma.io/docs/orm/v7/prisma-migrate/workflows/seeding)。

程序化调用可使用 `runSeed(seed, cwd, args?)`，返回退出码、继承进程输入输出，并在执行期间临时处理 SIGINT / SIGTERM；不创建 migration runtime。

## 默认值与自增（可选）

上游 ts-grm 的列元数据既不表达列默认值，也不表达自增，模型自己无法声明
`serial` / `identity` / `auto_increment` 或 `DEFAULT`。当前版本里这部分能力由配套包
[ts-grm-patches](https://www.npmjs.com/package/ts-grm-patches) 提供 —— 与本工具一起安装：

```sh
npm install -D ts-grm-patches@0.1.0
```

`ts-grm-patches@0.1.0` 要求 core/sql 均为 `0.0.13`；迁移器 `0.1.0-alpha.11` 不使用补丁时支持 `0.0.9`–`0.0.13`。

然后在**任何 `model(...)` 定义之前**调用一次：

```ts
import { applyPatches } from "ts-grm-patches";

applyPatches();
```

```ts
const User = model(
  "User",
  "id",
  class {
    id = prop.i32().autoIncrement();          // serial / identity / auto_increment
    status = prop.str(20).default("active");  // 字面量
    createdAt = prop.dt().default(dsl.native.date`now()`); // SQL 表达式
  },
);
```

migrate 侧无需任何配置：适配器会探测补丁并接管这两个属性。补丁只负责声明与承载元数据，
把它们翻译成 DDL 是本工具的职责。

装上补丁后的行为变化：

- **模型成为这两个属性的权威**：没有 `default(...)` 的列按「无默认值」参与 diff，
  只在数据库里存在的默认值会被删掉（`alter column ... drop default`）。
  未安装补丁时，migrate 不碰数据库里已有的默认值与自增。
- `autoIncrement()` 与 `default(...)` 不能声明在同一列上，同时写会直接报错。
- **PostgreSQL / SQL Server / Oracle / SQLite 的已有列上开关自增需要手工 SQL 迁移**，参见 [工作流](migrations.md#自定义-sql-与无法自动生成的变更)。MySQL 支持切换已有列并同时更新默认值。所有方言支持建表时声明自增；SQLite 不支持向已有表添加自增列。
- 表达式默认值只接受 `dsl.native.*`（例如 `` dsl.native.str`uuid_generate_v4()` ``）；
  其它 ts-grm 表达式节点会被拒绝，而不是拼出一段可疑的 SQL。字面量需与列的值类型一致。
- 若 `applyPatches()` 在模型定义之后才调用，该模型的列不受影响。

各方言的渲染方式：

- **PostgreSQL**：`autoIncrement()` → `generated by default as identity`
- **MySQL**：`auto_increment`
- **SQLite**：`INTEGER PRIMARY KEY AUTOINCREMENT`（必须是单列整数主键；给已有表加会报错），
  表达式默认值写成 `default (expr)`
- **SQL Server / Oracle**：`identity(1,1)` / `generated by default as identity`

数据库 catalog 里的写法与模型侧不同（PostgreSQL 会补 `'active'::character varying` 之类的 cast，
SQL Server 会给表达式套括号、给字符串加 `N` 前缀，MySQL 会给数值默认值也加引号）。
差分只移除与目标类型兼容的整个字面量 cast，并归一外层括号及方言专属前缀。文本数字保持文本语义，数值比较不损失浮点精度，表达式内部 cast 保留。无法证明等价时仍报告差异。元数据 getter 读取失败会中止迁移，不会被解释成删除属性。

## 框架无关的 DDL（`ts-grm-migrate/ddl`）

自 `0.1.0-alpha.11` 起提供。

DDL 层可以单独导入：不连数据库、不加载模型、不读写迁移文件或历史表，也不加进程锁；运行时模块图与类型声明都不依赖 `node:*` 或 `@ts-grm/*`。适用于表结构来自运行时元数据的场景（多租户、低代码平台），或在浏览器 / Worker / Deno / Bun 里生成 DDL。

```ts
import { PostgresDdlGenerator, SchemaDiffer, emptySchema } from "ts-grm-migrate/ddl";
import type { Column, Schema } from "ts-grm-migrate/ddl";

const id: Column = {
  name: "ID",
  type: "integer",       // 目标方言的物理类型
  nullable: false,
  length: undefined,
  default: undefined,
  autoIncrement: true,
  autoIncrementManaged: true,
  ordinal: 1,
  comment: undefined,
};

const target: Schema = {
  tables: [
    {
      name: "USER",
      columns: [id],
      constraints: [
        { kind: "PRIMARY_KEY", name: undefined, columns: ["ID"], implicit: undefined },
      ],
      indexes: [],
    },
  ],
};

// 从空库建表
const createSql = new PostgresDdlGenerator().createStatements(target);

// 或对比两份结构，只渲染变更
const diff = new SchemaDiffer().diff(emptySchema(), target);
const alterSql = new PostgresDdlGenerator().statements(diff);
```

两个调用都是纯函数：同一份 `Schema` 永远产出同一份 SQL。`Schema` 是可 JSON 序列化的纯数据，版本化快照中包含这份结构。

注意：

- `type` 是**物理**类型字符串（`varchar(50)`、`timestamptz`、`int`），不是逻辑类型。必须与数据库对该方言的报告一致，否则和 introspect 结果的比较永远不会收敛。
- `default` 是 SQL 片段（`"'active'"`、`"0"`、`"now()"`）。`""` 表示删除默认值，`undefined` 表示该目标不管理默认值。
- `autoIncrement: true` 要同时设置 `autoIncrementManaged: true`，否则已有列的自增变化不会参与 diff。
- 类型声明自包含：使用者不需要安装 `@ts-grm/core` 或 `@ts-grm/sql` 就能通过类型检查并运行。两者都是 optional peer，普通 `npm install ts-grm-migrate` 不会自动拉取。
- 主入口仍然重新导出全部生成器，现有程序化调用方不受影响。

这个入口**不**读数据库、不加载模型、不对比迁移历史、不写文件；这些仍由主引擎负责。

## 数据库支持与配置

| `dialect` | 驱动依赖 | 支持范围 |
| --- | --- | --- |
| `postgres`（默认） | `pg` | PostgreSQL，schema 默认 `public` |
| `sqlite` | `better-sqlite3` | 基础迁移，工作区版本支持受限表重建 |
| `mysql` | `mysql2` | MySQL 8.0.16+ / InnoDB，`lower_case_table_names=0` |
| `mssql` | `mssql` | SQL Server 2016+，schema 默认 `dbo`；已验证 SQL Server 2022 |
| `oracle` | `oracledb` | Oracle 19c+，schema 默认登录用户；已验证 Oracle Free 23 |

SQL Server 示例：

```ts
export default defineConfig({
  dialect: "mssql",
  database: {
    host: "localhost", port: 1433, database: "app", user: "app", password: process.env.DB_PASSWORD,
    // 本地自签名测试证书可启用；生产环境默认校验证书。
    trustServerCertificate: true,
  },
  schema: "dbo",
  models: ["./src/models"],
});
```

Oracle 示例（Thin mode，无需安装 Oracle Client）：

```ts
export default defineConfig({
  dialect: "oracle",
  database: {
    user: "APP", password: process.env.DB_PASSWORD,
    connectionString: "localhost:1521/FREEPDB1",
  },
  models: ["./src/models"],
});
```

Oracle `database.database` 表示 service name，也可用 `host` / `port` / `database` 代替
`connectionString`。Oracle schema 必须已存在；SQL Server 会创建尚不存在的目标 schema。
SQL Server 和 Oracle 的自动生成 DDL 与历史表均限定目标 schema，避免读写落在不同命名空间。

Oracle 用户需要 `CREATE SESSION`、`CREATE TABLE`、表空间配额；创建 identity 列还需要
`CREATE SEQUENCE`。数据库锁使用 `DBMS_LOCK`，需由 DBA 授权：

```sql
GRANT EXECUTE ON SYS.DBMS_LOCK TO APP;
```

MySQL / Oracle 的 DDL 会隐式提交，失败可能留下部分改动。`resolve --rolled-back` 仅修改历史状态，
**不会撤销 SQL**；应先手工恢复数据库再重试，或补完 SQL 后 `resolve --applied`。
PostgreSQL、SQLite、SQL Server 在同一事务内执行迁移 SQL 并记录成功，记账失败也会回滚。
所有方言都会在执行前持久化未完成记录；进程中断、连接丢失或记账失败后会阻止自动重放，
需检查数据库实际状态，再使用 `resolve`。未完成记录在 `status` 中显示为 failed。
`status` 仅将确认不存在的历史表视为空历史，连接和权限错误会向上传递；Oracle 跨 schema
的 ORA-00942 无法区分缺表与无权限，因此保留错误。

新迁移 ID 使用毫秒时间戳，并在本地锁内保证晚于已有生成时间戳；文件使用独占创建，
遇到已有同名文件会报错，不覆盖历史 SQL。PostgreSQL 数据库锁按数据库和当前 schema
限定固定资源名，不依赖 checkout 的本地路径。

当前边界：

- SQL Server / Oracle 支持普通表、列、主键、唯一约束、外键、CHECK 和普通索引；
  修改 identity 策略、自动重命名及复杂表重建不支持。
- SQL Server 的计算/隐藏/稀疏列、temporal/memory-optimized 表、自定义聚集约束布局、
  降序/INCLUDE/特殊索引会明确拒绝。
- Oracle 的虚拟/隐藏列、IOT/嵌套/临时表、特殊/表达式/降序索引、延迟约束会明确拒绝。
- 两者目前不支持跨 schema 外键及未启用/未验证的约束。CHECK 只做保守的格式归一化，
  不承诺任意两种等价表达式都能匹配。
- Oracle 迁移文件支持以分号分隔的 SQL，正确保留字符串、标识符、注释中的分号；
  PL/SQL、SQL*Plus 指令暂不支持，会在执行文件前拒绝。SQL Server 文件使用 SQL 批次，
  不支持客户端的 `GO` 分隔符。
- 未发布的 MySQL 引擎支持存储生成列和单表达式非唯一索引。暂不支持 MariaDB、虚拟生成列、隐藏列及复杂索引。

### 容器集成测试

```sh
corepack yarn install
corepack yarn test:servers
```

脚本默认用 Podman 启动 SQL Server Developer 与 Oracle Free（`CONTAINER_RUNTIME=docker` 可切换 Docker），随机分配仅监听 `127.0.0.1` 的端口，
在独立 schema/用户中验证迁移、数据保留、锁、失败恢复与 CLI，完成后清理本次容器和数据卷。
MySQL 集成测试始终创建随机专属数据库并清理，不使用 `MYSQL_DATABASE`；测试账号需要建库权限。
可通过 `MSSQL_TEST_IMAGE` / `ORACLE_TEST_IMAGE` 指定镜像。首次拉取镜像需要网络及足够磁盘空间。
SQL Server Developer 的测试用途受其许可条款约束，脚本用 `ACCEPT_EULA=Y` 启动。

也可对专用测试实例设置 `MSSQL_HOST/PORT/USER/PASSWORD/DATABASE` 或
`ORACLE_HOST/PORT/PASSWORD/DATABASE`，运行 `tests/server-integration.test.ts`。
Oracle 测试使用 SYSTEM 创建临时用户，需要该账户拥有 `DBMS_LOCK` 的转授权权限；
这些权限仅供测试环境使用。未设置对应 `*_HOST` 时，集成测试会跳过。

## 开发版 CI 命令

以下功能需要本仓库的未发布构建。已发布的 `0.1.0-alpha.11` 仍使用上面的安装组合。开发版另支持同版的 `@ts-grm/core@0.0.14`、`@ts-grm/sql@0.0.14` 和可选的 `ts-grm-patches@0.4.3`。

| 命令 | 失败条件 |
| --- | --- |
| `tgm validate` | 已应用文件缺失、checksum 不匹配、历史断档或失败记录。允许正常待应用文件 |
| `tgm status --strict` | 上述任一情况，或仍有待应用文件 |
| `tgm deploy --strict` | 部署失败或对账仍有差异，即使没有待执行的文件也检查 |

这三个命令和 `check` 均支持 `--json`。参见[非交互部署示例](migrations.md#github-actions)。

## 命令

| 命令 | 用途 |
| --- | --- |
| `tgm dev [-n <名字>]` | 对比模型与数据库，生成并应用一个迁移（开发用；名字可省略，省略时只用时间戳命名） |
| `tgm dev --create-only [-n <名字>]` | 仅生成待应用 SQL 文件，供审核和编辑 |
| `tgm baseline [-n <name>]` | 校验受管理存量表，生成初始 SQL 并记录为已应用，不执行业务 DDL |
| `tgm check` | 只读比较模型与数据库，有差异或错误时退出码为 1 |
| `tgm deploy` | 应用所有未应用的迁移（部署 / CI 用，无交互） |
| `tgm push [--force]` | 直接同步成模型的样子，不写文件、不记历史 |
| `tgm status` | 查看已应用 / 待应用的迁移 |
| `tgm resolve --applied <id>` | 把迁移标记为已应用（SQL 已手工执行过） |
| `tgm resolve --rolled-back <id>` | 清除失败记录，让它重新待应用 |

选项：`--dry-run` 只预览 SQL（只用于 `push`）、`--create-only` 仅生成不应用（只用于 `dev`）、`--config <path>` 指定配置文件、`-n` / `--name <名字>` 给迁移命名（`dev` / `baseline`）、`--force` 破坏性变更不询问、`--detail` 显示执行步骤、SQL 和锁信息、`--lang <en|zh-CN>` 临时指定 CLI 语言、`-h` 显示帮助。

普通执行只输出目标库、迁移数量或 ID 和最终结果；`status` 是主动查询，仍会列出迁移。
例如 `tgm deploy` 完成时会显示 `Applied 2 migrations to postgres/app/public.`。
详细模式中的 SQL 可能包含业务数据值，请谨慎保存或分享终端日志；密码等连接凭据不会由诊断事件输出。

### 输出语言

CLI 默认使用英语；不会根据系统的 `LANG` 自动切换。希望项目中的命令默认显示中文，可在 `defineConfig({...})` 中加入 `language: "zh-CN"`。
只想让本次命令使用中文，则指定 `--lang zh-CN`：

```sh
npx tgm --help --lang zh-CN
npx tgm deploy --lang zh-CN
npx tgm status --lang zh-CN --detail
```

优先级为 **`--lang` > 配置文件的 `language` > `en`**；例如项目配置中文时，`tgm deploy --lang en` 只让这次部署使用英语。
`--help` 和无效命令不会加载项目配置，以便配置文件出错时仍可查看帮助；这两种情况若需中文，请显式添加 `--lang zh-CN`。
`--detail` 与语言选项可以一起使用。选择中文后，工具自身的全部描述性输出使用中文，包括配置校验、迁移历史检查、DDL 限制、锁、事务失败及差异描述。SQL、标识符、路径、命令和错误码保留原样。已知的上游模型错误和常见驱动错误码会提供中文解释；无法识别的外部错误提供中文摘要，使用 `--detail` 可查看保留原文的诊断详情。

模型名称使用 PascalCase，例如 `model("SysUser", ...)`；`sys_user` 是表名风格，不能直接用作模型名称。上游 0.0.13 的命名报错误打印了小写开头的属性名正则，模型实际要求大写字母开头。模型校验错误不会附带 ESM 提示；仅模块格式错误才会提示检查 ESM 设置，文件或依赖缺失则提示检查路径和安装情况。

要保留数据库表名 `sys_user`，在模型的第四个参数中配置表名：

```ts
export const SYS_USER = model("SysUser", "id", class {
  id = prop.i64();
}, (ctx) => ctx.table("sys_user"));
```

### Windows 模型加载

从 `0.1.0-alpha.10` 起，tgm 修复了 Windows 盘符模型路径引发的 `ERR_UNSUPPORTED_ESM_URL_SCHEME` / `Received protocol 'f:'`。`0.1.0-alpha.9` 及更早版本不包含该修复。配置仍使用相对于 CLI 工作目录的文件路径：

```ts
models: ["./src/models"]
```

不要将这些配置项改成 `file://` URL。tgm 递归导入 `.ts`、`.mts`、`.js`、`.mjs`，跳过 `.d.ts`/`.d.mts`，对重复路径去重，并在内部将绝对路径转换为正确转义的 file URL。项目路径中的空格、中文、`#` 和 `%` 仍作为文件名的一部分。模型文件延迟到推导结构时才导入；`status`、`resolve` 不执行模型文件。

若仍出现该错误，运行 `tgm dev --detail` 确认错误来自哪一处导入。应用代码自行执行的导入同样需要遵守 Node ESM 规则，tgm 只控制自身的模型文件加载。当前已在 Linux 上验证盘符/UNC 转换及特殊字符路径下的原生 Node 导入，Windows 主机端到端验证仍需单独进行。参见[模型加载兼容性](compatibility.md#模型加载兼容性)。

<!-- @see https://nodejs.org/api/url.html#urlpathtofileurlpath-options -->

## 行为约定

- `dev` 和 `deploy` 都验证已应用文件的 checksum 及文件缺失；有待应用文件时 `dev` 会拒绝继续生成，需先执行 `deploy`。
- 模型不管理独立索引和注释；自定义迁移的独立索引在列仍存在时保留。程序化 Schema 可显式管理索引，删除 unique index 会被标为破坏性变更。
- `dev`、`deploy` 对账差异只给警告；`push` 同步后仍有差异时返回 1，取消操作也返回 1；`check` 对差异返回 1，也包含无法证明等价的 CHECK 差异。

- **迁移文件是人可读的 SQL**：`<migrationsDir>/<时间戳>_<名字>.sql`，可以手工编辑。
  但**已应用的迁移不能再改** —— 内容一旦变动，后续 `deploy` 会因 checksum 不匹配而拒绝继续
- **破坏性变更会先问**：模型同步时删列 / 改列类型及显式删除 unique index 会要求确认，非交互同步需加 `--force`。`deploy` 直接应用已审核文件，不进行交互确认。程序化调用 `Migrator` 时只有传入 `confirm` 钩子才会询问；不传时 `dev()` 和 `push()` 会直接执行允许生成的破坏性变更，自动删表还需显式设置 `allowDropTables: true`。请传入 `confirm`，或先用 `push({ dryRun: true })`、`dev({ createOnly: true })` 审核 SQL。
- **迁移后自动对账**：`dev` / `deploy` / `push` 完成后会再读一次数据库与模型比对，
  仍有差异就报出具体位置，例如：

  ```
  Warning: postgres/app/public differs from the model:
    - Table AUTHOR: Extra column LEGACY
  Check for a partial migration or manual database changes.
  ```

- **并发防护**：同一项目上的多个 migrate 实例由进程锁文件挡住；多机部署时再由数据库的
  advisory lock 兜底
- **`schema` 是全局生效的**：同时作用于结构读取与 DDL 执行（PostgreSQL `search_path`，SQL Server / Oracle 限定表名），
  避免出现schema读取和写入不一致的情况


## 许可证

原创代码采用 [MIT](../../LICENSE)。ts-grm 使用 Apache-2.0；本项目改写的上游结构类型保留其许可与署名，
见[第三方声明](THIRD_PARTY_NOTICES.md)。

## 更多文档

- [审核 SQL、自定义迁移、事务回滚与失败恢复](migrations.md)
- [兼容性与 ts-grm 版本范围](compatibility.md)
- [设计与迁移内部机制](design.md)
- [参与开发](CONTRIBUTING.md)
- [安全与支持](SECURITY.md)
- [发布流程](releasing.md)
- [变更记录](CHANGELOG.md)
- [第三方声明](THIRD_PARTY_NOTICES.md)
