/**
 * 迁移引擎的「统一比较形状」——现状（introspection）与目标态（模型）都填充此形状。
 *
 * 设计原则：不重复设计表和字段结构，且**不依赖 ts-grm 的运行时或类型**：
 * 这里的表/列/约束字段是从上游 `TableDef` / `ColumnDef` / `ConstraintDef`
 * 镜像出来的自包含结构类型（只保留 migrate 需要的部分）。这样 DDL 子路径
 * (`ts-grm-migrate/ddl`) 的使用者即使不安装 `@ts-grm/*` 也能通过类型检查。
 *
 * - 省略模型语义字段（entity / prop / declaringTable / when）与建表方法——
 *   introspection 读出的现状表没有这些，快照也无法序列化它们；
 * - 保留结构字段（name / nullable / length / kind / cascade / implicit / values 等）；
 * - 补充 migrate 特有信息：方言类型字符串、默认值、自增、列序号、注释、索引
 *   （ts-grm 模型表达不了，来源：migrate 侧补充声明 / introspection）。
 *
 * 列类型 `type` 用「方言原生类型字符串」（如 "bigint" / "text" / "varchar(50)"）：
 * - introspector 从数据库读到什么存什么（无损，保留 numeric(10,2) 等带参类型）；
 * - 目标态由 ColumnDef 的 ScalarType 经方言映射得到（见 src/schema/adapter.ts），
 *   映射与 ts-grm 实际建表行为保持一致，保证「模型建的表 == 目标态 == 现状」自洽。
 *
 * 序列化：本形状是纯数据（无方法、无循环引用），快照直接 JSON（见 src/snapshot.ts）。
 *
 * 结构镜像来源：上游 ts-grm 的 `schema_def.ts`（Apache-2.0，原作者陈涛 / Chen Tao）。
 * @see ../../THIRD_PARTY_NOTICES.md
 * @see https://github.com/babyfish-ct/ts-grm/blob/fe78eb6c323bf335ff23650a414856eb36bfbce7/packages/sql/src/impl/schema_def.ts
 */

/** 数据库 schema（一个数据库连接的完整结构） */
export interface Schema {
  /** 表集合；表名使用数据库实际存储的名字（不折叠大小写） */
  readonly tables: ReadonlyArray<Table>;
}

/** 表：只保留 migrate 需要的结构字段（上游 TableDef 的结构镜像） */
export interface Table {
  readonly tableRename?: { migration: string; from: string };
  readonly name: string;
  readonly columns: ReadonlyArray<Column>;
  readonly constraints: ReadonlyArray<Constraint>;
  /** migrate 扩展：索引。ts-grm 模型无此概念，来源：补充声明 / introspection */
  readonly indexes: ReadonlyArray<Index>;
  /** false 表示独立索引不在该目标的管理范围内。 */
  readonly indexesManaged?: boolean;
  readonly managedIndexNames?: readonly string[];
}

/**
 * 列：上游 ColumnDef 的结构镜像，去掉模型引用与 ScalarType 类型，type 用方言原生字符串。
 * precision / scale 一并去掉：该信息已编码进方言类型字符串（如 "numeric(10,2)"）。
 */
export interface Column {
  readonly property?: string;
  readonly renameFrom?: string | { readonly column: string };
  readonly fieldId?: string;
  readonly renames?: readonly {
    migration: string;
    from: string | null;
    to: string;
    source: string;
  }[];

  readonly generated?: string;
  readonly using?: string;
  readonly name: string;
  /** 方言原生类型，如 "bigint" / "text" / "varchar(50)" / "numeric(10,2)" */
  readonly type: string;
  readonly nullable: boolean;
  readonly length: number | undefined;
  /** 默认值表达式原文（introspection 读到什么存什么，如 "nextval('t_id_seq'::regclass)"） */
  readonly default: string | undefined;
  /** 是否自增（identity / serial）——方言差异：PG 靠 default 或 attidentity，MySQL 靠 extra */
  readonly autoIncrement: boolean;
  /**
   * 模型侧声明了自增（`ts-grm-patches` 已安装，见 src/schema/patches.ts）→
   * 该字段参与 diff。未安装补丁时为 undefined：autoIncrement 恒 false 只表示
   * 「模型不管理自增」，不能当成「目标态非自增」去生成 drop identity。
   */
  readonly autoIncrementManaged?: boolean;
  /** 列在表中的序号（从 1 开始），方言重建表时需要，diff 时忽略 */
  readonly ordinal: number;
  readonly comment: string | undefined;
  /** SQL Server 的具名 DEFAULT 约束，ALTER/DROP COLUMN 时需要用到。 */
  readonly defaultConstraint?: string;
  readonly collation?: string;
  /** MODIFY 重写整列定义时需要保留的 MySQL 列属性。 */
  readonly mysql?: {
    readonly charset?: string;
    readonly collation?: string;
    readonly onUpdate?: string;
  };
}

export type Constraint =
  | PrimaryKeyConstraint
  | UniqueConstraint
  | ForeignKeyConstraint
  | CheckConstraint;

/** 主键：列改为名字集合 */
export interface PrimaryKeyConstraint {
  readonly kind: 'PRIMARY_KEY';
  readonly name: string | undefined;
  readonly columns: ReadonlyArray<string>;
  readonly implicit: 'MIDDLE_TABLE' | undefined;
}

/** 唯一约束：列改为名字集合 */
export interface UniqueConstraint {
  readonly kind: 'UNIQUE';
  readonly name: string | undefined;
  readonly columns: ReadonlyArray<string>;
  readonly implicit: 'ASSOCIATION' | 'MIDDLE_ENTITY' | undefined;
}

export type OnDelete = 'NO_ACTION' | 'RESTRICT' | 'CASCADE' | 'SET_NULL' | 'SET_DEFAULT';

/** ts-grm 的 ORM 级联语义（上游 CascadeType 的结构镜像） */
export type CascadeType = 'NONE' | 'SET_NULL' | 'DELETE' | 'GRM_DELETE' | 'GRM_SET_NULL';

/** 外键：引用目标改为表名 + 列名 */
export interface ForeignKeyConstraint {
  readonly kind: 'FOREIGN_KEY';
  readonly name: string | undefined;
  /** 本表列 */
  readonly columns: ReadonlyArray<string>;
  /** 被引用表名 */
  readonly referencedTable: string;
  /** 被引用列 */
  readonly referencedColumns: ReadonlyArray<string>;
  /** 由原生 cascade 归一化的删除动作（适配器填充） */
  readonly onDelete: OnDelete;
  /** PG 特有：延迟约束（模型侧无来源，introspection 读 condeferrable） */
  readonly deferrable: boolean;
  /** 上游的 ORM 级联语义（introspection 由 ON DELETE 反推） */
  readonly cascade: CascadeType;
  readonly implicit: 'INHERITANCE' | undefined;
}

/** 检查约束：expression 供 DDL 直接使用 */
export interface CheckConstraint {
  readonly kind: 'CHECK';
  readonly name: string | undefined;
  readonly values: ReadonlyArray<string | number>;
  /** 条件表达式原文（如 `"TYPE" in ('Book', 'PaperBook')`） */
  readonly expression: string;
  /** 按方言规范化后的比较形式；expression 仍是可执行的 SQL。 */
  readonly comparisonExpression?: string;
  readonly implicit: 'POLYMORPHISM' | undefined;
}

export interface Index {
  /** Positional ordering of ordinary keys. An omitted order is ascending. */
  readonly orders?: readonly ('asc' | 'desc')[];
  readonly expression?: string;
  /** 无法安全表示或重新生成的 catalog 特性。 */
  readonly unsupported?: string;
  /** 数据库必需的支撑索引，不是独立管理的模型索引。 */
  readonly implicit?: boolean;
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  readonly unique: boolean;
  /** 部分索引（PG）的谓词表达式 */
  readonly predicate: string | undefined;
}

/** 便捷构造：空 schema */
export function emptySchema(): Schema {
  return { tables: [] };
}
