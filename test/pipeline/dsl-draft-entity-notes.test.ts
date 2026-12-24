// test/pipeline/dsl-draft-entity-notes.test.ts —— 起草提示带所属实体的业务说明（#1635，ADR-0063）的纯函数部分：definitionDraftMessages
// 的 notes 参数（实体条目 id → 说明，knowledgeContext 的 notes 由调用方经 draftSearch 透传，这里不连库）。
// 目录用 buildCatalog 手写（照 workbench-knowledge.test.ts 的做法）：订单实体（挂业务说明）、base: order 的指标与引用它的标签。
// 命中的指标（基础实体加依赖的实体）与标签（依赖的实体）条目在「与需求相关的条目」一节末尾带「## 所属实体的业务说明」小节：
// 同一实体整节只出现一次；实体条目已命中时它自己那段已写说明，不再单独带；说明与条目一起算进 SEARCH_TOKENS（6000）预算，
// 超了从尾部减条目、被减条目带进来的说明一起去掉；不传 notes 或传空 Map 时输出与原来的四参调用逐字相同
import { describe, expect, it } from 'vitest';
import { buildCatalog, estimateTokens, type Catalog, type CatalogInput } from '../../app/.server/catalog';
import type { LlmMessage } from '../../app/.server/llm';
import type { MergeMappingParam } from '../../app/.server/pipeline/merge-engine';
import { definitionDraftMessages } from '../../app/.server/pipeline/dsl/model-draft';

const SPACE = '00000000-0000-0000-0000-00000000000a';
const ENTITY_NOTE = '已支付订单 = status 为 paid、shipped、completed';
const REQ = '统计已支付订单';

const plan: MergeMappingParam = {
  mapping: 'm-order', version: 1, sourceId: 's-shop', entity: 'order', table: 'sh_trade',
  columns: [
    { name: 'order_id', type: 'string', expr: 'string(order_id)' },
    { name: 'status', type: 'string', expr: 'state' },
    { name: 'amount', type: 'decimal', expr: 'amount' },
  ],
  entityColumns: [], key: ['order_id'], latest: null,
};

/** 一个实体（order，字段 status / amount）、一个指标（paid_count）与引用它的标签（active_buyer），实体挂业务说明 */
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
      ['metric:paid_count', { aliases: ['已支付订单数'] }],
      ['tag:active_buyer', { note: '高消费人群' }],
    ]),
  },
});

/** 按 id 从目录里挑出条目当「排好的条目」（排序由调用方做，这里不管次序） */
const rankedOf = (c: Catalog, ids: string[]) => ids.map(id => c.entries.find(e => e.id === id)!);

/** 「与需求相关的条目」一节（与需求相关的条目标题与需求标题之间） */
const sectionOf = (messages: LlmMessage[] | { unavailable: string }): string =>
  (messages as LlmMessage[])[1]!.content.split('# 与需求相关的条目')[1]!.split('# 需求')[0]!;

describe('起草提示带所属实体的业务说明 definitionDraftMessages(…, notes)', () => {
  it('命中的指标与标签都依赖 order：整节末尾一个「## 所属实体的业务说明」小节，order 的说明只出现一次', () => {
    const c = buildCatalog(input());
    const ranked = rankedOf(c, ['metric:paid_count', 'tag:active_buyer']);
    const section = sectionOf(definitionDraftMessages('metric', REQ, c, ranked, new Map([['entity:order', ENTITY_NOTE]])));
    expect(section).toContain('## 所属实体的业务说明');
    expect(section).toContain(`- 实体 order 的说明: ${ENTITY_NOTE}`);
    // 指标与标签都依赖 order：按第一次出现去重，说明只写一次
    expect(section.split('实体 order 的说明')).toHaveLength(2);
  });

  it('实体条目自己已命中：它那段写了「业务说明」，不再出现「所属实体的业务说明」小节', () => {
    const c = buildCatalog(input());
    const ranked = rankedOf(c, ['entity:order', 'metric:paid_count']);
    const section = sectionOf(definitionDraftMessages('metric', REQ, c, ranked, new Map([['entity:order', ENTITY_NOTE]])));
    expect(section).not.toContain('所属实体的业务说明');
    // 实体条目自己的说明还在（knowledgeMarkdown 的「业务说明」行）
    expect(section).toContain(`- 业务说明：${ENTITY_NOTE}`);
  });

  it('不传 notes、传空 Map、传的实体没被命中：输出都与四参调用逐字相同（toEqual）', () => {
    const c = buildCatalog(input());
    const ranked = rankedOf(c, ['metric:paid_count', 'tag:active_buyer']);
    const four = definitionDraftMessages('metric', REQ, c, ranked);
    expect(sectionOf(four)).not.toContain('所属实体的业务说明');
    expect(definitionDraftMessages('metric', REQ, c, ranked, new Map())).toEqual(four);
    expect(definitionDraftMessages('metric', REQ, c, ranked, new Map([['entity:nowhere', '不在命中条目里']]))).toEqual(four);
  });

  it('预算：说明长到单独放都超 SEARCH_TOKENS 时条目整条被减掉，它带进来的说明一起去掉', () => {
    const c = buildCatalog(input());
    const ranked = rankedOf(c, ['metric:paid_count']);
    const section = sectionOf(definitionDraftMessages('metric', REQ, c, ranked, new Map([['entity:order', '很长'.repeat(5000)]])));
    expect(estimateTokens(section)).toBeLessThanOrEqual(6000);
    expect(section).not.toContain('实体 order 的说明');
    // 指标条目也被减掉了：一节回到「没有找到相关条目」
    expect(section).toContain('没有找到相关条目');
  });
});
