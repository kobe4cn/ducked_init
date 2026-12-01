// scripts/fmcg-seed/compare-verdict.ts 的判定（#1457）：verify.ts 核对指标 / 标签快照的期望与实际逐行比完后的三种结果。
// 期望与实际都是 0 行是空跑——窗口内没有数据，什么都没比到，不再算通过。纯函数，不连库、不需要 fixture
import { describe, expect, it } from 'vitest';
import { compareVerdict } from '../../scripts/fmcg-seed/compare-verdict';

/** compare 里 FULL JOIN 那条 SQL 算出来的一行核对结果（列名与 SQL 的别名一致） */
const row = (期望行数: number, 实际行数: number, 快照里缺: number, 快照里多: number, 取值不符: number) =>
  ({ 期望行数, 实际行数, 快照里缺, 快照里多, 取值不符 });

describe('compareVerdict', () => {
  it('期望与实际都是 0 行且无差异 → vacuous：窗口内没有数据，空跑不算通过', () => {
    expect(compareVerdict(row(0, 0, 0, 0, 0))).toBe('vacuous');
  });

  it('有行且无差异 → pass', () => {
    expect(compareVerdict(row(12, 12, 0, 0, 0))).toBe('pass');
  });

  it('有差异（缺 / 多 / 不符任一大于 0）→ mismatch，哪怕两边行数都是 0 也先判不符', () => {
    expect(compareVerdict(row(12, 11, 0, 0, 1))).toBe('mismatch');
    expect(compareVerdict(row(12, 12, 1, 0, 0))).toBe('mismatch');
    expect(compareVerdict(row(12, 12, 0, 2, 0))).toBe('mismatch');
    expect(compareVerdict(row(0, 0, 0, 3, 0))).toBe('mismatch');
  });

  it('DuckDB 的 getRowObjectsJson 给的是字符串数字也按数值判', () => {
    expect(compareVerdict({ 期望行数: '0', 实际行数: '0', 快照里缺: '0', 快照里多: '0', 取值不符: '0' })).toBe('vacuous');
    expect(compareVerdict({ 期望行数: '12', 实际行数: '12', 快照里缺: '0', 快照里多: '0', 取值不符: '0' })).toBe('pass');
    expect(compareVerdict({ 期望行数: '12', 实际行数: '12', 快照里缺: '0', 快照里多: '0', 取值不符: '3' })).toBe('mismatch');
  });
});
