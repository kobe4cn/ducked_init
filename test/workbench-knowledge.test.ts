// test/workbench-knowledge.test.ts —— 工作台起草提示里的业务知识段（#1602，ADR-0063）的纯函数 knowledgeBlock()：不连库。
// 只收实体 / 字段 / 指标 / 标签四种条目，每条一行「类型 名称 | 表 | 说明 | 口径 | 别名」（缺的段省略），指标与标签行尾再接所属实体的说明；
// 表名只能取自传入的 silver / gold 映射（实体、字段对应 silver 表，已发布的指标 / 标签对应 gold 快照表），找不到不写表名段；
// 整段（含两行头部）超过预算从相关度最低的尾部逐条去掉，连第一条都放不下、没有可写的条目或 ranked 为空时返回空字符串（提示与没有知识段时相同）
import { describe, expect, it } from 'vitest';
import { buildCatalog, estimateTokens, type CatalogInput } from '../app/.server/catalog';
import { dataOnlyNotice } from '../app/.server/llm-prompts';
import type { MergeMappingParam } from '../app/.server/pipeline/merge-engine';
import { deriveProjection } from '../app/.server/catalog/projection';
import { rank, type Ranked } from '../app/.server/catalog/rank';
import { knowledgeBlock, MAX_KNOWLEDGE_TOKENS } from '../app/.server/workbench-knowledge';

const SPACE = '00000000-0000-0000-0000-00000000000a';
const ENTITY_NOTE = '已支付订单 = status 为 paid、shipped、completed';

const plan: MergeMappingParam = {
  mapping: 'm-order', version: 1, sourceId: 's-shop', entity: 'order', table: 'sh_trade',
  columns: [
    { name: 'order_id', type: 'string', expr: 'string(order_id)' },
    { name: 'status', type: 'string', expr: 'state' },
    { name: 'amount', type: 'decimal', expr: 'amount' },
  ],
  entityColumns: [], key: ['order_id'], latest: null,
};

/** 一个实体（order，字段 status / amount）、一个指标（paid_count）与引用它的标签（active_buyer），各挂一些业务知识 */
const input = (): CatalogInput => ({
  sources: [{ id: 's-shop', name: '商城库', kind: 'postgres' }],
  tables: [{ sourceId: 's-shop', name: 'sh_trade', view: false, columns: [{ name: 'order_id', type: 'BIGINT' }, { name: 'state', type: 'VARCHAR' }, { name: 'amount', type: 'DECIMAL' }] }],
  plans: [plan],
  definitions: [
    { kind: 'metric', key: 'paid_count', version: 1, yaml: 'base: order\nmeasure: { agg: count, field: order_id }\ndescription: 已支付订单数\n', spaceId: SPACE },
    { kind: 'tag', key: 'active_buyer', version: 1, yaml: 'metric: paid_count\nrules:\n  - { value: high, when: { gte: 10 } }\ndefault: low\n', spaceId: SPACE },
  ],
  notes: new Map([['order.status', '订单状态，paid 为已支付']]),
  knowledge: {
    byTarget: new Map([
      ['entity:order', { note: ENTITY_NOTE, aliases: ['交易单'] }],
      ['field:order.status', { note: '本租户按状态过滤', aliases: ['单据状态'] }],
      ['metric:paid_count', { aliases: ['已支付订单数'], claims: [{ type: 'currency', value: 'CNY' }] }],
      ['tag:active_buyer', { note: '高消费人群' }],
    ]),
  },
});

describe('工作台起草的业务知识段 knowledgeBlock()', () => {
  it('四种条目各一行：类型与名称、表、说明、口径、别名，缺的段省略；实体说明已由实体行写过时指标与标签行不再带；头部是引导语加 dataOnlyNotice', () => {
    const c = buildCatalog(input());
    const entry = (id: string) => c.entries.find(e => e.id === id)!;
    const ranked: Ranked[] = ['entity:order', 'field:order.status', 'metric:paid_count', 'tag:active_buyer']
      .map(id => ({ entry: entry(id), score: 1, reasons: [] }));
    const tables = { silver: new Map([['order', 'lake.silver."order"']]), gold: new Map([['metric:paid_count', 'lake.gold."metric__t1"']]) };
    const lines = knowledgeBlock({ catalog: c, ranked, notes: new Map([['entity:order', ENTITY_NOTE]]) }, tables).split('\n');
    expect(lines[0]).toContain('业务知识');
    expect(lines[0]).toContain('不要编造表名');
    expect(lines[1]).toBe(dataOnlyNotice('这一节的业务知识', '业务说明、口径声明、别名、实体说明'));
    // 实体：自己的说明与别名；字段的表取所属实体的 silver 表，说明合并实体字段说明（note）与业务知识里的说明
    expect(lines).toContain(`- 实体 order | 表 lake.silver."order" | 说明: ${ENTITY_NOTE} | 别名: 交易单`);
    expect(lines).toContain('- 字段 order.status | 表 lake.silver."order" | 说明: 订单状态，paid 为已支付；本租户按状态过滤 | 别名: 单据状态');
    // 指标：description 不当说明用，口径是系统口径（count → 个数）接成员声明的口径，表取 gold 映射；
    // 基础实体 order 的说明已由排在前面的实体行写过，指标行不再带
    expect(lines).toContain('- 指标 paid_count | 表 lake.gold."metric__t1" | 口径: 单位：个数；币种：人民币 | 别名: 已支付订单数');
    // 标签：gold 映射里没有它 → 不写表名段，只有说明与系统口径（单位不适用）；同样不再带实体说明
    expect(lines).toContain('- 标签 active_buyer | 说明: 高消费人群 | 口径: 单位：不适用');
    expect(lines.slice(2).every(l => l.startsWith('- '))).toBe(true);
    // 同一实体的说明整段只出现一次
    expect(lines.join('\n').split(ENTITY_NOTE)).toHaveLength(2);
  });

  it('指标排在实体前面：实体说明跟着指标行走，后面的实体行省掉说明段，整段仍只出现一次', () => {
    const c = buildCatalog(input());
    const entry = (id: string) => c.entries.find(e => e.id === id)!;
    const ranked: Ranked[] = ['metric:paid_count', 'entity:order']
      .map(id => ({ entry: entry(id), score: 1, reasons: [] }));
    const tables = { silver: new Map([['order', 'lake.silver."order"']]), gold: new Map([['metric:paid_count', 'lake.gold."metric__t1"']]) };
    const block = knowledgeBlock({ catalog: c, ranked, notes: new Map([['entity:order', ENTITY_NOTE]]) }, tables);
    expect(block.split('\n').slice(2)).toEqual([
      `- 指标 paid_count | 表 lake.gold."metric__t1" | 口径: 单位：个数；币种：人民币 | 别名: 已支付订单数 | 实体 order 的说明: ${ENTITY_NOTE}`,
      '- 实体 order | 表 lake.silver."order" | 别名: 交易单',
    ]);
    expect(block.split(ENTITY_NOTE)).toHaveLength(2);
  });

  it('表名只取自传入的映射：silver / gold 里没有的条目不写表名段；没有任何说明、口径、别名或实体说明的条目不占行；别的种类不收', () => {
    const c = buildCatalog(input());
    const entry = (id: string) => c.entries.find(e => e.id === id)!;
    const ranked: Ranked[] = [
      'metric:paid_count', 'tag:active_buyer', 'field:order.amount', 'table:商城库/sh_trade', 'source:商城库',
    ].map(id => ({ entry: entry(id), score: 1, reasons: [] }));
    // 映射是空的：谁都不写表名段；amount 字段没有任何业务知识 → 不占行；源表与数据源条目不是这四种 → 不收
    const block = knowledgeBlock({ catalog: c, ranked, notes: new Map() }, { silver: new Map(), gold: new Map() });
    expect(block.split('\n')).toEqual([
      block.split('\n')[0],
      block.split('\n')[1],
      '- 指标 paid_count | 口径: 单位：个数；币种：人民币 | 别名: 已支付订单数',
      '- 标签 active_buyer | 说明: 高消费人群 | 口径: 单位：不适用',
    ]);
    expect(block).not.toContain('lake.');
    // 有表但条目没有别的可写时也不占行：amount 没进任何一行
    expect(block).not.toContain('amount');
  });

  it('同一实体的说明整段只出现一次：第二个同基础实体的指标行不再带', () => {
    const withSecond = input();
    withSecond.definitions!.push({ kind: 'metric', key: 'paid_amount', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\n', spaceId: SPACE });
    withSecond.knowledge = { byTarget: new Map([...withSecond.knowledge!.byTarget, ['metric:paid_amount', { claims: [{ type: 'currency', value: 'CNY' }] }]]) };
    const c = buildCatalog(withSecond);
    const entry = (id: string) => c.entries.find(e => e.id === id)!;
    const ranked: Ranked[] = ['metric:paid_count', 'metric:paid_amount'].map(id => ({ entry: entry(id), score: 1, reasons: [] }));
    const block = knowledgeBlock({ catalog: c, ranked, notes: new Map([['entity:order', ENTITY_NOTE]]) },
      { silver: new Map(), gold: new Map() });
    expect(block).toContain(`- 指标 paid_count | 口径: 单位：个数；币种：人民币 | 别名: 已支付订单数 | 实体 order 的说明: ${ENTITY_NOTE}`);
    expect(block).toContain('- 指标 paid_amount | 口径: 币种：人民币');
    expect(block.split(`实体 order 的说明: ${ENTITY_NOTE}`)).toHaveLength(2); // 第二行没有再带
  });

  it('整段超过预算从尾部逐条删（相关度最低的先去掉），头部仍在；连第一条都放不下或 ranked 为空时返回空', () => {
    const c = buildCatalog(input());
    const entry = (id: string) => c.entries.find(e => e.id === id)!;
    const ranked: Ranked[] = ['entity:order', 'field:order.status', 'metric:paid_count', 'tag:active_buyer']
      .map(id => ({ entry: entry(id), score: 1, reasons: [] }));
    const tables = { silver: new Map([['order', 'lake.silver."order"']]), gold: new Map([['metric:paid_count', 'lake.gold."metric__t1"']]) };
    const ctx = { catalog: c, ranked, notes: new Map([['entity:order', ENTITY_NOTE]]) };
    const full = knowledgeBlock(ctx, tables);
    expect(estimateTokens(full)).toBeLessThanOrEqual(MAX_KNOWLEDGE_TOKENS);

    // 预算卡在整段与第一条之间：尾部条目被去掉，头部与前面的条目仍在，且预算满足
    const lines = full.split('\n');
    const budget = estimateTokens(lines.slice(0, 3).join('\n')) + 10;
    const cut = knowledgeBlock(ctx, tables, budget);
    expect(estimateTokens(cut)).toBeLessThanOrEqual(budget);
    const cutLines = cut.split('\n');
    expect(cutLines[0]).toBe(lines[0]);
    expect(cutLines[1]).toBe(lines[1]);
    expect(cutLines).toContain(lines[2]!);
    expect(cutLines.length).toBeLessThan(lines.length);
    // 被去掉的条目（按 ranked 的最后一条）不在段里
    expect(cutLines.at(-1)).not.toBe(lines.at(-1));

    // 连第一条都放不下：返回空（提示与没有知识段时相同）
    expect(knowledgeBlock(ctx, tables, 20)).toBe('');
    expect(knowledgeBlock({ catalog: c, ranked: [], notes: new Map() }, tables)).toBe('');
  });

  it('检索出的候选直接可用：rank() 按「已支付订单数」检出挂了这个别名的指标与说明里提到已支付的实体', () => {
    const c = buildCatalog(input());
    const ranked = rank(deriveProjection(c, 'full'), c, '已支付订单数');
    expect(ranked.map(r => r.entry.id)).toEqual(expect.arrayContaining(['metric:paid_count', 'entity:order']));
    const block = knowledgeBlock({ catalog: c, ranked, notes: new Map([['entity:order', ENTITY_NOTE]]) },
      { silver: new Map([['order', 'lake.silver."order"']]), gold: new Map() });
    // 别名精确命中的指标排在实体前面：实体说明跟着指标行走，实体行省掉说明段，整段只出现一次
    expect(block).toContain(`- 指标 paid_count | 口径: 单位：个数；币种：人民币 | 别名: 已支付订单数 | 实体 order 的说明: ${ENTITY_NOTE}`);
    expect(block).toContain('- 实体 order | 表 lake.silver."order" | 别名: 交易单');
    expect(block.split(ENTITY_NOTE)).toHaveLength(2);
  });
});
