// test/catalog-projection.test.ts —— 目录检索投影（ADR-0047）的派生：纯函数，手工构造 CatalogInput。同一份目录派生两次相同；
// restricted 里没有数据源与源表行、字段文字不带映射说明与映射知识；只改统计时派生结果相同；可见性类别按角色算；指标与标签带中文口径
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildCatalog, type CatalogInput } from '../app/.server/catalog';
import { haystack, toMarkdown } from '../app/.server/catalog/index';
import { deriveProjection, visibilityClass } from '../app/.server/catalog/projection';
import type { MergeMappingParam } from '../app/.server/pipeline/merge-engine';
import { REAL_CATALOG, REAL_ROWS } from '../scripts/eval-retrieval/real-golden';

const SPACE = '00000000-0000-0000-0000-000000000000';

const plan: MergeMappingParam = {
  mapping: 'm-order', version: 3, sourceId: 's-shop', entity: 'order', table: 'sh_trade',
  columns: [
    { name: 'order_id', type: 'string', expr: 'string(order_id)' },
    { name: 'status', type: 'string', expr: 'state' },
  ],
  entityColumns: [], key: ['order_id'], latest: null,
};

/** 带映射说明与映射字段别名（只在 full 里出现）、实体字段别名与主题（两类都有）的输入 */
const input = (rows?: number): CatalogInput => ({
  sources: [{ id: 's-shop', name: '商城库', kind: 'postgres' }],
  tables: [{ sourceId: 's-shop', name: 'sh_trade', view: false, columns: [{ name: 'order_id', type: 'BIGINT' }, { name: 'state', type: 'VARCHAR' }] }],
  plans: [plan],
  templates: [{ template: 'rfm', version: 1, params: { lookbackDays: 365 }, spaceId: SPACE, snapshot: rows ? { table: 'gold.rfm__t1', rows, at: '2026-10-01T00:00:00.000Z' } : null }],
  notes: new Map([['order.status@m-order', '商城库的状态码']]),
  knowledge: { byTarget: new Map([
    ['field:order.status', { aliases: ['单据状态'], subjects: ['交易分析'] }],
    ['field:order.status\nm-order', { aliases: ['商城状态别名'] }],
  ]) },
  ...(rows && {
    tableStats: [{
      sourceId: 's-shop', name: 'sh_trade', rows, sampleRows: 100, profiledAt: '2024-07-01T08:00:00.000Z',
      columns: [{ name: 'state', type: 'VARCHAR', nullRate: 0, min: null, max: null, top: [{ value: '已支付', rows }] }],
    }],
    entityStats: [{ entity: 'order', rows, at: '2024-07-03T08:00:00.000Z' }],
  }),
});

describe('检索投影的派生', () => {
  it('同一份目录派生两次相同；每个条目一行、按 entryId 排序，textHash 是文字的 sha256，带别名、主题与所属空间', () => {
    const c = buildCatalog(input());
    const full = deriveProjection(c, 'full');
    expect(deriveProjection(buildCatalog(input()), 'full')).toEqual(full);
    expect(full.map(r => r.entryId)).toEqual(c.entries.map(e => e.id).sort());
    for (const r of full) expect(r.textHash).toBe(createHash('sha256').update(r.text).digest('hex'));
    expect(full.find(r => r.entryId === 'field:order.status')).toMatchObject({ aliases: ['单据状态'], subjects: ['交易分析'], spaceId: null });
    expect(full.find(r => r.entryId === 'template:rfm')).toMatchObject({ spaceId: SPACE, aliases: [], subjects: [] });
    expect(full.find(r => r.entryId === 'field:order.status')!.text).toContain('商城状态别名');
  });

  it('restricted 里没有 source: 与 table: 行，任何文字都不带数据源名、源表名、映射说明与映射知识', () => {
    const c = buildCatalog(input());
    const full = deriveProjection(c, 'full');
    const restricted = deriveProjection(c, 'restricted');
    expect(full.some(r => r.entryId.startsWith('source:'))).toBe(true);
    expect(full.some(r => r.entryId.startsWith('table:'))).toBe(true);
    expect(restricted.map(r => r.entryId)).toEqual(full.map(r => r.entryId).filter(id => !/^(source|table):/.test(id)));
    for (const r of restricted) {
      expect(r.text).not.toContain('商城');
      expect(r.text).not.toContain('sh_trade');
    }
    expect(restricted.find(r => r.entryId === 'field:order.status')).toMatchObject({ aliases: ['单据状态'], subjects: ['交易分析'] });
  });

  it('只改统计（源表统计、实体行数、模板快照）时派生结果相同', () => {
    for (const cls of ['full', 'restricted'] as const) {
      expect(deriveProjection(buildCatalog(input(120)), cls)).toEqual(deriveProjection(buildCatalog(input()), cls));
      expect(deriveProjection(buildCatalog(input(999)), cls)).toEqual(deriveProjection(buildCatalog(input()), cls));
    }
  });

  it('可见性类别按角色算：有 sources:read 是 full，否则 restricted', () => {
    expect(visibilityClass('admin')).toBe('full');
    expect(visibilityClass('analyst')).toBe('full');
    expect(visibilityClass('viewer')).toBe('restricted');
  });

  it('真实目录快照上的指标带中文口径：列名换字段显示名、行数写成「订单数」、365 天写成「最近一年」', () => {
    const text = (id: string) => REAL_ROWS.find(r => r.entryId === id)!.text;
    expect(text('metric:days_since_last_order')).toContain('订单中 订单状态 在 paid、shipped、completed 中的行，距 下单时间 最近一天的天数');
    expect(text('metric:order_count_365d')).toContain('订单中 订单状态 在 paid、shipped、completed 中、下单时间 在最近一年内的行，订单数');
    expect(text('metric:revenue_365d')).toContain('订单中 订单状态 在 paid、shipped、completed 中、下单时间 在最近一年内的行，实付金额 求和');
    // 路径字段 a.b -> c.d 换成 c 实体里 d 字段的显示名（fmcglab 的品类指标走 order_item.product_id -> product.category）
    expect(text('metric:milk_revenue_365d')).toContain('订单明细中 订单状态 在 paid、shipped、completed 中、品类 等于 奶粉、下单时间 在最近一年内的行，金额 求和');
  });

  it('真实目录快照上的字段带枚举取值中文名（#1547）：只在 enumLabels 里的词进文字，markdown 取值写成 `male`（男）', () => {
    const text = (id: string) => REAL_ROWS.find(r => r.entryId === id)!.text;
    // 这几个词不在名称、说明、业务说明里，只能从 enumLabels 来
    expect(text('field:membership.status')).toContain('冻结');
    expect(text('field:membership.status')).toContain('注销');
    expect(text('field:touch.status')).toContain('已送达');
    const gender = REAL_CATALOG.entries.find(e => e.id === 'field:customer.gender')!;
    expect(toMarkdown(gender)).toContain('- 取值：`male`（男）, `female`（女）, `unknown`（未知）');
  });

  it('扩展字段（label 就是列名）的中文口径保留列名；没有可替换内容的条目文字与 haystack 相同', () => {
    const c = buildCatalog({
      sources: [{ id: 's-shop', name: '商城库', kind: 'postgres' }],
      tables: [{ sourceId: 's-shop', name: 'sh_trade', view: false, columns: [{ name: 'order_id', type: 'BIGINT' }, { name: 'x_extra', type: 'VARCHAR' }] }],
      plans: [{
        mapping: 'm-order', version: 1, sourceId: 's-shop', entity: 'order', table: 'sh_trade',
        columns: [
          { name: 'order_id', type: 'string', expr: 'string(order_id)' },
          { name: 'x_extra', type: 'string', expr: 'x_extra' },
        ],
        entityColumns: [], key: ['order_id'], latest: null,
      }],
      definitions: [
        { kind: 'metric', key: 'extra_max', version: 1, yaml: 'base: order\nmeasure: { agg: max, field: x_extra }\n', spaceId: SPACE },
        { kind: 'metric', key: 'extra_count', version: 1, yaml: 'base: order\nmeasure: { agg: count, field: x_extra }\n', spaceId: SPACE },
      ],
    });
    const rows = deriveProjection(c, 'full');
    const text = (id: string) => rows.find(r => r.entryId === id)!.text;
    // 行数换成「订单数」（count 带字段时是「<字段> 不为空的行数」），扩展字段没有中文名、保留列名
    expect(text('metric:extra_count')).toContain('订单中所有行，x_extra 不为空的订单数');
    // 没有任何可替换内容（实体名、字段显示名与原文一致，没有行数与 365 天窗口）时，中文口径行不加，文字与 haystack 相同
    expect(text('metric:extra_max')).toBe(haystack(c.entries.find(e => e.id === 'metric:extra_max')!));
    // 字段与实体条目不生成中文口径
    expect(text('entity:order')).toBe(haystack(c.entries.find(e => e.id === 'entity:order')!));
    expect(text('field:order.x_extra')).toBe(haystack(c.entries.find(e => e.id === 'field:order.x_extra')!));
  });

  it('标签的中文口径把指标键换成指标名称；指标名称等于键时不加这一行，文字与 haystack 相同', () => {
    const built = buildCatalog({
      ...input(),
      definitions: [
        { kind: 'metric', key: 'order_cnt', version: 1, yaml: 'base: order\nmeasure: { agg: count }\n', spaceId: SPACE },
        { kind: 'metric', key: 'plain_cnt', version: 1, yaml: 'base: order\nmeasure: { agg: count }\n', spaceId: SPACE },
        { kind: 'tag', key: 'buyer', version: 1, yaml: 'metric: order_cnt\nrules:\n  - { value: high, when: { gte: 3 } }\ndefault: low\n', spaceId: SPACE },
        { kind: 'tag', key: 'plain_buyer', version: 1, yaml: 'metric: plain_cnt\nrules:\n  - { value: high, when: { gte: 3 } }\ndefault: low\n', spaceId: SPACE },
      ],
    });
    // buildCatalog 给指标的名称就是键；中文名在已发布条目上设（标签口径改写只看条目名称）
    const c = { ...built, entries: built.entries.map(e => (e.id === 'metric:order_cnt' ? { ...e, name: '下单次数' } : e)) };
    const entry = (id: string) => c.entries.find(e => e.id === id)!;
    const text = (id: string) => deriveProjection(c, 'full').find(r => r.entryId === id)!.text;
    const tag = entry('tag:buyer');
    if (tag.kind !== 'tag') throw new Error('tag:buyer 不是标签');
    expect(tag.system.text).toContain('order_cnt');
    // 原口径照旧在前，后面多一行：指标键换成指标名称
    expect(text('tag:buyer')).toBe(`${haystack(tag)}\n${tag.system.text.replaceAll('order_cnt', '下单次数').toLowerCase()}`);
    expect(text('tag:buyer').split('\n').at(-1)).toContain('下单次数');
    expect(text('tag:buyer').split('\n').at(-1)).not.toContain('order_cnt');
    // 指标名称等于键：没有可替换内容，不加中文口径行
    expect(text('tag:plain_buyer')).toBe(haystack(entry('tag:plain_buyer')));
  });
});
