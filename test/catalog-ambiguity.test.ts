// test/catalog-ambiguity.test.ts —— 歧义判定 judgeAmbiguity()（ADR-0047，#384 方案 A）：纯函数，手工构造 CatalogInput（标准实体自带字段名称）。
// 同一个别名「营收」挂在几个指标上：只是时间字段不同时只列时间字段、追问按哪个时间算；查询点名「支付时间」后只剩一个；「订单明细」按最长匹配、不算「订单」；
// 过滤留取值包含全部被点名取值的；口径完全一致（只是重名）不歧义；得分拉开且口径声明一致、不含未知时不追问，含未知或没拉开时追问；得分全为 0（投影回退）按差异追问。
// 词的默认指向（ADR-0056）：本来要追问的组里恰好一个候选带这个词的有效默认时不追问、记进 defaults；点名排除了默认条目时不记；两个候选都带（数据错误）照常追问。
// #1580：点名排除加窗口天数（原话里的阿拉伯数字加「天」，无空格也算，「130 天」不误中 30），排除后只剩一个时记进 narrowed
import { describe, expect, it } from 'vitest';
import { buildCatalog, type CatalogInput } from '../app/.server/catalog';
import { SCORE_GAP, judgeAmbiguity } from '../app/.server/catalog/ambiguity';
import { deriveProjection } from '../app/.server/catalog/projection';
import { rank, type Ranked } from '../app/.server/catalog/rank';
import type { Claim, Knowledge } from '../app/.server/knowledge/catalog';
import type { Concept } from '../app/.server/knowledge/concepts';

const SPACE = '00000000-0000-0000-0000-00000000000a';

const yaml = {
  /** 订单明细上按下单 / 支付时间：窗口字段是路径，时间含义都是未知，口径声明相同 */
  item_by_order_time: 'base: order_item\nmeasure: { agg: sum, field: amount }\nwindow: { field: order_item.order_id -> order.created_at, days: 30 }\n',
  item_by_paid_time: 'base: order_item\nmeasure: { agg: sum, field: amount }\nwindow: { field: order_item.order_id -> order.paid_at, days: 30 }\n',
  order_by_order_time: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n',
  order_paid: 'base: order\nmeasure: { agg: sum, field: amount }\nfilter:\n  - { field: status, op: in, value: [paid, completed] }\nwindow: { field: created_at, days: 30 }\n',
  order_paid_365: 'base: order\nmeasure: { agg: sum, field: amount }\nfilter:\n  - { field: status, op: in, value: [paid, completed] }\nwindow: { field: created_at, days: 365 }\n',
  item_by_paid_time_365: 'base: order_item\nmeasure: { agg: sum, field: amount }\nwindow: { field: order_item.order_id -> order.paid_at, days: 365 }\n',
  order_with_refund: 'base: order\nmeasure: { agg: sum, field: amount }\nfilter:\n  - { field: status, op: in, value: [paid, completed, refunded] }\nwindow: { field: created_at, days: 30 }\n',
};
type Key = keyof typeof yaml;

/** keys 里的指标都挂别名「营收」（alias 可换）；claims 给了的按类型覆盖系统口径声明；termDefaults 给某个 key 加词的默认指向 */
function catalogOf(defs: [string, Key][], claims?: Claim[], termDefaults?: Record<string, string[]>, alias = '营收') {
  const input: CatalogInput = {
    definitions: defs.map(([key, y]) => ({ kind: 'metric' as const, key, version: 1, yaml: yaml[y], spaceId: SPACE })),
    knowledge: { byTarget: new Map(defs.map(([key]) => [`metric:${key}`, {
      aliases: [alias], ...(claims && { claims }), ...(termDefaults?.[key] && { termDefaults: termDefaults[key] }),
    }])) },
  };
  return buildCatalog(input);
}
const ranked = (c: ReturnType<typeof buildCatalog>, q: string) => rank(deriveProjection(c, 'full'), c, q);
/** 手工给分的排序结果：都是别名命中 */
const scored = (c: ReturnType<typeof buildCatalog>, scores: Record<string, number>): Ranked[] =>
  Object.entries(scores).map(([id, score]) => ({ entry: c.entries.find(e => e.id === id)!, score, reasons: [{ lane: 'alias', matched: ['营收'] }] }));

const KNOWN: Claim[] = [
  { type: 'unit', value: 'currency_major' }, { type: 'currency', value: 'CNY' }, { type: 'tax_included', value: 'yes' },
  { type: 'refund_deducted', value: 'no' }, { type: 'time_meaning', value: 'order_time' },
];

describe('歧义判定 judgeAmbiguity()', () => {
  const byTime = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']]);

  it('只是时间字段不同：只列时间字段（取路径最后一跳的字段名称），追问按哪个时间算', () => {
    const a = judgeAmbiguity(ranked(byTime, '近 30 天营收'), byTime, '近 30 天营收');
    expect(a.ambiguous).toBe(true);
    expect(a.groups).toHaveLength(1);
    expect(a.groups[0]!.term).toBe('营收');
    expect([...a.groups[0]!.candidates].sort()).toEqual(['metric:rev_a', 'metric:rev_b']);
    expect(a.groups[0]!.diffs).toEqual([
      { dimension: 'timeField', label: '时间字段', values: { 'metric:rev_a': '下单时间', 'metric:rev_b': '支付时间' } },
    ]);
    expect(a.groups[0]!.questions).toHaveLength(1);
    expect(a.groups[0]!.questions[0]).toMatch(/^营收按(下单时间还是支付时间|支付时间还是下单时间)算？$/);
  });

  it('点名「支付时间」：只留时间字段是支付时间的候选，剩一个不歧义', () => {
    const q = '近 30 天按支付时间算的营收';
    expect(judgeAmbiguity(ranked(byTime, q), byTime, q)).toEqual({
      ambiguous: false, groups: [], defaults: [], narrowed: [{ term: '营收', entryId: 'metric:rev_b' }],
    });
  });

  it('点名窗口天数「近 30 天」：只留 30 天窗口的候选，剩一个不歧义、narrowed 记下词和留下的条目', () => {
    const c = catalogOf([['rev_30', 'order_paid'], ['rev_365', 'order_paid_365']]);
    const q = '近 30 天营收';
    expect(judgeAmbiguity(ranked(c, q), c, q)).toEqual({
      ambiguous: false, groups: [], defaults: [], narrowed: [{ term: '营收', entryId: 'metric:rev_30' }],
    });
  });

  it('「近30天」无空格也生效；「130 天」点不中 30 天的候选、窗口排除不起作用；没有数字天数时也不起作用', () => {
    const c = catalogOf([['rev_30', 'order_paid'], ['rev_365', 'order_paid_365']]);
    const tight = '近30天营收';
    expect(judgeAmbiguity(ranked(c, tight), c, tight)).toEqual({
      ambiguous: false, groups: [], defaults: [], narrowed: [{ term: '营收', entryId: 'metric:rev_30' }],
    });
    for (const q of ['近 130 天营收', '近一个月营收']) {
      const a = judgeAmbiguity(ranked(c, q), c, q);
      expect(a.ambiguous, q).toBe(true);
      expect(a.narrowed, q).toBeUndefined();
      expect(a.groups[0]!.diffs.map(d => d.dimension), q).toEqual(['window']);
    }
  });

  it('时间字段与窗口天数一起点名（oc-paid-revenue-30d 的形状）：只留两项都吻合的候选，剩一个不歧义', () => {
    const c = catalogOf([['rev_order', 'item_by_order_time'], ['rev_paid', 'item_by_paid_time'], ['rev_paid_365', 'item_by_paid_time_365']]);
    const q = '近 30 天按支付时间算的营收，不含退款';
    expect(judgeAmbiguity(ranked(c, q), c, q)).toEqual({
      ambiguous: false, groups: [], defaults: [], narrowed: [{ term: '营收', entryId: 'metric:rev_paid' }],
    });
  });

  it('粒度按最长匹配：「订单明细」只留订单明细上的，里面的「订单」不算；单说「订单」只留订单上的', () => {
    const c = catalogOf([['rev_item', 'item_by_order_time'], ['rev_order', 'order_by_order_time']]);
    const all = judgeAmbiguity(ranked(c, '近 30 天营收'), c, '近 30 天营收');
    expect(all.ambiguous).toBe(true);
    expect(all.groups[0]!.diffs.map(d => d.dimension)).toEqual(['grain', 'claims']);
    expect(all.groups[0]!.diffs[0]!.values).toEqual({ 'metric:rev_item': '订单明细', 'metric:rev_order': '订单' });
    for (const q of ['近 30 天订单明细的营收', '近 30 天订单的营收']) expect(judgeAmbiguity(ranked(c, q), c, q).ambiguous, q).toBe(false);
  });

  it('过滤留取值包含全部被点名取值的：点名「已退款」只剩含退款的；没被点名的取值不起作用，过滤文字用字段名称与中文标签', () => {
    const c = catalogOf([['rev_paid', 'order_paid'], ['rev_gross', 'order_with_refund']]);
    const a = judgeAmbiguity(ranked(c, '营收'), c, '营收');
    expect(a.groups[0]!.diffs).toEqual([{ dimension: 'filter', label: '过滤', values: {
      'metric:rev_paid': '订单状态：已支付、已完成', 'metric:rev_gross': '订单状态：已支付、已完成、已退款',
    } }]);
    const q = '已支付、已完成与已退款的营收';
    expect(judgeAmbiguity(ranked(c, q), c, q).ambiguous).toBe(false);
  });

  it('口径完全一致（只是重名）不歧义；词照收进 named（#1579：没进组判定的指标词留给原始字段绕过规则用）', () => {
    const c = catalogOf([['rev_a', 'order_paid'], ['rev_b', 'order_paid']]);
    expect(judgeAmbiguity(ranked(c, '营收'), c, '营收')).toEqual({
      ambiguous: false, groups: [], defaults: [], named: [{ term: '营收', candidates: ['metric:rev_a', 'metric:rev_b'] }],
    });
  });

  it(`得分拉开（≥ SCORE_GAP = ${SCORE_GAP}）且口径声明一致、不含未知时不追问；没拉开时追问`, () => {
    const c = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], KNOWN);
    expect(judgeAmbiguity(scored(c, { 'metric:rev_a': 0.05, 'metric:rev_b': 0.05 - SCORE_GAP }), c, '营收').ambiguous).toBe(false);
    const close = judgeAmbiguity(scored(c, { 'metric:rev_a': 0.05, 'metric:rev_b': 0.05 - SCORE_GAP / 2 }), c, '营收');
    expect(close.ambiguous).toBe(true);
    expect(close.groups[0]!.diffs.map(d => d.dimension)).toEqual(['timeField']);
  });

  it('口径声明含未知时，得分拉开也追问', () => {
    expect(judgeAmbiguity(scored(byTime, { 'metric:rev_a': 0.05, 'metric:rev_b': 0.01 }), byTime, '营收').ambiguous).toBe(true);
  });

  it('词的默认指向（ADR-0056）：本来要追问的组里恰好一个候选带这个词的有效默认时不追问，记进 defaults', () => {
    const c = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], undefined, { rev_a: ['营收'] });
    expect(judgeAmbiguity(ranked(c, '营收'), c, '营收')).toEqual({
      ambiguous: false, groups: [], defaults: [{ term: '营收', entryId: 'metric:rev_a' }],
    });
  });

  it('点名排除了默认条目时按点名处理，不使用默认、不记 defaults', () => {
    const c = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], undefined, { rev_a: ['营收'] });
    const q = '近 30 天按支付时间算的营收';
    expect(judgeAmbiguity(ranked(c, q), c, q)).toEqual({
      ambiguous: false, groups: [], defaults: [], narrowed: [{ term: '营收', entryId: 'metric:rev_b' }],
    });
  });

  it('两个候选都带同一个词的默认（数据错误）照常追问；默认词不分大小写', () => {
    const both = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], undefined, { rev_a: ['营收'], rev_b: ['营收'] });
    expect(judgeAmbiguity(ranked(both, '营收'), both, '营收')).toEqual({ ambiguous: true, groups: [expect.any(Object)], defaults: [] });
    const c = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], undefined, { rev_a: ['GMV'] }, 'gmv');
    expect(judgeAmbiguity(ranked(c, 'GMV'), c, 'GMV')).toEqual({
      ambiguous: false, groups: [], defaults: [{ term: 'gmv', entryId: 'metric:rev_a' }],
    });
  });

  it('得分全为 0（投影回退）时按差异追问；只有依赖展开理由的条目不参与分组', () => {
    const c = catalogOf([['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], KNOWN);
    const zero = scored(c, { 'metric:rev_a': 0, 'metric:rev_b': 0 });
    expect(judgeAmbiguity(zero, c, '营收').ambiguous).toBe(true);
    const expandOnly = zero.map((r, i) => (i === 1 ? { ...r, reasons: [{ lane: 'expand' as const, matched: [] }] } : r));
    expect(judgeAmbiguity(expandOnly, c, '营收')).toEqual({
      ambiguous: false, groups: [], defaults: [], named: [{ term: '营收', candidates: ['metric:rev_a'] }],
    });
  });
});

describe('业务概念参与一词多义（ADR-0063）', () => {
  const VIP = '00000000-0000-4000-8000-000000000003';
  /** 一行概念（照 test/catalog.test.ts 的 concept() 辅助：目录只用 conceptId、名称、定义、关联与需复核） */
  const concept = (over: Partial<Concept & { needsReview: boolean }> = {}): Concept & { needsReview: boolean } => ({
    id: '00000000-0000-4000-8000-00000000000f', tenantId: 'acme', conceptId: VIP, name: '营收', definition: '卖货收进来的钱',
    relatedIds: [], basedOn: [], createdByEmail: 'an@acme.com', createdAt: new Date(0), retiredAt: null, retiredByEmail: null,
    needsReview: false, ...over,
  });
  const TAG_YAML = 'metric: rev\nrules:\n  - { value: high, when: { gte: 1000 } }\ndefault: low\ndescription: 客户消费等级\n';
  /** 目录：指标（defs，键对 yaml）与标签（tags，键即名称）各挂别名，defaults 给指标加词的默认指向，concepts 加业务概念 */
  const catalogWith = (
    concepts: CatalogInput['concepts'],
    opts: { defs?: [string, Key][]; tags?: string[]; metricAlias?: string; tagAlias?: string; defaults?: Record<string, string[]> } = {},
  ) => {
    const defs = opts.defs ?? [['rev', 'item_by_order_time'] as [string, Key]];
    const input: CatalogInput = {
      definitions: [
        ...defs.map(([key, y]) => ({ kind: 'metric' as const, key, version: 1, yaml: yaml[y], spaceId: SPACE })),
        ...(opts.tags ?? []).map(key => ({ kind: 'tag' as const, key, version: 1, yaml: TAG_YAML, spaceId: SPACE })),
      ],
      knowledge: { byTarget: new Map([
        ...defs.map(([key]): [string, Knowledge] => [`metric:${key}`, { aliases: [opts.metricAlias ?? '营收'], ...(opts.defaults?.[key] && { termDefaults: opts.defaults[key] }) }]),
        ...(opts.tags ?? []).map((key): [string, Knowledge] => [`tag:${key}`, { aliases: [opts.tagAlias ?? '营收'] }]),
      ]) },
      concepts,
    };
    return buildCatalog(input);
  };

  it('概念名也是不在关联里的指标别名：判为歧义，候选概念在前、按 ranked 名次，diffs 只有含义，追问问指的是哪一个；词不再收进 named', () => {
    const c = catalogWith([concept()]);
    const a = judgeAmbiguity(ranked(c, '营收'), c, '营收');
    expect(a.ambiguous).toBe(true);
    expect(a.groups).toHaveLength(1);
    expect(a.groups[0]!.term).toBe('营收');
    expect(a.groups[0]!.candidates).toEqual([`concept:${VIP}`, 'metric:rev']);
    expect(a.groups[0]!.diffs).toEqual([{ dimension: 'meaning', label: '含义', values: {
      [`concept:${VIP}`]: '业务概念：卖货收进来的钱', 'metric:rev': '指标：rev',
    } }]);
    expect(a.groups[0]!.questions).toEqual(['营收指的是业务概念：卖货收进来的钱还是指标：rev？']);
    expect(a.defaults).toEqual([]);
    expect(a.named).toBeUndefined();
  });

  it('指标在概念的关联条目里时不算歧义：单候选指标词照收进 named', () => {
    const c = catalogWith([concept({ relatedIds: ['metric:rev'] })]);
    expect(judgeAmbiguity(ranked(c, '营收'), c, '营收')).toEqual({
      ambiguous: false, groups: [], defaults: [], named: [{ term: '营收', candidates: ['metric:rev'] }],
    });
  });

  it('不关联的指标恰好设了这个词的默认指向：不追问，记进 defaults', () => {
    const c = catalogWith([concept()], { defaults: { rev: ['营收'] } });
    expect(judgeAmbiguity(ranked(c, '营收'), c, '营收')).toEqual({
      ambiguous: false, groups: [], defaults: [{ term: '营收', entryId: 'metric:rev' }],
    });
  });

  it('概念加不关联的同名标签也歧义，标签取值带说明；两个同名标签之间仍不判定（与改前一致）', () => {
    // 标签名与查询词相同会在 rank 里盖过指标的别名命中（名称跨度），所以这一组把指标别名换开，只看概念与标签
    const c = catalogWith([concept()], { metricAlias: '订单量', tags: ['营收'] });
    const a = judgeAmbiguity(ranked(c, '营收'), c, '营收');
    expect(a.ambiguous).toBe(true);
    expect(a.groups[0]!.candidates).toEqual([`concept:${VIP}`, 'tag:营收']);
    expect(a.groups[0]!.diffs[0]!.values['tag:营收']).toBe('标签：营收，客户消费等级');
    expect(a.groups[0]!.questions).toEqual(['营收指的是业务概念：卖货收进来的钱还是标签：营收，客户消费等级？']);
    const noConcept = catalogWith([], { tags: ['t1', 't2'] });
    expect(judgeAmbiguity(ranked(noConcept, '营收'), noConcept, '营收')).toEqual({
      ambiguous: false, groups: [], defaults: [], named: [{ term: '营收', candidates: ['metric:rev'] }],
    });
  });

  it('概念需复核或没写定义时，含义取值写「（定义待复核）」/「（未写定义）」', () => {
    for (const [over, text] of [
      [{ needsReview: true }, `业务概念：营收（定义待复核）`],
      [{ needsReview: true, definition: null }, `业务概念：营收（定义待复核）`],
      [{ definition: null }, `业务概念：营收（未写定义）`],
    ] as const) {
      const c = catalogWith([concept(over)]);
      expect(judgeAmbiguity(ranked(c, '营收'), c, '营收').groups[0]!.diffs[0]!.values[`concept:${VIP}`], text).toBe(text);
    }
  });

  it('词已进原有指标组时概念组照样加：两组 term 相同、候选不同，调用方按组展示；词不重复收进 named', () => {
    const c = catalogWith([concept()], { defs: [['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']] });
    const a = judgeAmbiguity(ranked(c, '营收'), c, '营收');
    expect(a.ambiguous).toBe(true);
    expect(a.groups).toHaveLength(2);
    expect([...a.groups[0]!.candidates].sort()).toEqual(['metric:rev_a', 'metric:rev_b']);
    expect(a.groups[1]!.term).toBe('营收');
    expect(a.groups[1]!.candidates).toEqual([`concept:${VIP}`, 'metric:rev_a', 'metric:rev_b']);
    expect(a.groups[1]!.diffs.map(d => d.dimension)).toEqual(['meaning']);
    expect(a.named).toBeUndefined();
  });

  it('原有指标组已把词记进 defaults、概念不关联这些指标时，defaults 不重复记同一条', () => {
    const c = catalogWith([concept()], { defs: [['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], defaults: { rev_a: ['营收'] } });
    const a = judgeAmbiguity(ranked(c, '营收'), c, '营收');
    expect(a.defaults).toEqual([{ term: '营收', entryId: 'metric:rev_a' }]);
  });

  it('原有指标组已点名排除到只剩一个（narrowed）时，概念组不看默认指向、照样按含义追问（点名 > 默认，ADR-0056）', () => {
    const c = catalogWith([concept()], { defs: [['rev_a', 'item_by_order_time'], ['rev_b', 'item_by_paid_time']], defaults: { rev_a: ['营收'] } });
    const q = '按支付时间的营收';
    const a = judgeAmbiguity(ranked(c, q), c, q);
    expect(a.narrowed).toEqual([{ term: '营收', entryId: 'metric:rev_b' }]);
    expect(a.defaults).toEqual([]);
    expect(a.ambiguous).toBe(true);
    expect(a.groups).toHaveLength(1);
    expect(a.groups[0]!.candidates[0]).toBe(`concept:${VIP}`);
    expect(a.groups[0]!.diffs.map(d => d.dimension)).toEqual(['meaning']);
  });

  it('词不分大小写：概念名 GMV、指标别名 gmv 也算同一个词，term 取概念原文', () => {
    const c = catalogWith([concept({ name: 'GMV' })], { metricAlias: 'gmv' });
    const a = judgeAmbiguity(ranked(c, 'GMV'), c, 'GMV');
    expect(a.groups[0]!.term).toBe('GMV');
    expect(a.groups[0]!.candidates).toEqual([`concept:${VIP}`, 'metric:rev']);
  });
});
