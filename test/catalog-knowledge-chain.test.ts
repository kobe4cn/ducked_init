// test/catalog-knowledge-chain.test.ts —— 多跳展开 expandChain() 与预算（ADR-0063 多跳一节）：纯函数，不连库。
// 沿三种明确关联（定义依赖、实体关系、概念关联）逐跳展开，记下每个条目的来路（via、关联种类、距离）；
// 有环不重复；不在目录里的 id 跳过；exclude 照常经过只是不输出；独立预算下整链放入，放不下先压缩中间节点再整条舍弃。
// 夹具手工造 Catalog 条目（照 catalog.test.ts 的 concept() 辅助思路，快照里没有 concept），Ranked[] 手工排
import { describe, expect, it } from 'vitest';
import { CHAIN_BUDGET, chainStarts, expandChain, knowledgeChainBudget, type ChainEntry } from '../app/.server/catalog/knowledge-chain';
import {
  estimateTokens, type Catalog, type CatalogEntry, type ConceptEntry, type DefinitionDependencies, type EntityEntry, type FieldEntry, type MetricEntry, type TagEntry,
} from '../app/.server/catalog';
import { semanticHash } from '../app/.server/catalog/plan';
import type { Ranked } from '../app/.server/catalog/rank';
import { claimPhrase } from '../app/.server/knowledge/catalog';

const SPACE = '00000000-0000-0000-0000-00000000000a';

const field = (entity: string, name: string, label: string, type: FieldEntry['type'] = 'decimal'): FieldEntry => ({
  kind: 'field', id: `field:${entity}.${name}`, name: label, description: '', entity, field: name, type, lineage: [],
});

const metric = (key: string, label: string, deps: Partial<DefinitionDependencies>, over: Partial<MetricEntry> = {}): MetricEntry => ({
  kind: 'metric', id: `metric:${key}`, name: label, description: '', key, version: 1, base: 'order', spaceId: SPACE,
  measure: 'sum(amount)', dimensions: [], dependencies: { metrics: [], entities: [], fields: [], ...deps },
  system: { text: '', claims: [] }, ...over,
});

const tag = (key: string, label: string, deps: Partial<DefinitionDependencies>, over: Partial<TagEntry> = {}): TagEntry => ({
  kind: 'tag', id: `tag:${key}`, name: label, description: '', key, version: 1, spaceId: SPACE, values: ['high'],
  dependencies: { metrics: [], entities: [], fields: [], ...deps }, system: { text: '', claims: [] }, ...over,
});

const concept = (conceptId: string, label: string, definition: string | null, related: string[], needsReview = false): ConceptEntry => ({
  kind: 'concept', id: `concept:${conceptId}`, name: label, description: '', conceptId, definition,
  related: related.map(id => ({ id, name: id })), needsReview,
});

const entity = (name: string, label: string): EntityEntry => ({
  kind: 'entity', id: `entity:${name}`, name: label, description: '', entity: name, custom: false, key: ['id'],
  fields: [], tables: [], unscoped: [], relations: [], mergeGroups: [], stats: null,
});

const catalog: Catalog = {
  entries: [
    entity('order', '订单'), entity('customer', '客户'),
    field('order', 'amount', '金额'), field('order', 'created_at', '下单时间', 'timestamp'),
    field('order', 'status', '订单状态', 'string'), field('order', 'customer_id', '客户编号', 'string'),
    field('customer', 'id', '客户标识', 'string'), field('customer', 'name', '姓名', 'string'),
    { kind: 'relation', id: 'relation:order.customer_id', name: '订单 → 客户', description: '', from: 'field:order.customer_id', to: 'field:customer.id' },
    metric('revenue', '近一年消费金额', { fields: ['field:order.amount', 'field:order.created_at'] }, { knowledge: { claims: [{ type: 'unit', value: 'currency_major' }] } }),
    metric('aov', '客单价', { metrics: ['metric:revenue'] }),
    metric('c1', '环路甲', { metrics: ['metric:c2'] }),
    metric('c2', '环路乙', { metrics: ['metric:c1'] }),
    metric('broken', '断链指标', { fields: ['field:nope.gone'] }),
    tag('vip', '高价值会员', { metrics: ['metric:revenue'] }),
    concept('seg', '高价值客户', '近一年消费金额最高的客户', ['metric:revenue', 'entity:customer']),
    concept('old', '旧口径客户', '过期的定义', [], true),
    concept('root', '客户分群', null, ['concept:seg', 'concept:old']),
    { kind: 'capability', id: 'capability:sql', name: 'SQL 能力', description: '', sections: [], examples: [] },
  ],
};

const entryOf = (c: Catalog, id: string) => c.entries.find(e => e.id === id)!;
const ranked = (...entries: CatalogEntry[]): Ranked[] => entries.map(entry => ({ entry, score: 1, reasons: [] }));
const ids = (r: { entries: ChainEntry[] }) => r.entries.map(e => e.entry.id);
const lineIds = (text: string) => text.split('\n').filter(l => l.startsWith('- id:')).map(l => l.slice('- id: '.length, l.indexOf(' |')));

describe('多跳展开 expandChain()', () => {
  it('定义依赖：标签起点沿 dependencies.metrics / .fields 逐跳展开，记下 via、关联种类与距离；起点不输出，entries 与文字一致', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 2, budget: CHAIN_BUDGET });
    expect(ids(r)).toEqual(['metric:revenue', 'field:order.amount', 'field:order.created_at']);
    expect(r.entries[0]).toMatchObject({ via: 'tag:vip', edge: 'dependency', depth: 1, start: 'tag:vip' });
    expect(r.entries[1]).toMatchObject({ via: 'metric:revenue', edge: 'dependency', depth: 2, start: 'tag:vip' });
    expect(r.text.split('\n')[0]).toContain('chain: entries reached from the candidates');
    expect(r.text).toContain(`- id: metric:revenue | name: 近一年消费金额 | kind: metric | version: 1 | semanticHash: ${semanticHash(entryOf(catalog, 'metric:revenue'))} | via: tag:vip (dependency)`);
    expect(r.text).toContain(`   claims: ${claimPhrase({ type: 'unit', value: 'currency_major' })}`);
    expect(r.text).not.toContain('- id: tag:vip');
    expect(lineIds(r.text)).toEqual(ids(r));
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(CHAIN_BUDGET);
  });

  it('概念关联：concept 沿 related 正向展开；指标不反查概念，起点概念的定义不出现（起点不输出）', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'concept:seg')), { hops: 1, budget: CHAIN_BUDGET });
    expect(ids(r)).toEqual(['metric:revenue', 'entity:customer']);
    expect(r.entries[0]).toMatchObject({ via: 'concept:seg', edge: 'concept', depth: 1, start: 'concept:seg' });
    expect(r.entries[1]).toMatchObject({ via: 'concept:seg', edge: 'concept', depth: 1, start: 'concept:seg' });
    expect(r.text).not.toContain('   definition:');
    // 只正向走：从指标出发不回到关联它的概念
    const back = expandChain(catalog, ranked(entryOf(catalog, 'metric:revenue')), { hops: 2, budget: CHAIN_BUDGET });
    expect(ids(back)).toEqual(['field:order.amount', 'field:order.created_at']);
  });

  it('实体关系：entity 走一步到另一端实体就停，relation 条目本身不收', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'entity:order')), { hops: 3, budget: CHAIN_BUDGET });
    expect(ids(r)).toEqual(['entity:customer']);
    expect(r.entries[0]).toMatchObject({ via: 'entity:order', edge: 'relation', depth: 1, start: 'entity:order' });
    expect(r.text).not.toContain('- id: relation:order.customer_id');
    expect(r.text).not.toContain('entity:order |');
  });

  it('needsReview 的概念不出原文，写成 (needs review, not a valid definition)；没写定义的概念没有 definition 行', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'concept:root')), { hops: 1, budget: CHAIN_BUDGET });
    expect(ids(r)).toEqual(['concept:seg', 'concept:old']);
    expect(r.text).toContain('   definition: 近一年消费金额最高的客户');
    expect(r.text).toContain('   definition: (needs review, not a valid definition)');
    expect(r.text).not.toContain('过期的定义');
  });

  it('只给语义相近、没有关联的条目时不展开，返回空文字与空条目', () => {
    expect(expandChain(catalog, ranked(entryOf(catalog, 'field:order.status')), { hops: 3, budget: CHAIN_BUDGET })).toEqual({ text: '', entries: [], dropped: [] });
  });

  it('指标 A 依赖 B、B 依赖 A 的环不重复', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'metric:c1')), { hops: 5, budget: CHAIN_BUDGET });
    expect(ids(r)).toEqual(['metric:c2']);
    expect(r.text.split('- id:')).toHaveLength(2);
  });

  it('hops=0 返回空文字与空条目', () => {
    expect(expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 0, budget: CHAIN_BUDGET })).toEqual({ text: '', entries: [], dropped: [] });
  });

  it('依赖 id 不在目录里时跳过（裁剪后的目录没有这条）', () => {
    expect(expandChain(catalog, ranked(entryOf(catalog, 'metric:broken')), { hops: 2, budget: CHAIN_BUDGET })).toEqual({ text: '', entries: [], dropped: [] });
  });

  it('链按起点名次、再按叶子距离排；先到的起点占住的条目后到的起点不再重复', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip'), entryOf(catalog, 'concept:seg')), { hops: 2, budget: CHAIN_BUDGET });
    expect(ids(r)).toEqual(['metric:revenue', 'field:order.amount', 'field:order.created_at', 'entity:customer', 'entity:order']);
    expect(r.entries.map(e => e.start)).toEqual(['tag:vip', 'tag:vip', 'tag:vip', 'concept:seg', 'concept:seg']);
    expect(lineIds(r.text)).toEqual(ids(r));
  });

  it('exclude 里的条目照常经过、照常往下展开，只是不输出', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 2, budget: CHAIN_BUDGET, exclude: new Set(['metric:revenue']) });
    expect(ids(r)).toEqual(['field:order.amount', 'field:order.created_at']);
    expect(r.text).toContain('via: metric:revenue (dependency)');
    expect(r.text).not.toContain('- id: metric:revenue');
  });

  it('预算下整链放入（块头算在预算里）；预算连块头都放不下时返回空', () => {
    const r = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 2, budget: 10000 });
    expect(estimateTokens(r.text)).toBeLessThanOrEqual(10000);
    expect(r.text).toContain('- id: field:order.amount');
    expect(expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 2, budget: 3 })).toEqual({ text: '', entries: [], dropped: ['metric:revenue', 'field:order.amount', 'field:order.created_at'] });
  });

  it('预算放不下时整条舍弃，接着试下一条：短链放得下，长链整条不在', () => {
    const vip2 = () => tag('vip2', '全渠道会员', { metrics: ['metric:revenue'], fields: ['field:order.status'] });
    // 只有短链的目录：revenue 不在（依赖 id 不在目录里跳过），预算取短链整段（含块头）的实际开销
    const shortCatalog: Catalog = { entries: [...catalog.entries.filter(e => e.id !== 'metric:revenue' && e.id !== 'metric:aov' && e.id !== 'tag:vip'), vip2()] };
    const budget = estimateTokens(expandChain(shortCatalog, ranked(entryOf(shortCatalog, 'tag:vip2')), { hops: 2, budget: 100000 }).text);
    // 同一个起点再多一条长链（revenue 挂两个字段），预算一样：短链放进，长链整条舍弃
    const mixedCatalog: Catalog = { entries: [...catalog.entries.filter(e => e.id !== 'tag:vip'), vip2()] };
    const mixed = expandChain(mixedCatalog, ranked(entryOf(mixedCatalog, 'tag:vip2')), { hops: 2, budget });
    expect(ids(mixed)).toEqual(['field:order.status']);
    expect(mixed.text).not.toContain('metric:revenue');
    expect(estimateTokens(mixed.text)).toBeLessThanOrEqual(budget);
    // 整条舍弃的长链节点 id 记进 dropped（#1614 用它认「预算放不下」），放进去的短链不在
    expect(mixed.dropped).toEqual(['metric:revenue', 'field:order.amount', 'field:order.created_at']);
  });

  it('放不下先压缩中间节点（叶子保持完整格式）再试，压缩后的条目照常进 entries', () => {
    // 只留 revenue → amount 一条链（created_at 排除在外），预算取整段完整格式的 token 减 1：完整放不下 → 压缩中间节点放进
    const excl = new Set(['field:order.created_at']);
    const single = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 2, budget: 100000, exclude: excl });
    const squeezed = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops: 2, budget: estimateTokens(single.text) - 1, exclude: excl });
    // 一条不少，只是中间节点压成一行：没有 kind / version / 口径声明行，带第一条口径声明；叶子保持完整格式
    expect(ids(squeezed)).toEqual(ids(single));
    expect(estimateTokens(squeezed.text)).toBeLessThanOrEqual(estimateTokens(single.text) - 1);
    expect(squeezed.text).not.toContain('   claims:');
    expect(squeezed.text).not.toContain('| kind: metric');
    expect(squeezed.text).toContain('| claim:');
    expect(squeezed.text).toContain('| kind: field');
    expect(lineIds(squeezed.text)).toEqual(ids(squeezed));
  });

  it('预算和 hops 无关：同一预算下 hops 3 与 5 的整段 token 都不超过预算', () => {
    for (const hops of [3, 5]) {
      const r = expandChain(catalog, ranked(entryOf(catalog, 'tag:vip')), { hops, budget: 400 });
      expect(estimateTokens(r.text)).toBeLessThanOrEqual(400);
      expect(r.text).not.toBe('');
    }
  });
});

describe('chainStarts()', () => {
  it('取前 5 个非 capability 条目，顺序不变', () => {
    const rs = ranked(entryOf(catalog, 'capability:sql'), entryOf(catalog, 'tag:vip'), entryOf(catalog, 'metric:revenue'),
      entryOf(catalog, 'metric:aov'), entryOf(catalog, 'metric:c1'), entryOf(catalog, 'metric:c2'), entryOf(catalog, 'metric:broken'));
    expect(chainStarts(rs).map(r => r.entry.id)).toEqual(['tag:vip', 'metric:revenue', 'metric:aov', 'metric:c1', 'metric:c2']);
    expect(chainStarts(ranked(entryOf(catalog, 'tag:vip'))).map(r => r.entry.id)).toEqual(['tag:vip']);
    expect(chainStarts([])).toEqual([]);
  });
});

describe('knowledgeChainBudget()', () => {
  it('没填与非法值回落默认 1500，正整数生效；默认常量是 1500', () => {
    expect(CHAIN_BUDGET).toBe(1500);
    expect(knowledgeChainBudget()).toBe(1500);
    expect(knowledgeChainBudget({})).toBe(1500);
    expect(knowledgeChainBudget({ KNOWLEDGE_CHAIN_BUDGET: '' })).toBe(1500);
    expect(knowledgeChainBudget({ KNOWLEDGE_CHAIN_BUDGET: 'abc' })).toBe(1500);
    expect(knowledgeChainBudget({ KNOWLEDGE_CHAIN_BUDGET: '0' })).toBe(1500);
    expect(knowledgeChainBudget({ KNOWLEDGE_CHAIN_BUDGET: '-3' })).toBe(1500);
    expect(knowledgeChainBudget({ KNOWLEDGE_CHAIN_BUDGET: '800' })).toBe(800);
  });
});
