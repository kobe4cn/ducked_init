// test/pipeline/knowledge-context.test.ts —— 知识上下文公共模块（ADR-0063，#1601）的接缝：knowledgeContext 按操作者与原话一次给出
// 按成员权限可见的目录（visibleCatalog）、rankedSearch 的检索结果与回退标记（与助手 catalog_search / 起草 draftSearch 同一条路，ADR-0047）、
// judgeAmbiguity 的原始歧义判定（回退时怎么处理由调用方决定，ADR-0056）与实体条目的业务说明（#1569）。
// capabilities: false 时多取 CAPABILITIES.length 条、去掉能力条目、截到 limit，然后才判歧义（起草现在的顺序）。
// 多跳（#1657）：只在 opts.chain 时按租户 knowledge_max_hops 展开（expandChain，ADR-0063 多跳一节），ranked 里的条目不重复、不参与歧义判定；
// 不传 chain（起草、工作台）的调用方结果不变。
// 助手与起草改用它之后的行为不变分别由 assistant.test.ts（候选块与原话歧义）与 draft-search.test.ts（条目顺序与歧义提示）不改断言地钉住
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentMember } from '../../app/.server/auth';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { saveBusinessNote } from '../../app/.server/business-notes';
import { knowledgeContext } from '../../app/.server/catalog/knowledge-context';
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

  it('租户的 knowledge_max_hops 为 0（关闭多跳）时 chain 为空，即使传 chain: true', async () => {
    const { acme, author, reviewer, analyst } = await setup();
    await publishOrderAmount({ acme, author, reviewer });
    await getDb().update(tenants).set({ knowledgeMaxHops: 0 }).where(eq(tenants.id, acme));
    const ctx = await knowledgeContext(analyst, '销售额', { chain: true });
    expect(ctx.chain).toEqual({ text: '', entries: [], dropped: [] });
    expect(ctx.ranked.some(r => r.entry.id === 'metric:order_amount')).toBe(true);
  });
});
