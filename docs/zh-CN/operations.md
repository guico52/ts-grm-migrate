# 团队接入与恢复手册

建议先在隔离目录演练。仓库根目录执行 `corepack yarn build` 和 `bash scripts/test-team.sh`，脚本自动运行[存量库接管与恢复](../examples/adopt-recover.mjs)及[集中生成](../examples/team/README.md)。两组示例各自创建临时数据库。正式执行使用独立审批人和受保护的计划摘要。

## 接入

1. 用 `tgm guide --flow adopt` 预览步骤。先做备份并在临时库还原，核对业务关键行、权限和数据库身份。用 `tgm pull` 预览，人工确认模型、命名、受管范围和所有跨表引用。让 `tgm check` 通过后再运行 `tgm baseline -n initial`。已有迁移历史时先核对来源，不重复接管。运行 `tgm verify --target podman --init-snapshot` 为旧历史补快照，SQLite 可用 memory。
2. 一个模块一份配置、迁移目录、锁和凭证。用 `generateModules([{id:'accounts',cwd:'accounts'},{id:'orders',cwd:'orders',dependsOn:['accounts']}])` 生成，检查每项结果，failed 和 blocked 都应阻止相应模块上线。开发环境用 `developerConfig(config, developerId)` 为 SQLite 文件、MySQL 数据库或 PostgreSQL、SQL Server Schema 分配独立名称。先按需建库和授权。Oracle 使用专属用户。跨项目表权限见[工作流](./workflows.md)。
3. 用 `relationRenames({members:{from:'links',columns:{user_id:'person_id'}}})` 构建配置中的 renames，键为目标物理名称。先运行 `generate --preview`，复核 FK、索引和旧程序读写兼容性。跨版本在线改名采用扩展、双写、回填、验证、停止旧读写、收缩的顺序。
4. Git 负责源文件合并。模型导入可执行任意项目代码，CI 只在无生产凭证的隔离环境处理未受信任的提交。保护主分支和生成队列，使用 `central-history --json` 核对源提交、业务版本、制品摘要和基线。基线来自可信分支。提交变化时废弃旧审核结果，重新生成和复核。不要重写已部署文件。

## 部署和观察

- 用 `tgm guide --flow prepare` 查看命令，按顺序执行 preflight、plan --pending、verify。在目标环境之外检查 SQL、数据规模、锁等待、备份和回退时长。review_required 需要独立审批，其他失败先排障。用 `tgm deploy --require-plan review.json.verified.json` 绑定验证结果，风险变更另传获批的 --accept-risk 摘要。生产环境开启签名审批和目标探针。详见[单镜像演练](../examples/backend/README.md)。
- `onlineIndexes(diff,dialect,db)` 只为 PostgreSQL 17 和 MySQL 8.4 的普通索引生成候选文件，逐条审查并保留事务头。权限不足、锁等待、无效索引或表重写会阻止生成。超时后检查真实索引状态，若 PostgreSQL 留下无效索引，先人工确认、清理，再重新检查。不要自动循环重试。
- 原生对象由可信迁移显式提供完整依赖和 SQL。调用 objectPlan 先验证授权并预览逆序拆除、正序创建，审核摘要后用 applyObjects 执行并断言。它使用调用方的连接，调用方负责维护锁、事务和审计。隐式提交的 DDL 失败时逐项核对。
- `rollout(groups, options)` 每组固定业务版本、数据库方言、已验证计划和租户名单，再按 Schema 分批。不同 Schema 使用各自审批的计划。设置 batchSize、maxFailures、healthy、cwd 及受限目录下的 journal。健康检查应覆盖应用读写、复制延迟和错误率。失败时检查 retry 名单及实际历史，确认安全后在相同输入上显式传 retry。暂停期间禁止手改日志。
- `prometheusSink(send,onFailure)` 可接入 auditSink，只发送按操作分类的最近一次指标。为发送器设置网络超时，并监控失败回调。单独保存完整审计链。分片用独立范围、连接和锁域，最终补漏检查需覆盖并发写入。
- `migrationWorkflow` 复用 CLI 的 JSON 执行路径。AbortSignal 在开始前和迁移文件边界生效，已执行的 SQL 不会自动撤销。onProgress 可能含原始 SQL，禁止直接传给公共日志。

## 故障处置

1. 暂停自动重试和后续批次，保留日志与审批材料。用 `tgm guide --flow recover`、`status` 和 `validate` 查找失败节点、已提交前缀与待执行文件。失联时先核对数据库，不能根据超时推断事务已撤销。
2. 已完整落库且通过结构、数据验证才使用 `resolve --applied ID`。确定没有残留或人工恢复到执行前状态后才使用 `resolve --rolled-back ID`。两者只修改历史标记，不执行修复 SQL。状态不明时保留失败标记，交给数据库负责人。
3. 需要数据恢复时，为每个待回退节点准备 rollback/ID.sql 和同目录 ID.recovery.json。backup 是可信备份路径，sha256 是其字节摘要，forward 和 restore 是正向与恢复 SQL 的摘要，verify 是单行 SELECT，须只返回一行 ok=1。备份存放在制品外。脚本负责实际恢复，工具只校验备份和断言。先在副本演练，再用 `rollback --recovery --preview` 复核完整后缀和摘要，经审批执行 `rollback --recovery --digest HASH`。此模式限 SQLite、PostgreSQL 和 SQL Server 的事务内脚本。其他方言按数据库原生恢复流程操作。
4. 核对数据条数、关键业务查询、外键、历史和漂移。重新生成计划并审批，逐批恢复服务。记录源提交、制品、环境、故障时间、已提交节点、处置人及复验结果。应用回滚不会回退数据库结构。
