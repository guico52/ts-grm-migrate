# 从迁移生成到部署验证

[English](../workflows.md) · 本文适用于未发布的工作区版本。安装与依赖见[兼容性说明](compatibility.md)。

## 首次使用与升级

新项目从空历史执行以下流程。SQLite 使用 `memory`，服务端数据库改用本机 `podman` 或 `docker`。后者需要容器权限、可用镜像和本机回环端口。使用 SQL Server 镜像前需接受其许可条款。

```sh
tgm generate -n init --preview
tgm generate -n init
tgm history --markdown
tgm verify --target memory
tgm deploy --strict --json
tgm status --strict --json
tgm diff
```

- 部署到已有数据库前，先运行 `tgm validate --json` 检查历史。该命令只读，首次部署到尚不存在的 SQLite 文件时跳过这一步。

- 从 alpha.11 升级时，备份数据库与迁移目录，先运行 `validate`。保留原 SQL、ID、checksum 和 `_migrations`。用与历史末尾一致的模型运行 `tgm verify --target memory --init-snapshot`，核对成功才写入 `<id>.snapshot.json`。之后再修改模型并生成迁移。无需对已有历史重新执行 baseline。
- 已有数据但没有历史时，先用 `tgm pull --tables PERSON,TEAM --out ./models.ts` 查看差异，确认后加 `--write`。支持配置 `modelNames: { PERSON: 'Person' }`、`excludeTables` 和方言支持的 `--schema`。检查 REVIEW 提示、跨范围外键、关联方向和两列中间表推断。生成文件的内容摘要保护手工修改。配置模型后先执行 `check`，再执行 `baseline` 和上面的快照初始化。仅执行过 push 的空历史无法重放建表过程。
- `generate` 离线比较最近快照与模型。一次目录重命名提交 `<id>.tgm/{migration.sql,snapshot.json}`。保留整个目录，禁止修改已共享文件。重复 ID、错误父节点、摘要错误都会阻断读取。合并分支时先用 `generate --from <共同祖先ID> --preview` 或 `--from root --preview` 核对。仅在确认分支尾部从未部署后，将自己的未发布文件移出目录，保留主线，再生成和重放。
- `verify` 新建空目标并重放，分别比较重放结果与末尾快照、快照与模型。它不接受应用库地址。配置、模型及 SQL 都是可信输入，隔离数据库不能隔离任意代码。`diff` 按已应用末尾 ID 查找快照，忽略正常待部署文件。缺失对应快照时停止。`check` 直接比较在线库与当前模型。

## 变更审查

```ts
// defineConfig 中使用物理名称
renames: [{ from: 'PERSON', to: 'MEMBER' }, { table: 'MEMBER', from: 'NAME', to: 'LABEL' }],
metadata: { MEMBER: {
  indexes: [{ name: 'member_label', columns: ['LABEL', 'ID'] }],
  comments: { LABEL: 'Display label' },
} },
```

MySQL 将唯一索引回读为 UNIQUE 约束，修改或移除声明前请核查约束差异。先改表名再改列名。也可使用 `generate --interactive` 明确选择。配置映射时使用 generate 与 deploy，完成后移除映射。注释限 PostgreSQL 和 MySQL。等价索引或约束只改名不会生成 DDL，移除声明也不会自动删除手工索引。需要时手写 SQL。

`plan --offline` 输出有序 SQL 与待检项。`plan` 在线检查 NULL、重复值、孤立引用和长度。blocked 或在线 unknown 返回 1。检查结果可能因并发写入失效，review 仍需人工评估。大表先评估锁、空间和运行时间。

新增必填列时先允许 NULL，让应用双写。按主键分批回填，用 `WHERE display_name IS NULL` 记录剩余工作，每批独立提交并报告剩余行数。重启时从第一条未填记录继续。见仓库中的 [SQLite 示例](../../scripts/example-backfill.ts)。确认无 NULL 后切换读取，停用旧写入，再收紧约束，最后移除旧列。

## 手写 SQL 和故障恢复

用 `tgm create -n online --rollback` 创建普通 SQL 和可选的 `rollback/<id>.sql`。部署前填入审核过的语句。手写文件后重新验证并初始化末尾快照。以下 PostgreSQL 文件将并发建索引放在事务外。

```sql
-- tgm:transaction off
-- tgm:lock-timeout 4s
-- tgm:statement-timeout 60s
-- tgm:before select 1 as ok
-- tgm:after select count(*)::int as ok from pg_indexes where schemaname=current_schema() and indexname='author_partial'
create index concurrently author_partial on author(name) where age is not null;
```

只有 PostgreSQL 接受前三项。断言须为单行 SELECT，无分号，返回一行且 ok 为 1、'1' 或 true。MySQL 和 Oracle 的 DDL 可能隐式提交。进程中断、锁超时或记账失败后，检查 status、数据库对象和已提交文件。确认实际成功才用 `resolve --applied <id>`。需重试时先人工回退并核对，再用 `resolve --rolled-back <id>` 修正历史。该命令不会执行回退脚本。严格部署若仅对账失败，已提交的文件仍然有效。

## 方言边界

| 实测环境 | 可读取 | 可生成并执行 | 手写或拒绝 |
| --- | --- | --- | --- |
| SQLite / better-sqlite3 | 主外键、CHECK、部分索引 | 常规表、受限重建、复制、恢复索引和外键检查 | 触发器、视图、AUTOINCREMENT 等会阻止重建，内存重放拒绝 ATTACH 和 VACUUM |
| PostgreSQL 17 | 枚举类型名、部分索引 | 普通约束、索引、注释 | 已有枚举支持显式 USING，枚举定义和并发索引手写 |
| MySQL 8.4 | 字符集、排序规则 | 常规 InnoDB 表、索引、注释 | 支持存储生成列，虚拟生成列拒绝，ALGORITHM=INPLACE 与 LOCK=NONE 需逐操作验证 |
| SQL Server 2022 | Identity、命名默认约束 | 单 Schema 常规表和约束 | 跨 Schema 外键拒绝，Identity 切换手工处理 |
| Oracle Free 23 | Identity、普通约束 | 常规表和索引 | Sequence 手写，PL/SQL 块由外部工具处理 |

结构引擎支持有序复合键，pull 只覆盖可表达的子集。选择表时，范围外的特殊结构会在解析前过滤。复杂引用与 CHECK 表达式应核对目录回读结果。未管理对象不参与完整性证明。不要压缩共享历史。先在空库和带数据的升级副本分别验证完整历史与基线方案的结构、行值及后续升级结果。Seed 显式调用，使用唯一键和幂等更新。部署钩子建议由 CI 单独编排和记录重试状态。

## 契约和 GitLab CI

`validate` 允许待部署文件，`status --strict` 要求全部应用。`check`、`deploy --strict` 在结构不符时失败。这四个命令支持 `--json`，成功 0，失败 1。读取 command、ok、exitCode、reason，兼容新增字段。reason 可为 null、invalid_options、history_error、pending、drift、execution_error。部署报告包含 durationMs、applied，执行中失败时可有 failedAt 和 recovery。不要解析本地化文本。

历史表继续使用 id、checksum、applied_at、rolled_back_at、failed、error、logs。快照外层 version 1 保存 dialect、id、parent、SQL 前缀摘要和正文摘要，内层 formatVersion 1 保存 Schema。摘要用于发现意外改动，不是签名。未知格式停止读取，升级应先备份并用支持该格式的版本验证。公共 TypeScript API 以包根和 `ts-grm-migrate/ddl` 导出为准。外部适配器将字段转换为 Schema，使用 toSnapshot / fromSnapshot、SchemaDiffer、planRisks 和对应方言生成器。见[独立消费端](../examples/adapter.ts)，浏览器和 Bun 无需 ORM 或驱动。

在已安装锁定依赖的可信 GitLab Runner 上使用本机 Docker。仅对审核过的代码开放容器权限。

```yaml
verify_migrations:
  script:
    - npx --no-install tgm history --markdown > migrations.md
    - npx --no-install tgm verify --target docker
  artifacts:
    paths: [migrations.md]
```

### 审查 SQL 文件

`plan` 对比结构。用 `plan --pending` 只读校验数据库历史，按序查看实际待执行 SQL，包括纯数据变更。注意保护输出中的敏感数据。用 `lint` 离线检查所有文件。两者均报告 ID、SHA-256 和按词法划分的语句序号。除了识别到的简单建表，索引、数据修改、破坏性操作和未知语法均要求复核，退出码为 1。检查会处理注释和引号，但过程体和方言扩展可能影响分句。此检查不能证明 SQL 安全。两者均不执行迁移 SQL。

### 按审查清单部署

```sh
tgm plan --pending --out review.json
tgm verify --target memory --plan review.json
tgm deploy --require-plan review.json.verified.json
```

规划需要可读数据库，首次部署也应先准备空库。旧历史缺少快照时先初始化。服务端数据库使用 docker 或 podman 重放。清单文件只新建，请保存到可信的 CI 存储中。摘要能检测变动，不能提供签名或授权。清单绑定方言、Schema 范围、模型、有序 SQL 与快照摘要、已应用前缀，可用于等价数据库，不含 SQL 正文或凭据。需要复核时仍写出清单并退出 1。人工审查 SQL 后才继续，在部署时传入 `--accept-risk <已审核摘要>`，切勿自动批准当前摘要。部署在两层锁内检查已验证清单和已应用快照，提交后强制检查漂移。提交后发现差异需要排查。历史变化或部分成功后应重新生成清单。

### 部署前编辑

运行 `tgm generate --draft -n init`，编辑 `<migrationsDir>/.drafts/<id>/migration.sql`。审查 SQL 后执行 `tgm finalize --id <id> --target memory`，服务端使用 docker 或 podman。部署不会读取草稿。定稿会在隔离库重放完整前缀和编辑后的 SQL，对比模型后原子写入新的迁移与快照。草稿保留供核对。父历史变化后需要重新生成草稿。不要改写已定稿或共享的迁移。部署前再用 `plan --pending` 核对最终 SQL。

### 机器可读输出

所有操作命令支持 `--json`。配置和模型导入时应保持静默。此模式不能与 `--detail`、`--interactive` 或 `--markdown` 同用。CLI 输出一份摘要，省略 SQL、生成源码和驱动原始错误。Seed 子进程关闭标准输入输出及错误流，保留退出码。破坏性操作不会交互确认。除通用字段外，lint 和待执行计划返回 `reviews`，模型计划返回 `risks`，历史返回 `history`，验证返回 `replayed`，差异返回 `differences`，新文件返回 `migrationId`，反向建模返回 `tables`。新增失败原因有 `review_required`、`risk` 和 `cancelled`。清单摘要只标识复核内容，不能代替人工批准。

## 团队工作流与生产恢复（未发布）

### 初始化与审查

在已安装依赖的项目中运行 `tgm init --dialect sqlite`。也可选择 postgres、mysql、mssql、oracle。工具会新建配置、模型和 `tgm-ci.sh`，遇到已有配置或同名文件时停止。服务端模板从 `TGM_DATABASE` 读取 JSON 连接信息。核对模板后执行 `tgm generate -n init`，运行 `sh tgm-ci.sh`。遇到 lint 风险要逐条复核。空库重放不能验证存量数据安全。

- `tgm graph --out history.html --other ../feature/migrations` 离线展示共同前缀和两个分支，省略 --other 时只展示本地顺序。图中的箭头表示迁移顺序。
- `tgm lint --sarif review.sarif` 可供编辑器导入。行号按词法语句起点计算，文件级诊断定位到首行。报告省略 SQL 正文，仍含迁移名和相对路径。
- `tgm conflicts --other ../feature/migrations` 检查同名对象、引用与未知 SQL。确认对方尾段从未部署或共享后，使用 `tgm rebase --other ../feature/migrations --unpublished --target memory`。工具在两个空库分别重放两种顺序，结构一致时只为传入分支生成草稿。保留原件，复核合并后的模型再定稿。包含数据操作、策略头或冲突时手工拆分。此检查无法识别任意 SQL 的运行时依赖。
- 第一次生成及后续更新都使用 `tgm pull --merge --out models.ts --write`。保留相邻的 `.tgm-bases/` 目录。工具通过 Git 三方文本合并保留独立修改，基准缺失或冲突时拒写。先去掉 --write 预览。合并后执行类型检查与结构对账。

### 受控回退

先备份，在副本上验证 `rollback/<id>.sql`。执行 `tgm rollback --steps 2 --preview`，核对逆序脚本后执行 `tgm rollback --steps 2 --digest <审核摘要>`。默认回退一步。可将两次命令的 --steps 换成 --to 加要保留的已应用 ID，root 表示全部。缺脚本、空脚本和摘要变化都会阻止执行。每个脚本独立提交。失败后用 status 和实际行值确认边界，已恢复至前一版本时用 resolve --rolled-back，原迁移仍完整生效时用 resolve --applied。部分生效时先人工修复。恢复后重新预览。回退的迁移会再次成为待执行项。

### 数据回填

运行 `tgm create -n progress --progress-table` 生成进度表迁移，审阅后部署，并将该表实际名称加入 excludeTables，或在模型中管理。Oracle 未加引号的表名为大写。使用事务型存储引擎。

```sql
CREATE TABLE tgm_progress (
  job_id varchar(80) PRIMARY KEY,
  digest varchar(64) NOT NULL,
  position_value decimal(18,0) NOT NULL,
  finished int NOT NULL
);
```

`tgm data --id names --script ./names.mts --lockfile yarn.lock --batches 10 --json` 每次最多执行十批，省略 --batches 时执行一批。重复运行到 done 为 true。脚本默认导出符合 DataBatch 的异步函数，参数为事务连接和从 0 开始的游标，返回递增安全整数或完成标记 null。仅用传入连接执行幂等 DML。每批和游标一起提交。中断后以原 ID 恢复，脚本或锁文件发生变化时停止。使用冻结安装并固定所有本地辅助模块，默认摘要只覆盖入口脚本和锁文件。用 `--inputs DIR` 将专用辅助目录的相对路径和文件内容一并纳入摘要，不跟随符号链接，目录外依赖仍需自行固定。用 `--preview` 离线读取摘要（不导入任务），执行时传 `--digest SHA256` 先校验再导入。禁止在模块加载时写入、执行 DDL、手动提交或依赖外部副作用。

### 部署包与历史压缩

`tgm bundle --plan review.json.verified.json --out deploy-dir --json` 从已验证计划生成 SQL、模型快照、运行时代码与 npm 锁文件。在可信存储中单独保留 bundleDigest。校验交付来源后在新目录执行 npm ci。通过安全环境变量传入 TGM_BUNDLE_SHA 和 TGM_DATABASE，需人工批准时额外传入 TGM_ACCEPT_RISK（计划摘要），再执行 node deploy.mjs。部署机需要兼容的 Node 与数据库驱动安装环境。摘要不能认证启动程序本身。

`tgm squash --through <id> --preview` 检查至少两个文件的前缀，改用 --out 加新目录生成副本。省略 --through 时处理全部。SQL 正文保留并合并为一个执行单元，事务边界会改变。不合并策略文件或已压缩前缀，不支持跨压缩点自动回退。保留老目录及回退脚本，分别验证空库和旧库副本后再切换 migrationsDir。完整匹配旧摘要的数据库跳过合并文件，部分应用的数据库必须先用原目录完成该前缀。切换后重新生成审查清单。

### 环境诊断

在可信项目中运行 `tgm doctor --json`，检查已加载的 Node 和 ORM 版本、驱动解析、模型、文件历史、快照、数据库目录读取及应用记录。待执行文件、缺失末尾快照以及服务端隔离重放所需容器不可用仅提示，检查失败返回 1。读取成功不能证明拥有 DDL 权限。诊断不会创建缺失的 SQLite 文件，配置与模型仍会执行应用代码。

### 提交前与 CI

日常开发用 `dev -n name` 生成并执行，需先审阅时用 `generate -n name` 离线生成。提交前运行 `tgm review --json` 检查全部 SQL、文件完整性及末尾快照与模型差异。纯 SQL 历史无末尾快照时 differences 为 null，须重放确认。风险或差异返回 1。运行 `tgm ci --json` 可在同一锁内审查并隔离重放，SQLite 默认 memory，服务端显式选择 --target docker 或 podman。审核可信历史后可向 ci 传 --accept-risk 和 review 的 digest，输入变化需重审。不要自动批准。该摘要针对从空库开始的完整历史，生产仍需 plan --pending、verify --plan 和 deploy --require-plan。

在 SQL 文件开头的注释区写入 `-- tgm:requires-data names <64位小写十六进制摘要>`，指定前置任务。进度表缺失、任务未完成或摘要不符时在该文件前停止，不写失败记录。此前文件已提交。完成任务后，重新生成过期计划并部署。空库隔离重放只验证结构，unverifiedDataJobs 列出未验证的数据任务，需另在升级副本验证行值。

同一任务 ID 在整个历史中只能绑定一个摘要。若历史中有该声明，只能在下一条待执行文件依赖此任务时执行回填。先部署扩展阶段，看到 data_required 后执行 data，完成后再部署收紧阶段。不可将指令放在 SQL 正文后。未声明依赖的独立任务仍可单独运行。

### 反向验证与分期变更

`reverse` 评估末尾快照，未知 SQL 和可能丢数据的操作需人工审核。对可精确重建的普通索引等操作，使用 `reverse --target memory --write` 在隔离库正向重放并执行逆向 SQL，双向对账成功才新建回退文件。服务端指定 docker 或 podman。仍需按 rollback 流程预览和审批。

`plan --online` 读取版本并提供在线 DDL 候选，不自动执行或承诺无锁。按同一标识依次使用 SQL 文件头 `-- tgm:phase names expand`、dual-write、backfill、validate、contract。每阶段必须提供 before 和 after 数据库断言，backfill 还须 requires-data。双写、旧应用下线等应用状态由团队通过可信数据库标记和断言确认。只能按顺序追加阶段。

使用 `squash --mode schema --target memory --through ID --out compact` 只压缩可由快照精确重建的连续 DDL 前缀。工具分别在空库重放旧链和直建 SQL，双向比较对象。把压缩点设在第一条手写 SQL 或 DML 之前，后续文件逐个保留。备份原目录。切换到 compact 后，部分已应用的旧库先执行 `transition --other ./old --preview`，复核后去掉 --preview 补齐旧链，再 deploy。该命令会执行旧 SQL，保留原始事务和文件 ID。完整旧库和新库直接 deploy。禁止跨压缩点回退。

### AST 与复合游标

`pull --merge --strategy ast --split --out ./entities --write` 按模型拆分 .mts，通过物理表名和生成属性匹配。更新字段初始化表达式，保留独立注释、业务方法和本地修改。重叠编辑、实体重命名和不支持的映射需手工合并。先去掉 --write 预览。写入前检查全部文件，逐文件替换，不能保证断电时跨文件原子性。移除表不会删除旧文件。

新项目用 `create -n progress --progress-table --keys`，旧进度表手动增加可空 position_key varchar(1000)。运行 data --keys --delay-ms 200。脚本接收 null 或上一批键数组，返回按 JS 字典顺序严格递增的字符串或安全整数元组（UUID 也放入数组），完成返回 null。进度与每批一起提交。使用与键序一致的数据库排序、稳定主键、双写和最终补漏检查。--batches 限制执行批数，再次运行相同任务继续。不要将敏感数据作为游标。

### 离线与签名交付

在与目标 OS、架构、libc 匹配的可信构建机上使用 `bundle --plan review.json.verified.json --out artifact --offline --sign-key /secure/private.pem`。构建需 npm 和网络，制品包含 Node、依赖、Dockerfile、简版 sbom.json 及 Ed25519 分离签名。Linux 可预载 node:24-bookworm-slim 后离线构建。使用外部可信安装的 `tgm attest --dir artifact --public-key /trusted/public.pem --json`，从独立可信渠道取得公钥。验签成功后将返回的 bundleDigest 设置为 TGM_BUNDLE_SHA，按原部署约定配置环境，在只读制品目录运行 ./node deploy.mjs。临时目录需可写。私钥不要放入制品，签名不替代人工风险审批。普通包在 npm ci 前验签。

仅 PostgreSQL 可用 `bundle --format sql --plan review.json.verified.json --accept-risk DIGEST --out migrate.sql`。完整审核全部历史后使用，限定单事务可执行的可信线性 SQL，不支持策略头、压缩历史及事务外索引。脚本锁定目标、拒绝历史缺口与摘要变化，不执行模型对账，另跑 diff。

### 分支依赖

线性 SQL 不变。计划分叉时，在每个新分支 SQL 第一行写 `-- tgm-parents-v1 ["001"]`，数组列出父迁移，空数组表示根。标记属于摘要，禁止改写已部署文件。用 heads 查看父图，join -n merge 生成引用所有顶点的汇合文件。先检查分支 SQL 能否共存。工具检查缺失父节点、重复、环与拓扑顺序，不能判断业务冲突。普通 deploy 只执行缺失节点。计划、制品、租户对账和 diff 按实际节点集合计算，rollback --to 只保留目标及祖先。分支快照齐全时 join 从共同基线合并独立改动，重叠冲突停止，缺少快照时无法严格对账。压缩和幂等 SQL 仍限线性历史。此流程针对预先声明依赖的 SQL 分支，不能改写已发布的线性快照链。汇合后重新验证快照。

### 租户与策略

在 tenants 中用别名映射到 {database, schema?}，共用方言和模型。运行 `fleet --tenants a,b --concurrency 2 --json` 只读比较版本、待执行数量及已应用快照漂移。按同一 Schema 和审核计划分组，加 --require-plan verified.json 和需要的 --accept-risk 摘要才会部署。默认先验证第一个租户，--canary N 指定首批数量，失败停止放量。复核后用 retry 返回的别名重新选择。各库独立提交。

可配置可信 deploymentPolicy 函数。每个待部署文件传入冻结的 {version:1,dialect,id,checksum,statements}，只有返回布尔 true 才继续内置检查。异常时拒绝，重放也适用。无法携带策略的 bundle 拒绝生成。该钩子只管部署，不为 dev、push、data 或手工恢复提供权限控制。

[Drizzle SQLite 适配示例](../examples/drizzle.mjs) 覆盖整数主键和 integer/text 列。运行 `corepack yarn test:ddl-package` 可在没有 ts-grm 的隔离项目中验证快照往返和 SQLite 目录。使用其他约束或默认值前需扩展映射。

### Schema 与编辑器审查

`graph --out review.html` 展示前后差异和外键。缺少父快照或遇到合并时只列当前对象，隐藏表达式与默认值。通过 `code --extensionDevelopmentPath=/绝对路径/extensions/vscode /项目` 加载仓库内扩展。在项目根目录运行 `lint --sarif review.sarif`，执行 **TGM: Load SARIF from Workspace** 定位诊断。打开目标 SQL，再用 **TGM: Preview SQL Replacement** 选择候选文件。**TGM: Apply Preview to Editor** 仅在确认且两个文档均未改变时替换缓冲区，不主动保存或执行 SQL。

### 执行指标与审计

deploy、data、rollback 和 fleet 部署的 `--json` 输出耗时、锁等待毫秒数、已提交批次、迁移数及失败计数。fleet 按租户输出。将 `TGM_AUDIT_FILE` 指向制品外受保护的可写 NDJSON 路径，可记录这些操作及部署包执行。日志仅保留随机运行编号、时间、指标以及可用的计划摘要、风险确认状态和制品摘要。verified 表示计划已匹配，最终结果需查看结束记录。

使用 `tgm audit --file /secure/runs.ndjson --json` 校验并脱敏导出。独立保存 head，再通过 `--digest SHA` 核对同一份日志。单靠 SHA-256 链无法发现尾部截断或整份替换。每次追加都会验证完整链，大日志请在执行间隙轮换。数据库提交和文件写入分开进行，只有开始记录或追加失败时，重试前应先核对数据库。

### 后端在监听前执行迁移

把迁移文件、快照、模型、配置、驱动及 ts-grm-migrate 一起放入后端运行镜像。应用入口在开始接收请求或启动消费者之前执行以下代码。

```ts
import { migrateOnStart } from 'ts-grm-migrate';

const result = await migrateOnStart();
console.log(result.applied, result.skipped);
await app.listen(3000);
```

默认从当前工作目录加载配置。可传入 {cwd, config, requirePlan, acceptRisk}，config 为配置对象或路径。函数在锁内校验历史并部署待执行 SQL，自动关闭迁移连接。没有待执行文件时仍检查历史和最终模型差异，已消费的计划无需重新使用。失败或结构差异时抛错，不能吞掉异常继续启动，已提交的文件不会自动回退。只读镜像应将 lockPath 指到可写目录。多副本需使用数据库锁并为抢锁失败设置受控启动重试。应用账号不应长期持有 DDL 权限时，使用相同镜像的独立启动命令和短期迁移凭证。长时间回填放在启动流程之外。

用只读凭证执行 `tgm preflight --json`，对比现库和目标模型，检查非空、重复键、外键孤行、长度和受支持的数值转换。需复核、未知和阻断项均返回非零。聚合查询可能全表扫描，不能证明任意手写 SQL 或后续并发写入安全。 同时验证历史，单独在 `reviews` 中列出待执行 SQL 分类与位置。即使模型没有变化，只要 `reviewRequired` 文件数非零，预检就不通过。

启动前须预建服务端 Schema。执行待处理 SQL 前在锁内对比受管表与已应用快照。存量表需显式接管，缺失快照需先补齐。生产部署建议传入可信的只读回调 `verifyTarget: async ({query}) => …`，从实际连接核对项目、环境与实例标识，和外部部署配置一致才返回 true。重启时也会检查。标识应独立于可克隆的业务数据，单靠结构无法区分同构环境。启用回调后 SQLite 文件必须预先存在。

查看 `StartupMigrationError.recovery` 或 `deploy --json` 执行异常时的 `failure`。其中 `committed` 只列出本次确认提交的节点。遇到 `WAITING_FOR_DATA` 时，在启动流程外完成指定任务。回填完成后或遇到 `WAITING_FOR_APPROVAL` 时，重新生成、验证并审批待执行计划。遇到 `FAILED`、`PARTIALLY_APPLIED` 或 `UNKNOWN`，先核对历史和实际数据库，再决定如何恢复。连接中断不代表已回滚。

### 带样本数据演练升级

`tgm rehearse --target memory --through 001 --fixture seed.sql --assert check.sql --json` 先重放 001 及其祖先，导入脱敏样本，再部署剩余文件。SQLite 用 memory，服务端数据库用 docker 或 podman。演练从历史重建，不复制线上库。迁移、样本及断言只可使用可信 SQL。样本须填充至少一张受管表。断言用单条 SELECT 返回一行，ok 为 1，例如 `SELECT COUNT(*) AS ok FROM users WHERE id = 1 AND active = 1`。原表行数变化、结构漂移、历史回填未验证或断言失败均返回非零。待执行迁移需要的回填必须已有完成记录，演练不会代跑任务。

SQL 审查的 `levels` 与 `statements` 逐项对应。SAFE 表示识别出的普通建表，LOW 包括简单插入，MEDIUM 包括普通索引，HIGH 包括带过滤的更新和唯一索引，CRITICAL 包括破坏性或无过滤变更，UNKNOWN 需要人工核查。词法分级不会豁免原有审核。仅 preflight 使用 PostgreSQL 和 MySQL 简单索引目标表的实时行数估算。达到百万行提升至 HIGH，PostgreSQL 12 及以上已知低于此规模的并发非唯一索引评为 LOW。升级分类器后须重新生成旧计划。

### 限制数据库写入

例如配置 `writePolicy: ({source, operation, tenant}) => source === 'startup' && operation === 'deploy'` 只放行启动部署。仅明确返回 true 才允许写入。其他来源有 cli、sdk、fleet、transition、bundle。操作包含 deploy、dev、push、data、rollback、baseline、resolve、seed。原有 deploymentPolicy 仍逐文件审查。配置中的 verifyTarget 在锁内初始化前核对身份。启用任一防护时须预建 Schema 和 SQLite 文件。外部 seed 无法复用受锁连接，启用 verifyTarget 时禁止执行。构建制品时拒绝丢弃回调，可信调用方可通过 deployBundle 第四个参数传入 writePolicy 与 verifyTarget。隔离重放不使用目标库防护。回调只管理迁移工具操作，原生连接和脚本权限仍需单独限制。

### 生产签名审批

部署配置同时设置 `signedApproval` 和可信的 `verifyTarget`，此模式只允许 deploy 写入。通过制品之外的可信配置提供 project、environment、target、actor、policyVersion 和审批人的 Ed25519 公钥 publicKey（PEM）。verifyTarget 须将 target 与实际实例身份核对。planFile 指向验证后的计划，approvalFile 指向单独的授权文件。相对路径从项目根目录解析，deployBundle 从制品根目录解析。

外部审批服务审核摘要后，使用 Node 的 `sign(null, bytes, privateKey)` 签署 `Buffer.from(approvalPayload(scope, digest, expiresAt))`，保存含 digest、expiresAt（Unix 毫秒）和 signature（base64）的 JSON。授权在过期前只适用于相同待执行状态。克隆库须另行核对外部实例身份。历史改变后需重新审批。后端无需私钥。

对受跟踪的 deploy、启动、fleet、制品、data、rollback，可通过 TGM_AUDIT_ACTOR 和 TGM_AUDIT_TARGET 提供不含敏感信息的执行标识。日志对标识、租户和签名审批人做摘要，仅供关联，不能证明操作者身份。可信链头须单独保管。audit 输出的 incomplete 包括仍在执行或已中断的记录。恢复前查看 outcome 和已提交计数。可提供异步 auditSink(event) 写入外部存储。初始事件投递失败会阻止执行，最终事件投递失败无法撤销已提交变更，重试前先对账。

`migrateOnStart({lockRetries: 4})` 对已确认的锁竞争每把锁最多重试四次，退避从 50 毫秒递增至 1 秒。默认零次，最多 20 次。每次获取数据库锁仍有独立超时，启动探针须留足时间。获得两把锁后才读历史。该选项不会重试 SQL、审批检查或解锁。

### 滚动发布

通过 `migrateOnStart({rolling:{expansions,retired}})` 传入经外部审核的迁移 ID 到 SQL 校验和映射。只有快照完整、摘要匹配的新增表或普通可空列可作为扩展。其他节点须由 `await retired(id)` 查询部署系统并确认旧实例已退场，直接改名也要求退场。`plan --json` 的 rolling 部分列出分阶段改名建议。

回退应用时，旧模型配合只读挂载的新版正式迁移目录，监听前调用 `checkRollingCompatibility(config, expectedDigest)`。从目录之外提供经批准的最新快照摘要。该只读检查要求历史完全匹配、实际结构与快照一致、变更属于兼容扩展。不会降级数据库。仍需单独验证应用读写，尤其是依赖列位置的插入。

### 声明标量字段改名

定义模型前执行 `import 'ts-grm-migrate/patches'`。例如 `displayName = prop.str(50).renameFrom('oldName')`，字符串表示上一份生成快照中的属性名。旧快照缺少属性信息时使用 `renameFrom({column: 'OLD_NAME'})`。通过 generate 和 verify 检查后再部署。快照保存字段身份和已消费声明，后续可复用旧名。来源缺失或冲突会阻止生成，连续改名须保留中间快照。含改名声明的模型请勿直接 dev 或 push。

使用 `generate --intents changes.json` 保存无法从最终模型推导的显式 SQL。例如 `{"version":1,"changes":[{"id":"fill","phase":"after","sql":"UPDATE items SET active=1 WHERE active IS NULL;","dependsOn":[]}]}`。每个 ID 只在生成历史中消费一次。before 在生成的 DDL 之前，after 在其后。依赖必须已消费或能按阶段顺序满足。循环、缺失依赖、重复 ID、篡改已消费项均会阻断。修正旧操作请使用新 ID。长任务独立回填。意图文件不能与草稿编辑或指定历史基线预览混用。

### 中心生成

在锁定依赖的一次性检出目录执行 `tgm central --source "$SOURCE_SHA" --baseline "$TRUSTED_HISTORY" --target memory --json`。使用完整源提交 ID 和先前可信的 `history --json` 基线，只有空历史可用 root。可选的 `--intents FILE` 各次保持一致。两个独立进程在临时目录生成，变更还须通过隔离重放。需审查时去掉 --json 查看 SQL，审核通过才用 --accept-risk 指定本次摘要。成功后新增一个含 source.json 的 .tgm 目录。新基线由外部可信系统保存，不能取自待审核变更。

构建前对批准的历史运行 `tgm central-check --baseline "$TRUSTED_HISTORY" --json`，模型未生成、快照缺失或历史被改写时失败。此命令检查一致性，授权由外部系统控制。运行模型的任务不得持有凭证或仓库写权限，发布任务单独运行。

正式迁移生成前，运行 `tgm sandbox --target memory --fixture seed.sql --assert check.sql` 按当前模型构建一次性 SQLite 库。服务端数据库使用 docker 或 podman。两个 SQL 文件均可选，仅使用可信输入。拉取后在开发库运行 `tgm reconcile --json`，分别处理本地变更和未发布模型差异。若只剩待执行的正式文件，审核后再部署。对账不会重置、修复历史或执行迁移。

在 push CI 的可信任务中从 `ts-grm-migrate/publisher` 导入 `runCentralQueue`。共享工作区指定 lockPath，独立托管任务还需在 CI 按分支串行。接入四个回调。

- head 读取实际远端 source SHA 和独立保存的可信 baseline。
- prepare 调度隔离生成任务，提供制品目录 directory 和独立批准的 digest。只有确认无变化时返回 null。生成任务自行报告的摘要不能作为授权。
- commit 只接收已核验的 ID 和文件内容。将 migration.sql、snapshot.json、source.json 写入此 ID 的 .tgm 目录，仅在预期源提交上追加。成功返回提交 SHA，基线过期返回 null。禁止强推。队列默认最多重新计算三次。
- build 对实际提交执行 central-check 后再构建。排除机器人自身的递归触发，即使机器人提交不产生新 push 事件也直接调度构建。

共享库中为每个项目设置独立 migrationsDir、schema（适用时）及 `project: {id:'orders', owned:['ORDERS'], references:['AUTHOR']}`。只管理 owned 中的物理表，references 只用于外键，其他表默认忽略。项目历史为 _migrations_orders。服务端锁按项目区分，SQLite 保持整库互斥。部署和回退会拒绝直接跨界 DDL，复杂手写 SQL 和回填脚本仍须由数据库最小权限约束。跨项目外键要求先部署被引用项目，独立空库验证也需预置依赖。

历史任务用 `await historicalSchema(dir, dialect, id)` 加载指定快照，declaration 可写入类型文件，connect(tx).select(table, columns, where) 仅接受历史字段，并绑定筛选参数。无需导入现有模型。

回填通过 migrator.data 的 control 传入 pause、resume 或 cancel，取消后同一 ID 不可恢复。signal 可在批次边界暂停。用 dataStatus(db, dialect, id, total) 查询进度，total 与游标必须使用同一单位。delay 根据批耗时返回 0 到 60000 毫秒，ordered 可通过数据库比较复合游标，verify 在完成事务内检查漏行。runShards 适合独立连接、独立锁和互不重叠的分区，必须检查返回的 verified 并在切换写入前再次核对并发写入。

团队接入、批次部署和故障处理见[运维手册](./operations.md)。
