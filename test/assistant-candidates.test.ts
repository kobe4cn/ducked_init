// test/assistant-candidates.test.ts —— 助手系统提示里的平台候选块 candidateBlock()（ADR-0062）：纯函数，不连库。
// 前 5 个条目展开写（id、名称、类型、version、语义哈希、口径声明摘要），其余每个一行；整块超过预算从尾部逐个删，
// ids 与块里实际展示的条目一致；成员看不到的条目（restricted 目录裁掉 source / table）不进候选块；
// 块里展示的条目所属实体带业务说明（entity_notes: 一节，#1569），预算把这一节算进去
import { describe, expect, it } from 'vitest';
import { candidateBlock } from '../app/.server/assistant/candidates';
import { buildCatalog, estimateTokens, type CatalogInput } from '../app/.server/catalog';
import type { Concept } from '../app/.server/knowledge/concepts';
import { semanticHash } from '../app/.server/catalog/plan';
import { deriveProjection, visibleCatalog } from '../app/.server/catalog/projection';
import { rank, type Ranked } from '../app/.server/catalog/rank';

const SPACE = '00000000-0000-0000-0000-00000000000a';
const METRIC_YAML = 'base: order_item\nmeasure: { agg: sum, field: amount }\nwindow: { field: order_item.order_id -> order.created_at, days: 30 }\n';

/** n 个都挂别名「营收」的指标（同一份 YAML，口径声明相同），需要口径声明时给 knowledge claims */
function catalogOf(n: number, claims = false): ReturnType<typeof buildCatalog> {
  const input: CatalogInput = {
    sources: [{ id: 's-shop', name: '商城库', kind: 'postgres' }],
    tables: [{ sourceId: 's-shop', name: 'sh_trade', view: false, columns: [{ name: 'order_id', type: 'BIGINT' }, { name: 'amount', type: 'DECIMAL' }] }],
    definitions: Array.from({ length: n }, (_, i) => ({ kind: 'metric' as const, key: `rev_${i + 1}`, version: i % 3 + 1, yaml: METRIC_YAML, spaceId: SPACE })),
    knowledge: { byTarget: new Map(claims ? Array.from({ length: n }, (_, i) => [`metric:rev_${i + 1}`, {
      aliases: ['营收'], claims: [{ type: 'unit', value: 'currency_major' }],
    }]) : Array.from({ length: n }, (_, i) => [`metric:rev_${i + 1}`, { aliases: ['营收'] }])) },
  };
  return buildCatalog(input);
}

const rankedOf = (c: ReturnType<typeof buildCatalog>, q = '近 30 天营收', cls: 'full' | 'restricted' = 'full'): Ranked[] =>
  rank(deriveProjection(c, cls), c, q);

describe('平台候选块 candidateBlock()', () => {
  it('前 5 个展开（id、名称、类型、version、语义哈希、口径声明摘要），其余每个一行；ids 与块里展示的条目一致', () => {
    const c = catalogOf(8, true);
    const block = candidateBlock(rankedOf(c));
    const lines = block.text.split('\n');
    expect(lines[0]).toBe('candidates:');
    // 8 个指标都进候选，检索（别名「营收」）还带出派生的实体 / 字段条目
    for (const e of c.entries.filter(e => e.kind === 'metric')) expect(block.ids).toContain(e.id);
    // 逐行核对：第 i 个条目前 5 个展开（字段齐全，version 与 semanticHash 都用目录现算的值，metric / tag 另起一行口径声明），
    // 第 6 个起一行只有 id、名称与语义哈希；行与 ids 一一对应、没有多余的行
    let li = 1;
    for (const [i, id] of block.ids.entries()) {
      const e = c.entries.find(x => x.id === id)!;
      if (i < 5) {
        const version = e.kind === 'metric' || e.kind === 'tag' || e.kind === 'template' ? ` | version: ${e.version}` : '';
        expect(lines[li++]).toBe(`${i + 1}. id: ${e.id} | name: ${e.name} | kind: ${e.kind}${version} | semanticHash: ${semanticHash(e)}`);
        if (e.kind === 'metric' || e.kind === 'tag') expect(lines[li++]).toMatch(/^   claims: /);
      } else {
        expect(lines[li++]).toBe(`${i + 1}. ${e.id} | ${e.name} | ${semanticHash(e)}`);
      }
    }
    expect(li).toBe(lines.length);
    // 块里只出现 ids 里的条目
    for (const e of c.entries) expect(block.text.includes(e.id)).toBe(block.ids.includes(e.id));
  });

  it('整块超过预算从尾部逐个删到放得下，ids 只留块里实际展示的；为空或预算连第一个条目都放不下时返回空', () => {
    const c = catalogOf(20);
    const ranked = rankedOf(c);
    expect(ranked).toHaveLength(20);
    const full = candidateBlock(ranked);
    expect(full.ids).toHaveLength(20);
    expect(full.text).toContain(`20. ${full.ids.at(-1)}`);

    const budget = 200;
    const cut = candidateBlock(ranked, { budget });
    expect(cut.ids.length).toBeLessThan(20);
    expect(cut.ids.length).toBeGreaterThanOrEqual(1);
    expect(estimateTokens(cut.text)).toBeLessThanOrEqual(budget);
    // 被截掉的条目不在块里，也没进 ids；ids 与块的行一一对应（第 n 行是 ids 的第 n 个条目）
    const dropped = ranked.map(r => r.entry.id).filter(id => !cut.ids.includes(id));
    expect(dropped.length).toBeGreaterThan(0);
    for (const id of dropped) expect(cut.text).not.toContain(id);
    expect(cut.text.split('\n').filter(l => /^\d+\./.test(l))).toHaveLength(cut.ids.length);

    // 预算连第一个条目都放不下：返回空，systemPrompt 不加块
    expect(candidateBlock(ranked, { budget: 3 })).toEqual({ text: '', ids: [] });
    expect(candidateBlock([])).toEqual({ text: '', ids: [] });
  });

  it('成员看不到的条目不进候选：restricted 目录（visibleCatalog 裁掉 source / table）检索出的候选块里没有 source: / table: 行', () => {
    const full = catalogOf(3);
    expect(full.entries.some(e => e.kind === 'source' || e.kind === 'table')).toBe(true);
    const restricted = visibleCatalog(full, 'restricted');
    expect(restricted.entries.some(e => e.kind === 'source' || e.kind === 'table')).toBe(false);
    // 照 tools.ts 的做法：检索词含数据源名「商城库」时 full 一路排到 source / table，restricted 一路没有
    expect(candidateBlock(rankedOf(full, '近 30 天商城库的营收')).ids).toContain('source:商城库');
    const block = candidateBlock(rankedOf(restricted, '近 30 天商城库的营收', 'restricted'));
    expect(block.text).not.toMatch(/source:/);
    expect(block.text).not.toMatch(/table:/);
    expect(block.ids.every(id => !/^(source|table):/.test(id))).toBe(true);
    expect(block.ids.some(id => id.startsWith('metric:'))).toBe(true);
  });

  it('块里展示的条目所属实体带业务说明：entity_notes: 一节写在条目列表后（同一实体只出现一次），没传 entityNote 或没有说明时块和现在一样', () => {
    const c = catalogOf(3);
    const ranked = rankedOf(c);
    // 指标的 window 引用（order_item.order_id -> order.created_at）把 order 实体的字段带进候选
    const orderField = ranked.map(r => r.entry).find(e => e.kind === 'field' && e.entity === 'entity:order');
    expect(orderField).toBeDefined();
    const note = '已支付订单 = status 为 paid、shipped、completed';
    const block = candidateBlock(ranked, { entityNote: entity => (entity === 'entity:order' ? note : undefined) });
    expect(block.text).toContain('entity_notes:');
    expect(block.text).toContain(`- entity:order: ${note}`);
    expect(block.text.split('- entity:order:')).toHaveLength(2);

    // entity 条目取自身、和它的字段条目合成一行：手工拼一份同时展示 entity:order 与 field:order.* 的候选
    const orderEntity = c.entries.find(e => e.id === 'entity:order');
    expect(orderEntity).toBeDefined();
    const mixed: Ranked[] = [orderEntity!, orderField!].map(entry => ({ entry, score: 1, reasons: [] }));
    const mixedBlock = candidateBlock(mixed, { entityNote: entity => (entity === 'entity:order' ? note : undefined) });
    expect(mixedBlock.ids).toContain('entity:order');
    expect(mixedBlock.ids.some(id => id.startsWith('field:order.'))).toBe(true);
    expect(mixedBlock.text.split('- entity:order:')).toHaveLength(2);
    // 只有 entity:order 条目、没有它的字段时，说明照样出现（entity 条目取自身）
    const entityOnly = candidateBlock([{ entry: orderEntity!, score: 1, reasons: [] }], { entityNote: entity => (entity === 'entity:order' ? note : undefined) });
    expect(entityOnly.ids).toEqual(['entity:order']);
    expect(entityOnly.text).toContain(`- entity:order: ${note}`);

    // 没传 entityNote、传了但查不到说明时，块与现在完全一样
    const plain = candidateBlock(ranked);
    expect(plain.text).toBe(candidateBlock(ranked, { entityNote: () => undefined }).text);
    expect(plain.text).not.toContain('entity_notes:');

    // 预算把说明这一节算进去：预算恰好装下不带说明的整块时，带说明的要从尾部再删条目（估算含 entity_notes: 一节）
    const noted = candidateBlock(ranked, { budget: estimateTokens(plain.text), entityNote: entity => (entity === 'entity:order' ? note : undefined) });
    expect(noted.ids.length).toBeLessThan(plain.ids.length);
    expect(noted.text).toContain('entity_notes:');
    expect(estimateTokens(noted.text)).toBeLessThanOrEqual(estimateTokens(plain.text));
  });

  it('展开的业务概念带 kindLabel: 业务概念、definition 与 related 行（#1639）：需复核的不写定义原文，没写定义与没有关联的行不出现', () => {
    const VIP = '00000000-0000-4000-8000-000000000001';
    const ZOMBIE = '00000000-0000-4000-8000-000000000002';
    const DRAFT = '00000000-0000-4000-8000-000000000003';
    /** 一行概念（照 test/catalog.test.ts 的同名辅助：目录只用 conceptId、名称、定义、关联与需复核） */
    const concept = (over: Partial<Concept & { needsReview: boolean }>): Concept & { needsReview: boolean } => ({
      id: '00000000-0000-4000-8000-00000000000f', tenantId: 'acme', conceptId: VIP, name: '概念', definition: null,
      relatedIds: [], basedOn: [], createdByEmail: 'an@acme.com', createdAt: new Date(0), retiredAt: null, retiredByEmail: null,
      needsReview: false, ...over,
    });
    const c = buildCatalog({
      sources: [{ id: 's-shop', name: '商城库', kind: 'postgres' }],
      tables: [{ sourceId: 's-shop', name: 'sh_trade', view: false, columns: [{ name: 'order_id', type: 'BIGINT' }] }],
      concepts: [
        concept({ conceptId: VIP, name: '高价值客户', definition: '近一年消费最多的客户', relatedIds: ['table:商城库/sh_trade'] }),
        concept({ conceptId: ZOMBIE, name: '僵尸单', definition: '长期未支付的单', needsReview: true }),
        concept({ conceptId: DRAFT, name: '未定义概念', definition: null }),
      ],
    });
    const entries = [`concept:${VIP}`, `concept:${ZOMBIE}`, `concept:${DRAFT}`].map(id => {
      const e = c.entries.find(x => x.id === id);
      if (!e || e.kind !== 'concept') throw new Error(`${id} 不在目录里`);
      return e;
    });
    const lines = candidateBlock(entries.map(entry => ({ entry, score: 1, reasons: [] }))).text.split('\n');
    // 种类中文名在首行 kind: 之后；definition / related 行前导三个空格（照 claims:）
    expect(lines[1]).toBe(`1. id: concept:${VIP} | name: 高价值客户 | kind: concept | kindLabel: 业务概念 | semanticHash: ${semanticHash(entries[0])}`);
    expect(lines[2]).toBe('   definition: 近一年消费最多的客户');
    expect(lines[3]).toBe('   related: table:商城库/sh_trade');
    // 需复核：不把旧定义当有效定义给模型
    expect(lines[4]).toBe(`2. id: concept:${ZOMBIE} | name: 僵尸单 | kind: concept | kindLabel: 业务概念 | semanticHash: ${semanticHash(entries[1])}`);
    expect(lines[5]).toBe('   definition: 需复核，不作为有效定义');
    expect(lines[5]).not.toContain('长期未支付的单');
    // 没写定义不加 definition 行，没有关联不加 related 行
    expect(lines[6]).toBe(`3. id: concept:${DRAFT} | name: 未定义概念 | kind: concept | kindLabel: 业务概念 | semanticHash: ${semanticHash(entries[2])}`);
    expect(lines).toHaveLength(7);
  });
});
