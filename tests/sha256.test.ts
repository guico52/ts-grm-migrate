/**
 * 内嵌 SHA-256 必须与 `node:crypto` 输出逐字节一致，且标识符截断规则保持不变。
 *
 * 超长标识符截断（MySQL 64 / SQL Server 128）依赖这个哈希：算法或编码一旦变化，
 * 已上线数据库里的约束/索引名就会和生成结果对不上，历史迁移也会重新 diff 出来。
 * 因此这里同时锁定摘要函数与完整命名公式（前缀长度 + 分隔符 + 后缀）。
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { mysqlName } from '../src/mysql/sql';
import { ServerSql } from '../src/server/sql';
import { sha256Hex, utf8ByteLength } from '../src/support/sha256';

const CASES = [
  '',
  'abc',
  'a'.repeat(55),
  'a'.repeat(56),
  'a'.repeat(63),
  'a'.repeat(64),
  'a'.repeat(65),
  'a'.repeat(119),
  'a'.repeat(120),
  '租户_订单_序号_2026',
  '租'.repeat(40),
  'emoji😀🚀',
  'x'.repeat(10_000),
  // 孤立代理项：TextEncoder 与 Node 的 UTF-8 编码都必须替换为 U+FFFD
  '\uD800',
  '\uDC00',
  'a\uD800b',
  // NUL 与其他控制字符
  '\0',
  '\0a\0',
];

describe('纯 JS SHA-256', () => {
  it.each(CASES)('与 node:crypto 一致: %j', (value) => {
    expect(sha256Hex(value)).toBe(createHash('sha256').update(value).digest('hex'));
  });

  it('UTF-8 字节长度与 Buffer.byteLength 一致', () => {
    for (const value of CASES) {
      expect(utf8ByteLength(value)).toBe(Buffer.byteLength(value));
    }
  });

  it('长输入的块边界（64 字节倍数前后）保持一致', () => {
    for (const length of [63, 64, 65, 127, 128, 129, 1000]) {
      const value = 'b'.repeat(length);
      expect(sha256Hex(value)).toBe(createHash('sha256').update(value).digest('hex'));
    }
  });
});

describe('标识符截断命名（完整公式）', () => {
  it('MySQL：64 字符以内原样返回，超出时截断 47 字符 + 16 位哈希', () => {
    expect(mysqlName('a'.repeat(64))).toBe('a'.repeat(64));
    expect(mysqlName('a'.repeat(100))).toBe(
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_2816597888e4a0d3',
    );
    // 多字节字符按「字符」截断（上游 mysqlName 的既有语义）
    expect(mysqlName('租户'.repeat(40))).toBe(
      '租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租户租_d848f944daf98291',
    );
  });

  it('SQL Server / Oracle：128 字节以内原样返回，超出时截断 100 字节 + 16 位哈希', () => {
    const mssql = new ServerSql('mssql', 'dbo');
    const oracle = new ServerSql('oracle', 'APP');
    expect(mssql.name('a'.repeat(128))).toBe('a'.repeat(128));
    const expected = `${'a'.repeat(100)}_c2a908d98f5df987`;
    expect(mssql.name('a'.repeat(200))).toBe(expected);
    expect(oracle.name('a'.repeat(200))).toBe(expected);
    // 多字节前缀必须按 UTF-8 字节截断，不能把字符截半
    expect(mssql.name('订单'.repeat(60))).toBe(
      '订单订单订单订单订单订单订单订单订单订单订单订单订单订单订单订单订_80011d62be4dcf90',
    );
  });
});
