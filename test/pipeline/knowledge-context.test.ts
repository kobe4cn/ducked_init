// test/pipeline/knowledge-context.test.ts —— 知识上下文公共模块（ADR-0063，#1601）的接缝：knowledgeContext 按操作者与原话一次给出
// 按成员权限可见的目录（visibleCatalog）、rankedSearch 的检索结果与回退标记（与助手 catalog_search / 起草 draftSearch 同一条路，ADR-0047）、
// judgeAmbiguity 的原始歧义判定（回退时怎么处理由调用方决定，ADR-0056）与实体条目的业务说明（#1569）。
// capabilities: false 时多取 CAPABILITIES.length 条、去掉能力条目、截到 limit，然后才判歧义（起草现在的顺序）。
// 助手与起草改用它之后的行为不变分别由 assistant.test.ts（候选块与原话歧义）与 draft-search.test.ts（条目顺序与歧义提示）不改断言地钉住
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { saveBusinessNote } from '../../app/.server/business-notes';
import { knowledgeContext } from '../../app/.server/catalog/knowledge-context';
import { closeDb } from '../../app/.server/db/client';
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
});
