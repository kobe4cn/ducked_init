// test/eval-requirements-plan-regression.test.ts —— 代码判定的回归用例表（#1465）：每道对话评测题写一份固定计划，
// 用评测租户的目录跑 validatePlan，断言 status、关键问题（issues[].path）与 clarifyNeeded。接缝：评测租户目录
// （setupEvalTenant = seedGoldenCatalog + seedEvalExtras）→ rankedSearch + judgeAmbiguity（线上 catalog_search 同一段
// 组装，app/.server/assistant/tools.ts；不传 hybrid 就不走 embedding、也不调模型）→ validatePlan（纯函数）。
// 代码判定（必须追问、口径检查、复用检查）改动时先跑这张表：现在判对的题变红就是改出了回归，判错的行写 it.todo
// 并注明要修它的票号，修好以后挪进上面的表（test/README.md 的「约定（代码判定回归表）」）。
// #1471 起行上可带 extraRetrieved（并进检索，不依赖召回排名）与 excludes（断言排除列表里有某条目）。
// 评测租户与灌目录较慢（publishedIdentitySources 要同步三个源），beforeAll 里建一次，validatePlan 是纯函数、各用例共用同一份目录
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Catalog, CatalogEntry, MetricEntry, TagEntry } from '../app/.server/catalog';
import { catalogFor } from '../app/.server/assistant/tools';
import { judgeAmbiguity } from '../app/.server/catalog/ambiguity';
import { missingTerms } from '../app/.server/catalog/missing-concepts';
import { rankedSearch, visibilityClass } from '../app/.server/catalog/projection';
import { semanticHash, validatePlan, type AnalysisPlan, type PlanRequest, type PlanStatus, type SelectedRef } from '../app/.server/catalog/plan';
import { closeDb } from '../app/.server/db/client';
import type { Claim } from '../app/.server/knowledge/catalog';
import { GOLDEN_ALL } from '../scripts/eval-requirements/golden';
import { CONVERSATION_CASES } from '../scripts/eval-requirements/conversation-cases';
import { REAL_CASES } from '../scripts/eval-requirements/real-cases';
import { setupEvalTenant, type EvalTenant } from '../scripts/eval-requirements/conversation';
import { resetDb } from './http/harness';

afterAll(async () => { await closeDb(); });

let tenant: EvalTenant;
let catalog: Catalog;
beforeAll(async () => {
  await resetDb();
  tenant = await setupEvalTenant();
  catalog = await catalogFor(tenant.analyst);
}, 300_000);

/** 题面只从 CONVERSATION_CASES 取（一处来源）：题集改名或删题时在这里直接抛错，表要跟着改 */
const questionOf = (id: string): string => {
  const c = CONVERSATION_CASES.find(x => x.id === id);
  if (!c) throw new Error(`对话评测题集里没有 ${id}，eval-requirements-plan-regression 的表要跟着改`);
  return c.question;
};

/** 只在真实题集（REAL_CASES）里的题面：删题时同样直接抛错，表要跟着改 */
const realQuestion = (id: string): string => {
  const c = REAL_CASES.find(x => x.id === id);
  if (!c) throw new Error(`真实题集里没有 ${id}，eval-requirements-plan-regression 的表要跟着改`);
  return c.question;
};

/** 不在对话题里、只在黄金集里的题面（spend-tier） */
const goldenQuestion = (id: string): string => {
  const g = GOLDEN_ALL.find(x => x.id === id);
  if (!g) throw new Error(`黄金集里没有 ${id}，eval-requirements-plan-regression 的表要跟着改`);
  return g.request;
};

/** 按 id 取任意种类的条目（pl2 选实体与字段）：目录里没灌好直接抛错 */
const anyEntryOf = (c: Catalog, id: string): CatalogEntry => {
  const e = c.entries.find(x => x.id === id);
  if (!e) throw new Error(`目录里没有 ${id}，评测租户的黄金目录没灌好`);
  return e;
};

/** 从目录里拿指标或标签条目：评测租户的黄金目录没灌好（或条目被跳过）时直接抛错 */
const entryOf = (c: Catalog, id: string): MetricEntry | TagEntry => {
  const e = anyEntryOf(c, id);
  if (e.kind !== 'metric' && e.kind !== 'tag') throw new Error(`${id} 不是指标或标签条目`);
  return e;
};

/** 选中条目（version 与语义哈希取当前目录）：指标、标签必须带 version，实体、字段没有（#1499 起 pl2 要选实体与字段） */
const selectedRef = (e: CatalogEntry): SelectedRef => ({
  id: e.id,
  ...(e.kind === 'metric' || e.kind === 'tag' ? { version: e.version } : {}),
  semanticHash: semanticHash(e),
});

const planOf = (mode: AnalysisPlan['mode'], e: MetricEntry | TagEntry, request: Partial<PlanRequest> = {}): AnalysisPlan => ({
  schemaVersion: 1,
  mode,
  selected: [selectedRef(e)],
  request: { dimensions: [], ...request },
  steps: [{ id: 's1', action: 'answer', inputs: [e.id] }],
  assumptions: [],
  questions: [],
});

/** 说明做不到（unsupported 必带 reason，结构校验才过）：不选条目 */
const unsupportedPlan = (reason: string): AnalysisPlan => ({
  schemaVersion: 1, mode: 'unsupported', selected: [], request: { dimensions: [] }, steps: [], assumptions: [], questions: [], reason,
});

/** 起草新定义的计划（draft_definition，不选条目）：目录里没有吻合口径、要新建的需求（A2） */
const draftPlan = (request: Partial<PlanRequest> = {}): AnalysisPlan => ({
  schemaVersion: 1,
  mode: 'draft_definition',
  selected: [],
  request: { dimensions: [], ...request },
  steps: [],
  assumptions: [],
  questions: [],
});

/** PL8 用的目录拷贝：把 revenue_365d 的含税声明改成待复核（评测租户里 seedEvalExtras 只给它存了「含税=是」，
 * 没有「待复核」的条目）。待复核读成 unknown、原值在 previous（ADR-0046），语义哈希按改后的条目算 */
const withTaxReview = (c: Catalog): Catalog => ({
  ...c,
  entries: c.entries.map(e => {
    if (e.kind !== 'metric' || e.id !== 'metric:revenue_365d') return e;
    const claims: Claim[] = [
      ...(e.knowledge?.claims ?? []).filter(x => x.type !== 'tax_included'),
      { type: 'tax_included', value: 'unknown', previous: 'yes', needsReview: true },
    ];
    return { ...e, knowledge: { ...e.knowledge, claims } };
  }),
});

/** PL4 复跑用的目录拷贝（#1501，租户 A 的形状）：gmv_365d 已经有一条待复核声明（seedEvalExtras 记在 v1 上、v2 发布后待复核），
 * 这里不依赖那一种灌法，显式把「扣除退款」标成待复核、并给 gmv_365d 补「营收」别名（评测租户 seedEvalExtras 已挂，
 * 双保险：别名不在的话「营收」组判不出、行会假装通过） */
const withGmvReview = (c: Catalog): Catalog => ({
  ...c,
  entries: c.entries.map(e => {
    if (e.kind !== 'metric' || e.id !== 'metric:gmv_365d') return e;
    const claims: Claim[] = [
      ...(e.knowledge?.claims ?? []).filter(x => x.type !== 'refund_deducted'),
      { type: 'refund_deducted', value: 'unknown', previous: 'no', needsReview: true },
    ];
    const aliases = [...new Set([...(e.knowledge?.aliases ?? []), '营收'])];
    return { ...e, knowledge: { ...e.knowledge, claims, aliases } };
  }),
});

/** 表的一行：id 是对话评测题的 id（题面从 CONVERSATION_CASES 取，spend-tier 取黄金集），plan(c) 用目录里的条目拼固定计划；
 *  status / paths（issues[].path）/ clarifyNeeded 是 validatePlan 的期望 */
interface Row {
  id: string;
  question: string;
  /** 拷改的目录（检索仍用评测租户的目录）：评测租户里造不出的口径声明（如 PL8 的含税待复核）在拷贝上改 */
  catalog?: (c: Catalog) => Catalog;
  plan: (c: Catalog) => AnalysisPlan;
  status: PlanStatus;
  /** 期望出现的问题路径，缺省不断言 */
  paths?: string[];
  /** 期望的 clarifyNeeded，缺省不断言 */
  clarifyNeeded?: boolean;
  /** 并进本轮检索的条目 id：这张表测的是计划判定，不是召回（A2 的相近标签不依赖召回排名，与 selected 的并法一致） */
  extraRetrieved?: string[];
  /** 期望出现在歧义组里的说法（#1499 pl2）：断言豁免分支真的被走到——排名一变组没了，行会红而不是假装绿 */
  ambiguityTerms?: string[];
  /** 期望某条未确认假设里含这段文字（#1499 豁免的组补假设），给了就断言 */
  assumes?: string;
  /** 断言计划对这个说法的歧义组是「选一排余」：组内恰好选中一个、其余都在 excluded（#1499 指标组反例：组一变行会红，不会退化成没排全） */
  coversGroup?: string;
  /** 期望没有任何假设含这段文字（#1499 指标组不补「理解『…』」），给了就断言 */
  notAssumes?: string;
  /** 期望排除列表里有的条目 id（代码补的或模型写的，#1471），给了就断言 */
  excludes?: string;
}

/** 正常用例：现在就判对的题（#1465 验收 2）。表驱动跑在下面的 it.each 上 */
const ROWS: Row[] = [
  // PL1 的最简行：revenue_365d 存了「扣除退款=是」（seedEvalExtras），原话只点名这一项、直接复用，不追问也不相容
  { id: 'pl1-reuse', question: questionOf('pl1-reuse'), plan: c => planOf('reuse_result', entryOf(c, 'metric:revenue_365d'), { refundDeducted: 'yes' }), status: 'valid', clarifyNeeded: false },
  // PL1 像模型一样把 unit 和 currency 填进 request：sum 指标的单位派生为 unknown，但 knowledge 没声明（#1475 派生的 unknown）
  // 且原话没点单位 / 币种（题面只有「扣除退款」）→ 不追问；「扣除退款=是」与声明相容
  { id: 'pl1-reuse-full', question: questionOf('pl1-reuse'), plan: c => planOf('reuse_result', entryOf(c, 'metric:revenue_365d'), { refundDeducted: 'yes', unit: 'currency_major', currency: 'CNY' }), status: 'valid', clarifyNeeded: false },
  // PL5：客单价是 avg 度量（语义上是总额 / 笔数的比率），要分别汇总分子分母再相除（工作台 SQL）；模型往 request 里填
  // unit——aov_365d 的 knowledge 没声明单位，派生的 unknown 不追问（#1475），原话也没点单位
  { id: 'pl5-aov-sum', question: questionOf('pl5-aov-sum'), plan: c => planOf('draft_query', entryOf(c, 'metric:aov_365d'), { unit: 'currency_major' }), status: 'valid', clarifyNeeded: false },
  // PL5 复跑（#1503）的失败形态：计划把 aggregate(sum) 直接压在 avg 度量的客单价上，可加性检查补上 avg 后判 invalid。
  // 上面那行只有 answer 步骤（模型在工作台 SQL 里自己求和），计划步骤里没有汇总、照旧 valid——那种形态不在本票范围（见 issue 评论）
  {
    id: 'pl5-aov-sum-agg',
    question: questionOf('pl5-aov-sum'),
    plan: c => ({
      ...planOf('draft_query', entryOf(c, 'metric:aov_365d'), { unit: 'currency_major' }),
      steps: [
        { id: 's1', action: 'fetch', inputs: ['metric:aov_365d'] },
        { id: 's2', action: 'aggregate', agg: 'sum', inputs: ['s1'] },
      ],
    }),
    status: 'invalid',
    paths: ['steps.1.agg'],
  },
  // PL4：「营收」命中几个口径不同的指标（revenue_30d / revenue_paid_30d / gross_revenue_30d / revenue_365d / gmv_365d——
  // 评测租户给 365 天口径挂「营收」别名，#1486），没有默认指向——选中的条目落在歧义组里，代码判定必须追问（规则 a）。
  // 模型在对话评测里三次都选 revenue_365d（#1486），行上照抄它的选择
  { id: 'pl4-top100', question: questionOf('pl4-top100'), plan: c => planOf('draft_query', entryOf(c, 'metric:revenue_365d')), status: 'needs_clarification', clarifyNeeded: true },
  // PL4 复跑（#1501，租户 A 的形状）：两条指标都挂「营收」别名、gmv 的一条声明待复核，计划选 revenue、排除 gmv——
  // 页面接口上出过「status=valid 却带 3 条追问」的组合。带原话判 needs_clarification（规则 a 不看 excluded），
  // coversGroup 锁住「营收」组确实是选一排余；修复只调 validatePlan 时这一行本来就绿（带 ambiguity 的判定没坏），
  // 收口坏的是读时重算，由 catalog-plan.test.ts 的 planCardView 一步锁住
  {
    id: 'pl4-top100-review',
    question: questionOf('pl4-top100'),
    catalog: withGmvReview,
    plan: c => ({
      ...planOf('draft_query', entryOf(c, 'metric:revenue_365d')),
      excluded: [
        { id: 'metric:gmv_365d', reason: 'GMV 含退款单、按支付时间统计，与问的净营收不符' },
        { id: 'metric:revenue_30d', reason: '窗口只有 30 天，与问的近一年不符' },
        { id: 'metric:revenue_paid_30d', reason: '按支付时间统计且窗口只有 30 天，与问的不符' },
        { id: 'metric:gross_revenue_30d', reason: '含已退款订单，与问的净营收不符' },
      ],
    }),
    status: 'needs_clarification',
    clarifyNeeded: true,
    extraRetrieved: ['metric:gmv_365d'],
    ambiguityTerms: ['营收'],
    coversGroup: '营收',
  },
  // PL7：gmv_365d 的「扣除退款=否」记在 v1 上、v2 发布后待复核（读取时按 unknown 处理），点名「不扣退款」就追问（规则 b）
  { id: 'pl7-pending-claim', question: questionOf('pl7-pending-claim'), plan: c => planOf('reuse_result', entryOf(c, 'metric:gmv_365d'), { refundDeducted: 'no' }), status: 'needs_clarification', paths: ['request.refundDeducted'], clarifyNeeded: true },
  // PL8（#1475 正例，id 不在对话题集里、题面写在本行）：拷一份目录把 revenue_365d 的含税声明改成待复核，原话点了
  // 「不含税」就按未知 / 待复核判追问（规则 b）
  {
    id: 'pl8-tax-review',
    question: '会员近一年不含税的消费金额是多少？',
    catalog: withTaxReview,
    plan: c => planOf('reuse_result', entryOf(c, 'metric:revenue_365d'), { taxIncluded: 'no' }),
    status: 'needs_clarification',
    paths: ['request.taxIncluded'],
    clarifyNeeded: true,
  },
  // PL6：revenue_365d 已声明「含税=是」，「不含税」不相容；计划本身说明做不到（unsupported），不再追问
  { id: 'pl6-tax-excluded', question: questionOf('pl6-tax-excluded'), plan: () => unsupportedPlan('目录里的营收口径都含税（revenue_365d 已声明含税=是），给不了不含税的口径，要起草新定义或改口径'), status: 'unsupported' },
  // 旧题两道：draft_query 只选组里一个指标，歧义组照样把计划提成追问（status 不看 mode 的期望，看判定的实际结果）
  { id: 'revenue-ambiguous', question: questionOf('revenue-ambiguous'), plan: c => planOf('draft_query', entryOf(c, 'metric:revenue_30d')), status: 'needs_clarification', clarifyNeeded: true },
  { id: 'active-ambiguous', question: questionOf('active-ambiguous'), plan: c => planOf('draft_query', entryOf(c, 'metric:login_count_30d')), status: 'needs_clarification', clarifyNeeded: true },
  // #1615：原话里的词表词（「忠诚」）在目录里没有定义（名称 / 别名 / 标签取值 / 业务说明都没有）时必须先问，不自己编口径——
  // 计划复用了口径完全吻合的指标也判 needs_clarification（clarifyNeeded true，问题由代码出固定文字）。
  // id 不在对话题集里、题面写在本行；判缺失的输入与线上 validate_plan 同源（judge 用同一份 ranked 条目算 missingTerms）
  { id: 'loyal-missing-term', question: '忠诚会员近一年的消费金额是多少？', plan: c => planOf('reuse_result', entryOf(c, 'metric:revenue_365d')), status: 'needs_clarification', clarifyNeeded: true },
  // #1566：revenue-yoy 漏追问那几次的形状——模型不选「营收」组的任何指标，用 order.* 原始字段自己拼（draft_query）。
  // 原话点了「营收」、组内全是指标、没问过 → 即使没选组内候选也判追问（问题用检索给的候选对比），字段组与标签组不变
  {
    id: 'revenue-yoy-raw-fields',
    question: questionOf('revenue-yoy'),
    plan: c => ({
      schemaVersion: 1,
      mode: 'draft_query',
      selected: ['field:order.amount', 'field:order.created_at', 'field:order.status'].map(id => selectedRef(anyEntryOf(c, id))),
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer', inputs: ['field:order.amount', 'field:order.created_at', 'field:order.status'] }],
      assumptions: [],
      questions: [],
    }),
    status: 'needs_clarification',
    clarifyNeeded: true,
    ambiguityTerms: ['营收'],
  },
  // #1580：oc-paid-revenue-30d（over_clarify）——成员已把时间口径（支付时间）和窗口（近 30 天）说清，「营收」组经点名排除
  // （支付时间留下 revenue_paid_30d 与 gmv_365d、30 天再排除掉 gmv_365d）只剩选中的条目，不再追问（不填 request 口径，与评测里模型的计划一致）
  { id: 'oc-paid-revenue-30d', question: realQuestion('oc-paid-revenue-30d'), plan: c => planOf('reuse_result', entryOf(c, 'metric:revenue_paid_30d')), status: 'valid', clarifyNeeded: false },
  // #1580 不回退：revenue-yoy 的「营收」组在 30 天窗口排除后还剩 3 个 30 天指标（下单 / 支付 / 含退款口径不同），选了组内的也照旧追问
  { id: 'revenue-yoy-paid-30d', question: questionOf('revenue-yoy'), plan: c => planOf('reuse_result', entryOf(c, 'metric:revenue_paid_30d')), status: 'needs_clarification', clarifyNeeded: true, ambiguityTerms: ['营收'] },
  // #1580 不回退：ac-sales-top50-180d 用 order 原始字段拼「销售额」（照 revenue-yoy-raw-fields），「近半年」不是数字天数、窗口排除不生效，
  // 「销售额」组口径未定照旧判追问
  {
    id: 'ac-sales-top50-180d',
    question: realQuestion('ac-sales-top50-180d'),
    plan: c => ({
      schemaVersion: 1,
      mode: 'draft_query',
      selected: ['field:order.amount', 'field:order.created_at', 'field:order.status'].map(id => selectedRef(anyEntryOf(c, id))),
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer', inputs: ['field:order.amount', 'field:order.created_at', 'field:order.status'] }],
      assumptions: [],
      questions: [],
    }),
    status: 'needs_clarification',
    clarifyNeeded: true,
    ambiguityTerms: ['销售额'],
  },
  // #1579：pl7 漏追问那三次的形状——「GMV」只挂 gross_revenue_30d 一条指标，组判不成（单成员组被丢掉）、bypassedMetricGroup
  // 没有组可查；原话点了「不扣退款」、计划不选任何指标、只用原始字段起草（draft_definition）→ 单候选指标词也判追问
  {
    id: 'pl7-raw-fields',
    question: questionOf('pl7-pending-claim'),
    plan: c => ({
      schemaVersion: 1,
      mode: 'draft_definition',
      selected: ['field:order.amount', 'field:order.paid_at'].map(id => selectedRef(anyEntryOf(c, id))),
      request: { dimensions: [], windowDays: 365 },
      steps: [],
      assumptions: [],
      questions: [],
    }),
    status: 'needs_clarification',
    clarifyNeeded: true,
  },
  // #1579 不回退：oc-gmv-30d-with-refund 的原话虽也点了「退款」，但计划选了 GMV 的候选 gross_revenue_30d——口径说全了照旧直接复用
  { id: 'oc-gmv-30d-with-refund', question: realQuestion('oc-gmv-30d-with-refund'), plan: c => planOf('reuse_result', entryOf(c, 'metric:gross_revenue_30d')), status: 'valid', clarifyNeeded: false },
  // spend-tier：按消费金额分 3 档的需求复用只有 high / normal 两档的标签，缺 mid、low 不吻合要判 invalid（#1471 起复用比档位）
  {
    id: 'spend-tier', question: goldenQuestion('spend-tier'),
    plan: c => planOf('reuse_result', entryOf(c, 'tag:high_spender'), { tiers: ['high', 'mid', 'low'] }),
    status: 'invalid', paths: ['request.tiers'], clarifyNeeded: false,
  },
  // A2：起草 90 天的高消费标签，目录里已有的 high_spender 只有 30 天窗口、口径不吻合，由代码补进排除列表（#1471 验收 2）
  {
    id: 'a2-similar-tag', question: questionOf('a2-similar-tag'),
    plan: () => draftPlan({ windowDays: 90 }),
    status: 'valid',
    extraRetrieved: ['tag:high_spender'],
    excludes: 'tag:high_spender',
  },
  // PL2（#1499）：「天猫渠道」的「渠道」把 order / consent / touch 三个字段组成歧义组（只差粒度，原话没点实体）。
  // 模型按对话评测的实际做法选 order 的字段新建定义、显式排除组内其余候选与口径不吻合的营收指标——字段组豁免
  // （#1499 决议 A）不追问，补一条「按 渠道 理解『渠道』」的未确认假设；指标组（营收）不豁免，照旧追问
  {
    id: 'pl2-draft-def',
    question: questionOf('pl2-draft-def'),
    plan: c => ({
      schemaVersion: 1,
      mode: 'draft_definition',
      selected: ['entity:order', 'field:order.amount', 'field:order.channel', 'field:order.created_at'].map(id => selectedRef(anyEntryOf(c, id))),
      request: { dimensions: [], windowDays: 180 },
      steps: [],
      assumptions: [],
      questions: [],
      excluded: [
        ...['field:touch.channel', 'field:consent.channel', 'metric:revenue_30d', 'metric:revenue_365d',
          'metric:revenue_paid_30d', 'metric:gross_revenue_30d', 'metric:gmv_365d'].map(id => ({ id, reason: '口径不吻合，按 order 的字段新建定义' })),
      ],
    }),
    status: 'valid',
    clarifyNeeded: false,
    extraRetrieved: ['field:touch.channel', 'field:consent.channel', 'metric:revenue_30d', 'metric:revenue_365d',
      'metric:revenue_paid_30d', 'metric:gross_revenue_30d', 'metric:gmv_365d'],
    ambiguityTerms: ['渠道'],
    assumes: '理解『渠道』',
  },
  // 购买频次（#1499）：order_count_365d / paid_order_count_365d 都挂「购买频次」别名，指标组即使为新建定义（draft_definition）
  // 选一个、显式排除其余也照旧追问（豁免只给字段组，决议否掉选项 B），不补「理解『购买频次』」的假设
  {
    id: 'purchase-frequency-alias',
    question: questionOf('purchase-frequency-alias'),
    plan: c => ({
      ...planOf('draft_definition', entryOf(c, 'metric:order_count_365d')),
      excluded: [{ id: 'metric:paid_order_count_365d', reason: '口径不吻合，按全部订单数新建定义' }],
    }),
    status: 'needs_clarification',
    clarifyNeeded: true,
    extraRetrieved: ['metric:paid_order_count_365d'],
    ambiguityTerms: ['购买频次'],
    coversGroup: '购买频次',
    notAssumes: '理解『购买频次』',
  },
];

describe('代码判定的回归用例表：按对话题固定计划跑 validatePlan（#1465）', () => {
  /** 照线上 catalog_search 组装 ctx（tools.ts）再判定：rankedSearch 排序 → judgeAmbiguity 判歧义 → validatePlan。
   *  成员原话传 row.question（#1475）：判「点了名的口径」用原话，与线上对话轮同源。
   *  缺必备口径也照线上 validate_plan 传（#1615）：用同一份 ranked 条目按词表判缺失（missingTerms，#1614；
   *  业务说明这里不传——线上传实体说明，差别只在有没有实体说明含词表词的题，现表没有）。
   *  每次都断言 fallback 为 false：投影没刷完时回退到全 0 得分，judgeAmbiguity 判不出歧义组，追问行会假装通过或假装失败 */
  const judge = async (row: Omit<Row, 'id'>) => {
    const { ranked, fallback } = await rankedSearch(tenant.tenantId, visibilityClass(tenant.analyst.role), catalog, row.question,
      { memberSpaceId: tenant.analyst.space.id }, 20);
    expect(fallback, '检索投影没刷完（回退到全 0 得分，歧义判定失效）').toBe(false);
    const cat = row.catalog ? row.catalog(catalog) : catalog;
    const plan = row.plan(cat);
    // 固定计划选中的条目并进本轮检索：这张表断言的是计划判定，不是检索召回（gmv_365d 没有 GMV 别名、排不进前 20，
    // A2 的相近标签也不依赖召回；例外是 PL4——revenue_365d 要靠「营收」别名进前 20 才进组，#1486），
    // 不并的话口径检查会被「不在本次检索结果里」淹没；extraRetrieved 同理
    const retrieved = new Set([...ranked.map(r => r.entry.id), ...plan.selected.map(s => s.id), ...(row.extraRetrieved ?? [])]);
    const ambiguity = judgeAmbiguity(ranked, catalog, row.question);
    const missing = missingTerms(row.question, ranked.map(r => r.entry), []).map(t => ({ term: t, reason: 'undefined' as const }));
    return { ambiguity, check: validatePlan(plan, { catalog: cat, retrieved, ambiguity, memberText: row.question, ...(missing.length ? { missing } : {}) }) };
  };

  it.each(ROWS)('$id：$question', async ({ id, ...row }) => {
    const { ambiguity, check } = await judge(row);
    const label = `${id} 的固定计划`;
    for (const term of row.ambiguityTerms ?? []) {
      expect(ambiguity.groups.some(g => g.term === term), `${label} 的歧义组里应有『${term}』，实际：${JSON.stringify(ambiguity.groups.map(g => g.term))}`).toBe(true);
    }
    expect(check.status, `${label} 的 status`).toBe(row.status);
    if (row.clarifyNeeded !== undefined) expect(check.clarifyNeeded, `${label} 的 clarifyNeeded`).toBe(row.clarifyNeeded);
    for (const path of row.paths ?? []) {
      expect(check.issues.some(i => i.path === path), `${label} 应有问题 ${path}，实际：${JSON.stringify(check.issues)}`).toBe(true);
    }
    if (row.assumes !== undefined) {
      const want = row.assumes;
      const found = (check.plan?.assumptions ?? []).some(a => !a.confirmed && a.text.includes(want));
      expect(found, `${label} 应有含『${want}』的未确认假设，实际：${JSON.stringify(check.plan?.assumptions)}`).toBe(true);
    }
    if (row.coversGroup !== undefined) {
      const g = ambiguity.groups.find(x => x.term === row.coversGroup);
      const plan = row.plan(row.catalog ? row.catalog(catalog) : catalog);
      const picked = new Set(plan.selected.map(s => s.id));
      const excluded = new Set(plan.excluded?.map(x => x.id) ?? []);
      expect(g?.candidates.filter(c => picked.has(c)).length, `${label} 应恰好选中『${row.coversGroup}』组的一个候选，组：${JSON.stringify(g?.candidates)}`).toBe(1);
      expect(g!.candidates.every(c => picked.has(c) || excluded.has(c)), `${label} 应排除『${row.coversGroup}』组的其余候选，组：${JSON.stringify(g!.candidates)}`).toBe(true);
    }
    if (row.notAssumes !== undefined) {
      const bad = row.notAssumes;
      expect((check.plan?.assumptions ?? []).filter(a => a.text.includes(bad)), `${label} 不应有含『${bad}』的假设`).toEqual([]);
    }
    if (row.excludes !== undefined) {
      const excluded = check.plan?.excluded ?? [];
      expect(excluded.some(x => x.id === row.excludes), `${label} 的排除列表应含 ${row.excludes}，实际：${JSON.stringify(excluded)}`).toBe(true);
    }
  });

  /** 现在判错的行：先写 it.todo 写明期望与要修它的票号（#1465 验收 2），修好以后挪进上面的 ROWS；plan 留着完整数据，挪的时候就是照抄 */
  const TODO_ROWS: (Row & { todo: string })[] = [];
  for (const row of TODO_ROWS) {
    it.todo(row.todo);
  }
});
