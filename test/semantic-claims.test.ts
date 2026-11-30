// test/semantic-claims.test.ts —— 口径点名 namedClaimTypes()（#1475，ADR-0046）：纯函数，不起库。
// 成员原话里点了名的口径类型：关键词按最长匹配，长词覆盖它包含的短词——「退款时间」归 time_meaning，
// 不再算成点「退款」（refund_deducted）；词表不用「分」「元」这类单字，「分别」「积分」不会误当成点了单位
import { describe, expect, it } from 'vitest';
import { namedClaimTypes } from '../app/lib/semantic-claims';

describe('口径点名 namedClaimTypes()', () => {
  it('「不含税」只命中 tax_included；被长词覆盖的「含税」不再单独算', () => {
    expect([...namedClaimTypes('要看不含税的营收')]).toEqual(['tax_included']);
    expect([...namedClaimTypes('不含税和含税各算一版')]).toEqual(['tax_included']);
  });

  it('「退款时间」按最长匹配只命中 time_meaning，不算点「扣退款」（refund_deducted）', () => {
    expect([...namedClaimTypes('按退款时间算')]).toEqual(['time_meaning']);
    // 单说「退款」仍是点扣退款
    expect([...namedClaimTypes('退款要不要扣')]).toEqual(['refund_deducted']);
  });

  it('「分别」「积分」不命中 unit：词表没有「分」「元」这类单字', () => {
    expect(namedClaimTypes('分别按积分统计')).toEqual(new Set());
  });

  it('原话点了几类就命中几类；空串得空集', () => {
    expect(namedClaimTypes('不含税的人民币金额，单位要万元')).toEqual(new Set(['tax_included', 'currency', 'unit']));
    expect(namedClaimTypes('')).toEqual(new Set());
  });
});
