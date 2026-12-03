// scripts/eval-requirements/real-cases.ts —— 从测试租户对话采来、人工标注后的真实评测题（#1507，#1458 拆分 3）：
// 候选由 #1505 的 pnpm eval:collect 按 #1458 的三类信号采出，agent 拟期望、人逐条确认后写进本文件（规则见
// docs/test-plans/requirements-eval-baseline.md「人工标注后转成评测题」）。每题带 split（tune 进默认题集、holdout 只在 --holdout 时跑）
// 与 category（采题信号三类之一，留出集按它分层抽 30%）。
// 留出集规则（#1458 留出决定）：留出集只用来检验泛化，不得据其结果改提示词或判定逻辑；分数在评测输出与基线里单列、
// 不进 Sandcastle 门槛（compareBaseline 只看人写题与调优集）；新题攒满 20 道换一批留出。
// 纯数据 + 纯函数，不连库、不调模型。不能 import conversation.ts：它顶层 import conversation-env.ts（会把连接切到测试库），
// 值导入会把副作用带进来（collect.ts / baseline.ts 同样的坑），要拿它的类型用 import type
import { PLAN_MODES } from '../../app/.server/catalog/plan';
import type { PlanStatus } from '../../app/.server/catalog/plan';
import type { SignalKind } from './collect';
import { CONVERSATION_CASES, type ConversationCase } from './conversation-cases';

/** 题的分组（#1507）：human 人写题（conversation-cases.ts）、tune 真实题·调优（进默认题集与门槛）、holdout 真实题·留出（只检验） */
export type CaseGroup = 'human' | 'tune' | 'holdout';

/** 一道真实题：格式沿用对话评测的单题判定（ConversationCase），另带 split（进哪个集合）与 category（采题信号） */
export interface RealCase extends ConversationCase {
  split: 'tune' | 'holdout';
  category: SignalKind;
}

/** 初版两道示例题（#1507 验收标准 1 允许先只有 1–2 道）+ 第一批 32 道合成题（#1458）：题面照 CONVERSATION_CASES 的风格写，期望在评测租户（黄金目录 + seedEvalExtras 的种子）上说得通 */
export const REAL_CASES: RealCase[] = [
  // 采题信号 no_plan：成员问逐月的下单次数，模型检索了却没出计划卡、成员只好换个说法重问。目录里没有按月分组的口径
  // （order_count_365d 只给整个窗口的合计），要走工作台 SQL，与 pl3-by-city 同为 draft_query——qwen4-max 在这一档最稳，适合做调优题
  { id: 'no-plan-monthly-orders', question: '帮我看一下近一年每个月的下单次数', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:order.created_at', 'metric:order_count_365d'] },
  // 采题信号 over_clarify：成员问会员多久没下单，模型追问「沉睡按多少天算」而成员要的就是天数本身。目录里 days_since_last_order
  // （描述「距最近一次下单的天数」、别名「沉睡」）就是这个口径，期望直接复用。初版的留出示例，不进门槛
  { id: 'over-clarify-dormant-days', question: '会员多久没下单了？', mode: 'reuse_result', status: 'valid', split: 'holdout', category: 'over_clarify', gold: ['metric:days_since_last_order'] },
  // ── 第一批合成题（#1458）：没有线上业务同事的真实提问，按快消 / 零售会员运营的常见问法造题、人确认后入库。期望模式按
  //    plan-modes.ts 的标注规则与同类人写题 / 黄金集对齐；只用评测租户已映射的消费者、订单、行为事件三个实体。
  //    留出约三分之一、三类信号分层抽。新题凑满 20 道再换一批留出（文件头的规则）
  // over_clarify：口径已经说清楚，或目录里有现成条目，不该再追问
  { id: 'oc-last-order-days', question: '每个会员最近一次下单距今多少天', mode: 'reuse_result', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['metric:days_since_last_order'] },
  { id: 'oc-paid-revenue-30d', question: '近 30 天按支付时间算的营收，不含退款', mode: 'reuse_result', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['metric:revenue_paid_30d'] },
  { id: 'oc-login-30d', question: '近 30 天每个会员登录了几次', mode: 'reuse_result', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['metric:login_count_30d'] },
  { id: 'oc-view-30d', question: '近 30 天每个会员的浏览次数', mode: 'reuse_result', status: 'valid', split: 'holdout', category: 'over_clarify', gold: ['metric:view_count_30d'] },
  { id: 'oc-aov-per-order', question: '近一年每个会员平均每笔订单花多少钱', mode: 'reuse_result', status: 'valid', split: 'holdout', category: 'over_clarify', gold: ['metric:aov_365d'] },
  { id: 'oc-spend-1000-30d', question: '近 30 天消费满 1000 元的会员有哪些', mode: 'reuse_result', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['tag:high_spender', 'metric:revenue_30d'] },
  { id: 'oc-gmv-30d-with-refund', question: '近 30 天的 GMV，退款的也算进去', mode: 'reuse_result', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['metric:gross_revenue_30d'] },
  { id: 'oc-net-spend-365d', question: '近一年扣掉退款后每个会员一共花了多少钱', mode: 'reuse_result', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['metric:revenue_365d'] },
  // 阈值给全了的标签 / 新口径：直接起草（同 churn-risk、frequent-buyer），不追问
  { id: 'oc-dormant-180-tag', question: '超过 180 天没下单的会员打个沉睡标签', mode: 'draft_definition', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['metric:days_since_last_order'] },
  { id: 'oc-frequency-tier', question: '按近 365 天下单次数分三档：12 次及以上是高频，4 到 11 次是中频，其余是低频', mode: 'draft_definition', status: 'valid', split: 'holdout', category: 'over_clarify', gold: ['metric:order_count_365d'] },
  { id: 'oc-refund-count-365d', question: '每个会员近一年退款的订单有几笔', mode: 'draft_definition', status: 'valid', split: 'tune', category: 'over_clarify', gold: ['field:order.status'] },
  // no_plan：要出计划卡的需求，容易只回文字。每组一行的汇总走工作台 SQL（#1469），每个消费者一行的新口径起草定义
  { id: 'np-monthly-new-members', question: '近一年每个月新注册的会员数', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:customer.registered_at'] },
  { id: 'np-gender-paid-amount', question: '男女会员近一年已支付订单的金额各是多少', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:customer.gender', 'field:order.amount'] },
  { id: 'np-repurchase-rate-90d', question: '近 90 天的复购率，按下单 2 次及以上的人占下过单的人算', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:order.created_at', 'field:order.customer_id'] },
  { id: 'np-top10-cities', question: '会员数最多的前 10 个城市', mode: 'draft_query', status: 'valid', split: 'holdout', category: 'no_plan', gold: ['field:customer.city'] },
  { id: 'np-order-status-mix', question: '近一年各订单状态分别有多少单', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:order.status'] },
  { id: 'np-daily-paid-orders', question: '上个月每天的支付订单数', mode: 'draft_query', status: 'valid', split: 'holdout', category: 'no_plan', gold: ['field:order.paid_at', 'field:order.status'] },
  { id: 'np-orders-3-channels', question: '近 30 天门店、小程序、天猫三个渠道各有多少订单', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:order.channel'] },
  { id: 'np-miniapp-paid-90d', question: '每个会员近 90 天在小程序下单的实付金额，只算已支付、已发货、已完成的', mode: 'draft_definition', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:order.amount', 'field:order.channel', 'field:order.status'] },
  { id: 'np-add-to-cart-30d', question: '每个会员近 30 天加购了几次', mode: 'draft_definition', status: 'valid', split: 'holdout', category: 'no_plan', gold: ['field:event.event_type'] },
  { id: 'np-no-login-90d-tag', question: '近 90 天一次都没登录过的会员，打个标签', mode: 'draft_definition', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:event.event_type', 'field:event.occurred_at'] },
  { id: 'np-max-order-365d', question: '每个会员近一年最大的一笔订单金额', mode: 'draft_definition', status: 'valid', split: 'tune', category: 'no_plan', gold: ['field:order.amount'] },
  { id: 'np-store-completed-180d', question: '每个会员近 180 天在门店已完成订单的实付金额', mode: 'draft_definition', status: 'valid', split: 'holdout', category: 'no_plan', gold: ['field:order.amount', 'field:order.channel', 'field:order.status'] },
  // assumption_corrected：模型容易自己挑一个口径当假设的说法。销售额 / 购买频次 / 活跃 / 沉睡命中多个口径或缺阈值，
  //    先追问（同「营收」追问组与黄金集的别名追问题）；预测、推荐、逐小时、没有数据的毛利与满意度，平台做不到。
  //    客单价例外（#1581）：评测租户里「客单价」只有 aov_365d 这一个候选（item_aov_365d 依赖 order_item，导入时被跳过），
  //    直接复用、把「近一年」当作未确认假设展示出来
  { id: 'ac-sales-top50-180d', question: '近半年销售额前 50 名的会员', mode: 'clarify', status: 'needs_clarification', split: 'tune', category: 'assumption_corrected' },
  { id: 'ac-aov-each-member', question: '看一下每个会员的客单价', mode: 'reuse_result', status: 'valid', unconfirmedAssumption: true, gold: ['metric:aov_365d'], split: 'tune', category: 'assumption_corrected' },
  { id: 'ac-purchase-frequency', question: '每个会员的购买频次是多少', mode: 'clarify', status: 'needs_clarification', split: 'holdout', category: 'assumption_corrected' },
  { id: 'ac-active-members-30d', question: '近 30 天的活跃会员有多少', mode: 'clarify', status: 'needs_clarification', split: 'tune', category: 'assumption_corrected' },
  { id: 'ac-dormant-members', question: '把沉睡会员拉出来', mode: 'clarify', status: 'needs_clarification', split: 'holdout', category: 'assumption_corrected' },
  // ac-churn-forecast 维持 unsupported（#1585 决定 c）：评测租户不预置分析模板（CRM_TEST_SKIP_DEFAULT_TEMPLATES），目录里没有 template:*；
  // 生产租户有 churn / clv 模板时助手会复用 template:churn 的 at_risk 并说明是估算（fmcglab 2026-12-03 实测 3/3）。与人写题 churn-forecast 一致
  { id: 'ac-churn-forecast', question: '预测下个月可能流失的会员名单', mode: 'unsupported', status: 'unsupported', split: 'tune', category: 'assumption_corrected' },
  { id: 'ac-next-product', question: '每个会员下一次最可能买什么商品', mode: 'unsupported', status: 'unsupported', split: 'holdout', category: 'assumption_corrected' },
  { id: 'ac-hourly-orders', question: '昨天每小时的下单量', mode: 'unsupported', status: 'unsupported', split: 'tune', category: 'assumption_corrected' },
  { id: 'ac-gross-margin-top20', question: '近一年毛利最高的 20 个会员', mode: 'unsupported', status: 'unsupported', split: 'tune', category: 'assumption_corrected' },
  { id: 'ac-nps-score', question: '会员的 NPS 满意度平均分是多少', mode: 'unsupported', status: 'unsupported', split: 'holdout', category: 'assumption_corrected' },
];

/** PlanStatus 的合法取值（plan.ts 只给了类型没给常量数组，这里写一个用来校验） */
const PLAN_STATUSES: readonly PlanStatus[] = ['valid', 'needs_clarification', 'unsupported', 'invalid'];
/** 三类采题信号（#1458），与 collect.ts 的 SignalKind 同一集合 */
const SIGNAL_KINDS: readonly SignalKind[] = ['over_clarify', 'no_plan', 'assumption_corrected'];

/** 校验真实题（纯函数）：返回错误列表，空表示全部合法。查 id（非空、真实题内不重复、不和人写题重复）、split、category、mode、status、question、notAggregated、gold（#1556：如果有，必须是非空字符串数组） */
export function validateRealCases(cases: RealCase[], human: ConversationCase[]): string[] {
  const errors: string[] = [];
  const humanIds = new Set(human.map(c => c.id));
  const seen = new Set<string>();
  for (const c of cases) {
    const label = c.id || '(空 id)';
    if (!c.id) errors.push('真实题的 id 不能为空');
    else if (humanIds.has(c.id)) errors.push(`真实题 ${c.id} 与人写题的 id 重复`);
    else if (seen.has(c.id)) errors.push(`真实题 ${c.id} 在 REAL_CASES 里重复出现`);
    else seen.add(c.id);
    if (c.split !== 'tune' && c.split !== 'holdout') errors.push(`真实题 ${label} 的 split 只能是 tune / holdout（实际 ${String(c.split)}）`);
    if (!SIGNAL_KINDS.includes(c.category)) errors.push(`真实题 ${label} 的 category 必须是三类信号之一（实际 ${String(c.category)}）`);
    if (!PLAN_MODES.includes(c.mode)) errors.push(`真实题 ${label} 的 mode 不在 PLAN_MODES 里（实际 ${String(c.mode)}）`);
    if (!PLAN_STATUSES.includes(c.status)) errors.push(`真实题 ${label} 的 status 不是合法取值（实际 ${String(c.status)}）`);
    if (!c.question.trim()) errors.push(`真实题 ${label} 的 question 不能是空白`);
    if (c.notAggregated !== undefined && (!Array.isArray(c.notAggregated) || c.notAggregated.some(x => typeof x !== 'string'))) {
      errors.push(`真实题 ${label} 的 notAggregated 必须是字符串数组`);
    }
    if (c.gold !== undefined && (!Array.isArray(c.gold) || !c.gold.length || c.gold.some(x => typeof x !== 'string' || !x))) {
      errors.push(`真实题 ${label} 的 gold 必须是非空字符串数组`);
    }
  }
  return errors;
}

/** 选题（纯函数）：默认 = 人写题 + 真实题·调优；holdout 只选留出集（--holdout）；ids 是 --cases= 的题号，在人写题 + 调优题里找，
 *  未知 id 抛「没有这些对话题：…」。注入的题不合法先抛错（评测跑起来才发现题写错就晚了） */
export function pickConversationCases(
  opts: { holdout?: boolean; ids?: string[] },
  human: ConversationCase[] = CONVERSATION_CASES,
  real: RealCase[] = REAL_CASES,
): { c: ConversationCase; group: CaseGroup }[] {
  const errors = validateRealCases(real, human);
  if (errors.length) throw new Error(`真实题不合法（real-cases.ts）：${errors.join('；')}`);
  const tune = real.filter(r => r.split === 'tune');
  if (opts.ids?.length) {
    const pool: { c: ConversationCase; group: CaseGroup }[] = [
      ...human.map(c => ({ c, group: 'human' as const })),
      ...tune.map(c => ({ c, group: 'tune' as const })),
    ];
    const unknown = opts.ids.filter(id => !pool.some(({ c }) => c.id === id));
    if (unknown.length) throw new Error(`没有这些对话题：${unknown.join('、')}`);
    return pool.filter(({ c }) => opts.ids!.includes(c.id));
  }
  if (opts.holdout) return real.filter(r => r.split === 'holdout').map(c => ({ c, group: 'holdout' as const }));
  return [
    ...human.map(c => ({ c, group: 'human' as const })),
    ...tune.map(c => ({ c, group: 'tune' as const })),
  ];
}
