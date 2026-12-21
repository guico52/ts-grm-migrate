/**
 * CLI 配置 —— 在项目根放一个 `ts-grm-migrate.config.ts`（或 `.mts` / `.mjs` / `.js`）。
 *
 * ```ts
 * import { defineConfig } from "ts-grm-migrate";
 *
 * export default defineConfig({
 *   database: { host: "localhost", database: "app", user: "postgres" },
 *   models: ["./src/models"],   // 相对项目根，通过 file URL 导入
 * });
 * ```
 *
 * 模型文件可以是 `.ts`（Node 22.18+ / 23.6+ 原生类型剥离）或编译后的 `.js`。
 */
import { access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { asError, diagnostic } from './diagnostics/error.js';
import { dialectInfo } from './dialect.js';
import { createTableMatcher, type TablePattern } from './table-filter.js';

// 方言名统一由 src/dialect.ts 定义（那里同时维护 ts-grm 驱动型号与实现状态）
export type { DialectName } from './dialect.js';

/** CLI 输出语言；命令行的 --lang 参数可覆盖它。 */
export type OutputLanguage = 'en' | 'zh-CN';

/**
 * 数据库连接。
 *
 * - postgres：原样传给 pg 的 Pool（host / port / user / password / database / connectionString）；
 * - sqlite：用 `file` 指定库文件（相对项目根；`:memory:` 为内存库），其余字段忽略。
 */
export interface DatabaseConfig {
  /** SQL Server 的 TLS 选项。默认 encrypt=true、trustServerCertificate=false。 */
  readonly encrypt?: boolean;
  readonly trustServerCertificate?: boolean;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly connectionString?: string;
  /** sqlite 专用：库文件路径（相对项目根）或 ":memory:" */
  readonly file?: string;
}

/** 显式执行 `tgm seed` 时使用的可执行文件与参数；不做 shell 展开。 */
export interface SeedConfig {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
}

export function validateSeedConfig(value: unknown): asserts value is SeedConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw diagnostic('seed_config');
  }
  const seed = value as Partial<SeedConfig>;
  if (
    typeof seed.command !== 'string' ||
    seed.command.trim() === '' ||
    seed.command.includes('\0') ||
    (seed.args !== undefined &&
      (!Array.isArray(seed.args) ||
        seed.args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))))
  ) {
    throw diagnostic('seed_config');
  }
}

import type { WriteGuards } from './write-policy.js';
export interface MigrateConfig extends WriteGuards {
  readonly project?: import('./ownership.js').ProjectScope;
  readonly tenants?: Readonly<Record<string, { database: DatabaseConfig; schema?: string }>>;
  readonly deploymentPolicy?: (
    input: Readonly<{
      version: 1;
      dialect: import('./dialect.js').DialectName;
      id: string;
      checksum: string;
      statements: readonly string[];
    }>,
  ) => boolean | Promise<boolean>;
  readonly modelNames?: Readonly<Record<string, string>>;
  /** Additional declarations keyed by physical table and column names. */
  readonly metadata?: Readonly<Record<string, import('./schema/metadata.js').ModelMetadata>>;
  readonly renames?: readonly import('./rename.js').Rename[];
  /**
   * 方言，默认 "postgres"。
   *
   * postgres / sqlite / mysql / mssql / oracle 均有实现，版本和功能边界见 README。
   *
   * sqlite 时用 `database.file` 指定库文件（相对项目根，或 ":memory:"），
   * 且**不能**配 `schema`（SQLite 没有 schema 概念，配了会报错）。
   */
  readonly dialect?: import('./dialect.js').DialectName;
  /** 本项目的 CLI 输出语言，默认英文。 */
  readonly language?: OutputLanguage;
  /** 数据库连接 */
  readonly database: DatabaseConfig;
  /**
   * 模型文件或目录（相对项目根，必须以 `./` 或 `../` 开头）。
   * 只用于触发模型注册；实际拿到的是全局注册表里的**全部** model。
   */
  readonly models: ReadonlyArray<string>;
  /** 不受管理的物理表名：支持 glob 字符串与 RegExp；正则不允许 g/y flags。 */
  readonly excludeTables?: ReadonlyArray<TablePattern>;
  /** 自动 DDL 是否允许删表，默认 false；仅 true 开启，不影响删列或已有迁移 SQL。 */
  readonly allowDropTables?: boolean;
  /** 迁移文件目录（相对项目根），默认 `./src/ts-grm` */
  readonly migrationsDir?: string;
  /** 目标 schema：PG 默认 public，SQL Server 默认 dbo，Oracle 默认登录用户 schema。 */
  readonly schema?: string;
  /** 进程锁文件（相对项目根），默认 `./.ts-grm-migrate.lock` */
  readonly lockPath?: string;
  /** 仅由 `tgm seed` 运行的用户脚本；路径相对于 CLI 的工作目录。 */
  readonly seed?: SeedConfig;
}

/** 配置辅助函数：仅用于类型提示与自动补全 */
export function defineConfig(config: MigrateConfig): MigrateConfig {
  return config;
}

/** 配置文件名候选（按顺序尝试） */
export const CONFIG_FILENAMES: ReadonlyArray<string> = [
  'ts-grm-migrate.config.ts',
  'ts-grm-migrate.config.mts',
  'ts-grm-migrate.config.mjs',
  'ts-grm-migrate.config.js',
];

export interface LoadedConfig {
  readonly config: MigrateConfig;
  /** 实际加载的配置文件绝对路径 */
  readonly path: string;
}

/** 加载配置：显式路径优先，否则在 `cwd` 下按候选名查找 */
export async function loadConfig(
  cwd: string,
  explicitPath?: string,
  onLanguage?: (language: OutputLanguage) => void,
): Promise<LoadedConfig> {
  const file = explicitPath != null ? path.resolve(cwd, explicitPath) : await findConfig(cwd);
  if (file == null) {
    throw diagnostic('config_1', CONFIG_FILENAMES.join('\n  '));
  }
  const exported = await importConfigModule(file);
  if (exported != null && typeof exported === 'object' && 'language' in exported) {
    const language = exported.language;
    if (language === 'en' || language === 'zh-CN') onLanguage?.(language);
  }
  return { config: validateConfig(exported, file), path: file };
}

async function findConfig(cwd: string): Promise<string | null> {
  for (const name of CONFIG_FILENAMES) {
    const file = path.join(cwd, name);
    try {
      await access(file);
      return file;
    } catch {
      // 不存在就试下一个
    }
  }
  return null;
}

async function importConfigModule(file: string): Promise<unknown> {
  let mod: { default?: unknown };
  try {
    mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  } catch (e) {
    throw diagnostic('config_2', file, asError(e), configLoadHint(file, e));
  }
  return mod.default;
}

/** 针对常见失败给出可操作的提示，而不是把 Node 的原始报错直接丢给使用者 */
function configLoadHint(file: string, error: unknown): Error | string {
  const message = asError(error).message;
  if (message.includes('outside a module')) {
    return diagnostic('config_hint_module');
  }
  if (/Cannot find (?:module|package)/.test(message)) {
    return diagnostic('config_hint_missing', file);
  }
  return '';
}

function validateConfig(value: unknown, file: string): MigrateConfig {
  if (typeof value !== 'object' || value === null) {
    throw diagnostic('config_3', file);
  }
  const config = value as Partial<MigrateConfig>;
  if (typeof config.database !== 'object' || config.database === null) {
    throw diagnostic('config_4', file);
  }
  if (!Array.isArray(config.models) || config.models.length === 0) {
    throw diagnostic('config_5', file);
  }
  if (config.language != null && config.language !== 'en' && config.language !== 'zh-CN') {
    throw diagnostic('config_6', file, String(config.language));
  }
  for (const guard of [config.writePolicy, config.verifyTarget])
    if (guard !== undefined && typeof guard !== 'function') throw diagnostic('policy_denied');
  if (config.deploymentPolicy !== undefined && typeof config.deploymentPolicy !== 'function')
    throw diagnostic('policy_denied');
  validateExcludeTables(config.excludeTables);
  validateAllowDropTables(config.allowDropTables);
  if (config.seed !== undefined) validateSeedConfig(config.seed);
  // 方言先过一遍注册表：未知方言在这里就报错，"已知但未实现"留给 runtime
  // （那里的提示能带上 ts-grm 驱动名与实现进度）
  if (config.dialect != null) {
    dialectInfo(config.dialect);
  }
  return config as MigrateConfig;
}

/** 同时供配置文件和程序化入口校验。 */
export function validateExcludeTables(value: unknown): void {
  createTableMatcher(value);
}

/** 配置文件、runtime 和直接构造 Migrator 使用相同的布尔校验。 */
export function validateAllowDropTables(value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean')
    throw diagnostic('allow_drop_tables_config');
}
