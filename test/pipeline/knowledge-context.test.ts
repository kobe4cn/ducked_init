// test/pipeline/knowledge-context.test.ts —— 知识上下文公共模块（ADR-0063，#1601）的接缝：knowledgeContext 按操作者与原话一次给出
// 按成员权限可见的目录（visibleCatalog）、rankedSearch 的检索结果与回退标记（与助手 catalog_search / 起草 draftSearch 同一条路，ADR-0047）、
// judgeAmbiguity 的原始歧义判定（回退时怎么处理由调用方决定，ADR-0056）与实体条目的业务说明（#1569）。
// capabilities: false 时多取 CAPABILITIES.length 条、去掉能力条目、截到 limit，然后才判歧义（起草现在的顺序）。
// 多跳（#1657）：只在 opts.chain 时按租户 knowledge_max_hops 展开（expandChain，ADR-0063 多跳一节），ranked 里的条目不重复、不参与歧义判定；
// 不传 chain（起草、工作台）的调用方结果不变。
// 缺失判定与定向补检索（#1614）：主检索不回退时按词表认原话里缺的必备口径（missingTerms），缺了用缺的词再检索一次单独放进 supplement
// （不并进 ranked、不参与歧义判定），补到的不再缺失；投影回退时两个新字段都是空。
// 助手与起草改用它之后的行为不变分别由 assistant.test.ts（候选块与原话歧义）与 draft-search.test.ts（条目顺序与歧义提示）不改断言地钉住
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentMember } from '../../app/.server/auth';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { saveConcept } from '../../app/.server/knowledge/concepts';
import { saveBusinessNote } from '../../app/.server/business-notes';
import { knowledgeContext } from '../../app/.server/catalog/knowledge-context';
import * as rankModule from '../../app/.server/catalog/rank';
import { closeDb, getDb } from '../../app/.server/db/client';
import { tenants } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { resetDb } from '../http/harness';
import { memberOf } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(() => vi.restoreAllMocks());

/** 身份打通数据源，加一位分析师 */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  return { ...s, analyst };
}

/** 发布订单金额合计（依赖字段 order.amount）并挂别名「销售额」：别名是指标自己的检索词，
 *  不含「金额 / 订单」这类字段实付金额条目的命中词，检索命中指标时依赖的字段只在多跳段里出现 */
async function publishOrderAmount(s: { acme: string; author: CurrentMember; reviewer: CurrentMember }) {
  await createDefinition(s.author, 'metric', 'order_amount', 'base: order\nmeasure: { agg: sum, field: order.amount }\n');
  await publishDefinition(s.reviewer, 'metric', 'order_amount', 1);
  await addAlias(s.author, { targetId: 'metric:order_amount', alias: '销售额' });
}

describe('知识上下文公共模块', () => {
  it('按操作者与原话一次给出：可见目录、检索结果与回退标记、judgeAmbiguity 的原始歧义判定、实体条目的业务说明', async () => {
    const { author, analyst } = await setup();
    await saveBusinessNote(author, { targetId: 'entity:order', note: '已支付（已付款）订单 = status 为 paid、shipped、completed' });
    const ctx = await knowledgeContext(analyst, '渠道');

    // 目录按成员权限裁剪（visibleCatalog）：标准模型的字段条目在
    expect(ctx.catalog.entries.some(e => e.id === 'field:order.channel')).toBe(true);
    // 检索与助手 / 起草同一条路：两个同名字段都命中，不是回退
    expect(ctx.ranked.map(r => r.entry.id)).toEqual(expect.arrayContaining(['field:order.channel', 'field:consent.channel']));
    expect(ctx.fallback).toBe(false);
    // 歧义判定是 judgeAmbiguity 的原始结果：词与候选标识都在，回退怎么处理由调用方决定
    expect(ctx.ambiguity.ambiguous).toBe(true);
    const group = ctx.ambiguity.groups.find(g => g.term === '渠道');
    expect([...group!.candidates].sort()).toEqual(['field:consent.channel', 'field:order.channel']);
    // 实体业务说明（#1569）：实体条目 id → 说明；只有实体条目带（指标、标签的说明现在不带出，扩大范围在工作台接入那张票）
    expect(ctx.notes.get('entity:order')).toBe('已支付（已付款）订单 = status 为 paid、shipped、completed');
    expect([...ctx.notes.keys()].every(id => id.startsWith('entity:'))).toBe(true);
  });

  it('capabilities: false：去掉能力条目、截到 limit 再给结果（起草的顺序，判歧义用的就是这份）；不传时能力条目照常占名额', async () => {
    const { analyst } = await setup();
    const without = await knowledgeContext(analyst, '订单', { limit: 3, capabilities: false });
    expect(without.ranked.every(r => !r.entry.id.startsWith('capability:'))).toBe(true);
    expect(without.ranked.length).toBeLessThanOrEqual(3);
    // 截到 limit 是截前 limit 名：结果是大 limit 那份的前缀
    const full = await knowledgeContext(analyst, '订单', { limit: 20, capabilities: false });
    expect(full.ranked.length).toBeGreaterThan(3);
    expect(without.ranked.map(r => r.entry.id)).toEqual(full.ranked.slice(0, 3).map(r => r.entry.id));
    // 不传 capabilities（助手的用法，limit 默认 20）：能力条目照常在结果里
    const plain = await knowledgeContext(analyst, '指标');
    expect(plain.ranked.some(r => r.entry.id === 'capability:metric-dsl')).toBe(true);
  });

  it('不传 chain 时多跳段是空的（起草、工作台不变）；ranked 与 ambiguity 和传 chain: true 时相同', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishOrderAmount({ acme, author, reviewer });
    const plain = await knowledgeContext(analyst, '销售额');
    expect(plain.chain).toEqual({ text: '', entries: [], dropped: [] });
    const withChain = await knowledgeContext(analyst, '销售额', { chain: true });
    expect(plain.ranked).toEqual(withChain.ranked);
    expect(plain.ambiguity).toEqual(withChain.ambiguity);
  });

  it('chain: true：命中带依赖的已发布指标时，多跳段给出它依赖的字段条目——不含 ranked 里的 id、via 指向起点，也不参与歧义判定', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishOrderAmount({ acme, author, reviewer });
    const ctx = await knowledgeContext(analyst, '销售额', { chain: true });
    // 检索命中指标本身（别名一路），依赖的字段不因为这次检索进 ranked
    const rankedIds = new Set(ctx.ranked.map(r => r.entry.id));
    expect(rankedIds.has('metric:order_amount')).toBe(true);
    expect(rankedIds.has('field:order.amount')).toBe(false);
    // 多跳段沿定义依赖展开：字段条目只在段里，来路是起点指标（第一跳），并且段里没有 ranked 已有的条目
    expect(ctx.chain.entries.map(e => e.entry.id)).toEqual(['field:order.amount']);
    expect(ctx.chain.entries[0]).toMatchObject({ via: 'metric:order_amount', edge: 'dependency', depth: 1, start: 'metric:order_amount' });
    expect(ctx.chain.text).toContain('chain:');
    expect(ctx.chain.text).toContain('id: field:order.amount');
  });

  /** 两个窗口字段不同的已发布指标、别名都是「进账」（检索判成歧义，#1666 的多跳收窄用）：两支共享 measure 的字段依赖
   *  field:order.amount，各自另有一个自己的窗口字段；换个别名词，别和别的用例撞 */
  async function publishIncomeAmbiguity(s: { acme: string; author: CurrentMember; reviewer: CurrentMember }) {
    const windowed = (field: string) => `base: order\nmeasure: { agg: sum, field: order.amount }\nwindow: { field: ${field}, days: 30 }\n`;
    for (const [key, field] of [['income_created', 'created_at'], ['income_paid', 'paid_at']] as const) {
      await createDefinition(s.author, 'metric', key, windowed(field));
      await publishDefinition(s.reviewer, 'metric', key, 1);
      await addAlias(s.author, { targetId: `metric:${key}`, alias: '进账' });
    }
  }

  it('chosen 传成员点选的口径（#1666）：从没被选中的候选出发的那几支不进多跳段，选中的那支照常展开；不传 chosen 不过滤', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishIncomeAmbiguity({ acme, author, reviewer });
    const before = await knowledgeContext(analyst, '按月看进账', { chain: true });
    // 前提：这个词本就歧义，两个候选都是多跳起点（查询只有别名一个业务词，前 5 个起点装得下）
    expect(before.ambiguity.ambiguous).toBe(true);
    expect(new Set(before.chain.entries.map(e => e.start))).toEqual(new Set(['metric:income_created', 'metric:income_paid']));
    // 挑名次靠后的候选做选中项：不先滤起点就展开的话，共享依赖会被名次靠前的落选候选占走（visited 先到先得），这条用例就是钉住先滤后展开
    const order = before.ranked.map(r => r.entry.id);
    const chosen = order.indexOf('metric:income_paid') > order.indexOf('metric:income_created') ? 'metric:income_paid' : 'metric:income_created';
    const dropped = chosen === 'metric:income_paid' ? 'metric:income_created' : 'metric:income_paid';

    const after = await knowledgeContext(analyst, '按月看进账', { chain: true, chosen: [chosen] });
    // 落选候选不当起点：它的支整个不出现，选中的那支照常展开
    expect(after.chain.entries.every(e => e.start !== dropped)).toBe(true);
    expect(after.chain.entries.some(e => e.start === chosen)).toBe(true);
    // 两支共享的依赖（不在 ranked 里）落在选中那支下面：过滤发生在展开之前，依赖没有被落选候选占走
    expect(after.ranked.every(r => r.entry.id !== 'field:order.amount')).toBe(true);
    expect(after.chain.entries.find(e => e.entry.id === 'field:order.amount')).toMatchObject({ via: chosen, edge: 'dependency', depth: 1, start: chosen });
    expect(after.chain.text).toContain('chain:');
  });

  it('不传 chosen（或传空数组）时点选前的多跳段原样保留：两支起点都在，与改前逐字相同（#1666）', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishIncomeAmbiguity({ acme, author, reviewer });
    const before = await knowledgeContext(analyst, '按月看进账', { chain: true });
    expect(before.ambiguity.ambiguous).toBe(true); // 前提：这次检索本就歧义，没点选时谁也不去掉
    const plain = await knowledgeContext(analyst, '按月看进账', { chain: true });
    const empty = await knowledgeContext(analyst, '按月看进账', { chain: true, chosen: [] });
    expect(plain.chain).toEqual(before.chain);
    expect(empty.chain).toEqual(before.chain);
    expect(new Set(plain.chain.entries.map(e => e.start))).toEqual(new Set(['metric:income_created', 'metric:income_paid']));
  });

  it('租户的 knowledge_max_hops 为 0（关闭多跳）时 chain 为空，即使传 chain: true', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishOrderAmount({ acme, author, reviewer });
    await getDb().update(tenants).set({ knowledgeMaxHops: 0 }).where(eq(tenants.id, acme));
    const ctx = await knowledgeContext(analyst, '销售额', { chain: true });
    expect(ctx.chain).toEqual({ text: '', entries: [], dropped: [] });
    expect(ctx.ranked.some(r => r.entry.id === 'metric:order_amount')).toBe(true);
  });

  it('缺必备口径：原话里的词表词在放进上下文的条目与业务说明里都没有定义时，missing 列出它；补检索补不到就是 undefined（#1614）', async () => {
    const { analyst } = await setup();
    const ctx = await knowledgeContext(analyst, '忠诚会员的订单金额', { chain: true });
    // 目录里没有任何能定义「忠诚」的条目（名称 / 别名 / 标签取值 / 业务说明），缺的词按原话里的词列出
    expect(ctx.missing).toEqual([{ term: '忠诚', reason: 'undefined' }]);
    // 定向补检索（只用缺的词、limit 10）也没有补到能定义它的条目
    expect(ctx.supplement).toEqual([]);
    // 补检索不并进 ranked（本票不改各入口的行为）
    expect(ctx.ranked.every(r => !r.entry.id.startsWith('concept:'))).toBe(true);
  });

  it('补检索补到定义：主检索（limit 1）没放进上下文的概念，用缺的词再检索一次补到——missing 不再列、supplement 有它、ranked 没有（#1614）', async () => {
    const { analyst } = await setup();
    // 概念叫「高潜会员」：原话说的是「高潜客户」，概念名称不是原话的子串，吃不到名称一路的高分，只有「高潜」这个关键词的重叠
    const { conceptId } = await saveConcept(analyst, { name: '高潜会员', definition: '复购频次上升明显的人群', relatedIds: ['entity:order'] });
    // 原话很长、limit 1：主检索只放得下一条（字段条目吃的词更多），概念进不了 ranked，按放进上下文的条目判它缺
    const ctx = await knowledgeContext(analyst, '高潜客户的订单金额合计与渠道分布', { chain: true, limit: 1 });
    expect(ctx.ranked.map(r => r.entry.id)).not.toContain(`concept:${conceptId}`);
    // 补到的词不再缺失，单独放进 supplement
    expect(ctx.missing).toEqual([]);
    expect(ctx.supplement.map(r => r.entry.id)).toContain(`concept:${conceptId}`);
  });

  it('定向补检索最多 1 次、query 只由缺的词组成；没有缺词（不含词表词或带数字条件）时不补检索（#1614）', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishOrderAmount({ acme, author, reviewer });
    // 透传不改返回值，只记录调用；rank 的第 3 个参数是 query
    const spy = vi.spyOn(rankModule, 'rank');
    await knowledgeContext(analyst, '忠诚会员的订单金额', { chain: true });
    // 主检索 1 次 + 补检索 1 次；补检索的 query 只有缺的词
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][2]).toBe('忠诚');

    // 原话不含词表词：只有主检索
    spy.mockClear();
    await knowledgeContext(analyst, '销售额', { chain: true });
    expect(spy).toHaveBeenCalledTimes(1);

    // 带数字条件（金额）：不算缺失，也只有主检索
    spy.mockClear();
    const ctx = await knowledgeContext(analyst, '订单金额超过 5000 元的忠诚会员', { chain: true });
    expect(ctx.missing).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('投影回退时缺失判定整个不做：missing 与 supplement 都是空（#1614）', async () => {
    const { analyst } = await setup();
    vi.spyOn(rankModule, 'rank').mockImplementation(() => { throw new Error('boom'); });
    const ctx = await knowledgeContext(analyst, '忠诚会员的订单金额');
    expect(ctx.fallback).toBe(true);
    expect(ctx.missing).toEqual([]);
    expect(ctx.supplement).toEqual([]);
  });
});
