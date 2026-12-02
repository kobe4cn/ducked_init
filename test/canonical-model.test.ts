// test/canonical-model.test.ts —— 标准模型（app/lib/canonical-model.ts）的枚举取值中文名（#1547）：
// 带 enum 的字段每个取值都必须配一个非空中文名（enumLabels），以后加取值漏配时这里失败；enumLabels 也不允许有 enum 之外的键。
// event_type 是开放取值、不加 enum，但说明里要写出种子数据实际出现的取值的中文说法（「加购物车」），让中文问法对得上。纯函数
import { describe, expect, it } from 'vitest';
import { CANONICAL_ENTITIES } from '../app/lib/canonical-model';

describe('标准模型的枚举取值中文名', () => {
  const withEnum = CANONICAL_ENTITIES.flatMap(e => e.fields.filter(f => f.enum).map(f => ({ entity: e.name, field: f })));

  it('所有带 enum 的字段都有对应的枚举取值中文名', () => {
    expect(withEnum.map(x => `${x.entity}.${x.field.name}`)).toEqual([
      'customer.gender', 'order.status', 'touch.channel', 'touch.status', 'membership.status',
      'points_transaction.change_type', 'consent.channel', 'consent.status', 'coupon.status', 'coupon_template.coupon_type',
    ]);
    expect(withEnum).not.toHaveLength(0);
  });

  it('每个 enum 取值在 enumLabels 里都有非空中文名，enumLabels 没有 enum 之外的键', () => {
    for (const { entity, field } of withEnum) {
      expect(field.enumLabels, `${entity}.${field.name} 缺 enumLabels`).toBeTruthy();
      for (const v of field.enum!) expect(field.enumLabels![v], `${entity}.${field.name} 的取值 ${v} 缺中文名`).toMatch(/\S/);
      expect(Object.keys(field.enumLabels!), `${entity}.${field.name} 的 enumLabels 有多余的键`).toEqual([...field.enum!]);
    }
  });

  it('event_type 不加 enum（开放取值），说明里写出种子数据实际出现的取值的中文说法', () => {
    const f = CANONICAL_ENTITIES.find(e => e.name === 'event')!.fields.find(x => x.name === 'event_type')!;
    expect(f.enum).toBeUndefined();
    expect(f.description).toContain('加购物车');
  });

  it('gender 的说明含「男女」：二元组分词下查询里的「男女」要整词出现在检索文本里才命中（#1547）', () => {
    const f = CANONICAL_ENTITIES.find(e => e.name === 'customer')!.fields.find(x => x.name === 'gender')!;
    expect(f.description).toContain('男女');
  });
});
