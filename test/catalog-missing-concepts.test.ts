// test/catalog-missing-concepts.test.ts —— 必备口径的缺失判定（ADR-0063 缺口一节，#1614）：纯函数，不连库。
// 词表认词（named 最长匹配）后按这次放进上下文的条目与实体业务说明判「有定义」：名称或别名相等（词加客户 / 会员 / 用户 / 人群也算）、
// 标签取值、实体说明包含；概念需复核或定义为空不算；模板 description / params 只是包含不算。原话给了数字条件（金额、次数、百分比、
// 前 N 名、N 天没下单）整句不判，只说时间窗口（近 30 天）不算。夹具照 catalog-ambiguity.test.ts 的业务概念一节手工造 CatalogInput
import { describe, expect, it } from 'vitest';
import { buildCatalog } from '../app/.server/catalog';
import { CONCEPT_TERMS, definedTerms, hasNumericCondition, missingReasons, missingTerms } from '../app/.server/catalog/missing-concepts';
import type { TemplateId } from '../app/.server/pipeline/templates';
import type { Concept } from '../app/.server/knowledge/concepts';

const SPACE = '00000000-0000-0000-0000-00000000000a';
const METRIC_YAML = 'base: order\nmeasure: { agg: sum, field: amount }\n';
const LIFECYCLE_YAML = 'metric: order_amount\nrules:\n  - { value: 活跃, when: { gte: 5 } }\n  - { value: 流失, when: { lte: 1 } }\ndefault: 预警\n';

const concept = (n: number, name: string, definition: string | null, needsReview = false): Concept & { needsReview: boolean } => ({
  id: `00000000-0000-4000-8000-0000000000${n}0`, conceptId: `00000000-0000-4000-8000-00000000000${n}`, tenantId: 't', name, definition, relatedIds: [], basedOn: [],
  createdByEmail: 'an@t.test', createdAt: new Date(0), retiredAt: null, retiredByEmail: null, needsReview,
});

/** 造目录（照 catalog-ambiguity.test.ts 的业务概念一节手工造 CatalogInput）：指标（别名新客）、生命周期标签（取值活跃 / 预警 / 流失，
 *  别名铁杆会员）、中文名标签（高价值扫码人群）、模板（segments 参数里有「新客/潜力」）；概念由用例给，好让「只是包含不算定义」
 *  的用例真的只有包含的条目 */
const catalogWith = (concepts: (Concept & { needsReview: boolean })[]) => buildCatalog({
  definitions: [
    { kind: 'metric', key: 'order_amount', version: 1, yaml: METRIC_YAML, spaceId: SPACE },
    { kind: 'tag', key: 'lifecycle', version: 1, yaml: LIFECYCLE_YAML, spaceId: SPACE },
    { kind: 'tag', key: '高价值扫码人群', version: 1, yaml: LIFECYCLE_YAML, spaceId: SPACE },
  ],
  knowledge: { byTarget: new Map([
    ['metric:order_amount', { aliases: ['新客'] }],
    ['tag:lifecycle', { aliases: ['铁杆会员'] }],
  ]) },
  concepts,
  templates: [{ template: 'rfm' as TemplateId, version: 1, params: { segments: [{ name: '新客/潜力' }] }, snapshot: null, spaceId: SPACE }],
});

const catalog = catalogWith([concept(2, '核心客户', '复购频次最高的客户群', true), concept(3, '沉睡会员', null)]);
/** 加上有效概念「高价值客户」的目录：给「词加客户后缀算定义」的用例 */
const withVip = catalogWith([
  concept(1, '高价值客户', '近一年累计消费金额最高的客户群'),
  concept(2, '核心客户', '复购频次最高的客户群', true),
  concept(3, '沉睡会员', null),
]);

/** 实体业务说明（#1569 的形状，判「有定义」时直接传文字） */
const NOTES = ['活跃会员 = 最近 90 天内有过下单的会员；流失会员是超过 180 天没有下单的会员'];

describe('必备口径的缺失判定（ADR-0063）', () => {
  describe('该问的（返回原话里缺的词，按出现先后）', () => {
    it('只有时间窗口没有数字条件：「近 30 天的忠诚会员」缺「忠诚」', () => {
      expect(missingTerms('近 30 天的忠诚会员', catalog.entries, NOTES)).toEqual(['忠诚']);
    });

    it('名称只是包含不算定义：只有「高价值扫码人群」这个标签时「高价值」仍缺失', () => {
      expect(missingTerms('高价值扫码人群有多少', catalog.entries, [])).toEqual(['高价值']);
    });

    it('模板的 description / params 只是包含不算定义：「潜力客户名单」缺「潜力」', () => {
      expect(missingTerms('潜力客户名单', catalog.entries, [])).toEqual(['潜力']);
    });

    it('需复核的业务概念按没有定义处理：「核心客户」缺「核心」', () => {
      expect(missingTerms('核心客户', catalog.entries, [])).toEqual(['核心']);
    });

    it('概念定义为空不算有定义：「沉睡会员」缺「沉睡」', () => {
      expect(missingTerms('沉睡会员', catalog.entries, [])).toEqual(['沉睡']);
    });

    it('多个词都缺时按原话先后各列一次：「重点老客户」缺「重点」「老客」', () => {
      expect(missingTerms('重点老客户', catalog.entries, [])).toEqual(['重点', '老客']);
    });
  });

  describe('不该问的（返回空）', () => {
    const cases: [string, string][] = [
      ['近 30 天消费满 500 元的会员', '没有词表里的词'],
      ['流失会员有多少', '标签取值「流失」'],
      ['活跃会员数', '实体业务说明含「活跃会员」'],
      ['消费前 100 名的核心客户', '前 N 名是数字条件（「核心」本来就缺，整句不判）'],
      ['30 天没下单的沉睡会员', 'N 天没是数字条件（「沉睡」本来就缺，整句不判）'],
      ['复购 3 次以上的老客', '次数是数字条件（「老客」本来就缺，整句不判）'],
      ['客单价高出平均 20% 的优质客户', '百分比是数字条件（「优质」本来就缺，整句不判）'],
      ['高价值客户画像', '有效概念「高价值客户」'],
      ['铁杆会员', '标签别名「铁杆会员」'],
      ['新客', '指标别名「新客」'],
    ];
    for (const [query, why] of cases) {
      it(`「${query}」：${why}`, () => {
        expect(missingTerms(query, withVip.entries, NOTES)).toEqual([]);
      });
    }
  });

  it('「老客户」认作「老客」，「活跃度」认作「活跃」：都按认到的词表词判定（这里不给任何条目，两个词都缺）', () => {
    expect(missingTerms('老客户的活跃度怎么样', [], [])).toEqual(['老客', '活跃']);
  });

  it('词表是 13 个词，照票里的顺序', () => {
    expect(CONCEPT_TERMS).toEqual(['忠诚', '高价值', '优质', '核心', '重点', '高潜', '潜力', '流失', '沉睡', '活跃', '新客', '老客', '铁杆']);
  });
});

describe('hasNumericCondition()', () => {
  it('金额、次数、百分比、前 N 名、N 天没都算，阿拉伯与中文数字都认', () => {
    for (const q of ['消费满 500 元的会员', '消费满两千元', '下单 5 次以上', '复购 3 单', '近 30 天 2 笔订单', '客单价高出 20% 的客户', '高出平均百分之二十的客户', '前十名', '消费前 100 名', 'top 50 客户', '30 天没下单的会员', '90天未登录', '7 天内不下单']) {
      expect(hasNumericCondition(q), q).toBe(true);
    }
  });

  it('只说时间窗口不算：「最近 7 天」「近 30 天」「过去一周」都是假', () => {
    for (const q of ['最近 7 天的会员', '近 30 天的忠诚会员', '过去一周的新增']) {
      expect(hasNumericCondition(q), q).toBe(false);
    }
  });
});

describe('definedTerms()', () => {
  it('名称相等（词本身或词加客户 / 会员 / 用户 / 人群）、标签取值、实体说明包含都算有定义', () => {
    expect(definedTerms(['高价值', '流失', '活跃', '新客', '铁杆'], withVip.entries, NOTES)).toEqual(new Set(['高价值', '流失', '活跃', '新客', '铁杆']));
  });

  it('补检索后仍缺的词给原因：定义它的条目在舍弃的链里是 budget，不在是 undefined；补到的不列', () => {
    expect(missingReasons(['忠诚', '老客'], [], [])).toEqual([
      { term: '忠诚', reason: 'undefined' }, { term: '老客', reason: 'undefined' },
    ]);
    // 定义条目存在但不在舍弃的链里（dropped 为空）：仍是 undefined
    expect(missingReasons(['忠诚'], [], [withVip.entries[0]!])).toEqual([{ term: '忠诚', reason: 'undefined' }]);
    const definer = withVip.entries.find(e => e.name === '高价值客户')!;
    expect(missingReasons(['高价值'], [], [definer])).toEqual([{ term: '高价值', reason: 'budget' }]);
    expect(missingReasons(['高价值'], [definer], [])).toEqual([]);
  });

  it('需复核与定义为空的概念不算，模板 description / params 与只包含的名称不算，没提的说明不算', () => {
    expect(definedTerms(['核心', '沉睡', '潜力', '忠诚'], catalog.entries, NOTES)).toEqual(new Set());
  });
});
