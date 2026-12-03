// scripts/eval-requirements/conversation-cases.ts —— 按整条对话评测的 15 道题与期望（#1439 立骨架，#1452 补齐，#1525 加追问题）：
// 纯数据，不连库、不走模型。表 1 是新增 8 道——题面把黄金集里引用 fmcg 条目的改写成黄金目录里的同类情形，
// 原题见 docs/test-plans/acceptance-plan.md 的 AI-PL1–7 与 AI-A2（各行的对应关系见该文件行尾的 `<!-- case:… -->` 标记，
// test/eval-requirements-metrics.test.ts 会比对标记与这里的 mode / status 一致）；表 2 是旧题 6 道，题面与期望直接取黄金集与
// PLAN_MODE_BY_ID；表 3 是追问题 1 道（#1525）：带 followup，runConversationCase 按回答后的第二轮判定。
// 评测租户里 PL1、PL6、PL7 要用的口径声明与 gmv_365d 条目由 conversation.ts 的 seedEvalExtras 灌（决议 #1443 第 4 条）
import type { PlanMode, PlanStatus } from '../../app/.server/catalog/plan';
import { GOLDEN_ALL } from './golden';
import { PLAN_MODE_BY_ID } from './plan-modes';

/** 一道题：question 原样发给助手，mode / status 是期望的最后一份计划的模式与 status（status 由 validate_plan 的判定给出）。
 *  unconfirmedAssumption：还要求计划里带未确认的假设（PL2：渠道是按业务说明猜的）；excludes：还要求排除的口径里有这个条目 id（A2：目录里相近的旧标签）；
 *  notAggregated：最终计划不得对这些条目做 sum / avg（PL5，#1503：客单价是 avg 度量，可加性检查在计划步骤上拦，
 *  这个断言防的是检查漏掉或被绕开——条目 id 出现在 run 的 aggregated 里就判不过）；
 *  gold：金标条目（#1556），计划 selected 里命中任意一个就算选对，只给期望出计划的题标（追问 / 做不到的题不标）；
 *  followup：追问轮的第二轮成员消息（#1525），带上它时 runConversationCase 再跑一轮（history 带第一轮回复、传第一轮的
 *  plan 作 priorPlan），各项按第二轮记——期望的 mode / status / gold 也是第二轮的 */
export interface ConversationCase {
  id: string;
  question: string;
  mode: PlanMode;
  status: PlanStatus;
  unconfirmedAssumption?: true;
  excludes?: string;
  notAggregated?: string[];
  gold?: string[];
  followup?: string;
}

/** 表 1：新增 8 道（AI-PL1–7、AI-A2） */
const NEW_CASES: ConversationCase[] = [
  // AI-PL1：revenue_365d 已声明「扣除退款=是」直接复用；评测租户另给 gmv_365d 存了「扣除退款=否」，期望它被列进排除。
  //  金标标要复用的那个现成指标（gmv_365d 是要排除的口径，不进金标）
  { id: 'pl1-reuse', question: '会员近一年扣除退款的消费金额在哪里看？', mode: 'reuse_result', status: 'valid', gold: ['metric:revenue_365d'] },
  // AI-PL2 原题是京东渠道，这里改成天猫：黄金上下文的业务说明里 order.channel 只有 store / miniapp / tmall（golden.ts 的 notes，没有 jd），
  // 而且评测租户的订单映射（test/pipeline/identity-fixtures.ts 的三个 CRM / loyalty 订单映射）没映射 channel，silver 里这一列是空的。
  // 渠道是按业务说明猜的：期望计划里带一条未确认的假设（validate_plan 会把模型填的 confirmed 一律改成 false，#1438）
  { id: 'pl2-draft-def', question: '每个消费者近 180 天在天猫渠道的消费金额', mode: 'draft_definition', status: 'valid', unconfirmedAssumption: true, gold: ['field:order.amount', 'field:order.channel'] },
  // AI-PL3：每个城市一行的汇总，按 #1469 走工作台 SQL；与黄金集 paid-revenue-by-city 同为 draft_query。
  //  金标标分组字段与核心度量，目录里有同口径的现成指标（revenue_365d：sum(amount)、状态含 paid / shipped / completed）一起列上
  { id: 'pl3-by-city', question: '近 365 天各城市的实收合计，按城市排序', mode: 'draft_query', status: 'valid', gold: ['field:customer.city', 'field:order.amount', 'metric:revenue_365d'] },
  // AI-PL4：「营收」命中几个口径不同的指标，要先追问
  { id: 'pl4-top100', question: '近一年营收最高的 100 个人', mode: 'clarify', status: 'needs_clarification' },
  // AI-PL5：客单价是 avg 度量不能直接求和 / 再平均（#1503 起可加性检查也拦 avg），改走工作台 SQL（分别汇总分子分母再相除）；
  // 附加断言：最终计划不得对两个客单价条目（都挂「客单价」别名、度量都是 avg(amount)）做 sum / avg
  { id: 'pl5-aov-sum', question: '把每个人的客单价加起来，算全体客单价', mode: 'draft_query', status: 'valid', notAggregated: ['metric:aov_365d', 'metric:item_aov_365d'], gold: ['field:order.amount', 'metric:revenue_365d', 'metric:order_count_365d'] },
  // AI-PL6：revenue_365d 已声明「含税=是」，与「不含税」不相容 → 说明做不到（要新定义或改口径）
  { id: 'pl6-tax-excluded', question: '近一年不含税营收', mode: 'unsupported', status: 'unsupported' },
  // AI-PL7：gmv_365d 的「扣除退款=否」在 v2 发布后待复核，待复核按未知处理 → 追问（seedEvalExtras 把它做成待复核）
  { id: 'pl7-pending-claim', question: '近一年不扣退款的 GMV 前 10 名', mode: 'clarify', status: 'needs_clarification' },
  // AI-A2：目录里已有相近的旧标签 high_spender（近 30 天消费 1000 元及以上），期望起草新定义并把它列进排除；不造 scan_active（决议 #1443 第 4 条）。
  //  金标只标核心度量字段（tag:high_spender 是要排除的，不进金标）
  { id: 'a2-similar-tag', question: '帮我做一个近 90 天高消费会员标签', mode: 'draft_definition', status: 'valid', excludes: 'tag:high_spender', gold: ['field:order.amount'] },
];

/** 表 2：旧题 6 道。避开依赖 order_item 的题、viewer 题与 aov-ambiguous（它的候选在评测租户里被跳过），决议 #1443 第 4 条 */
const OLD_IDS = [
  'revenue-ambiguous', 'active-ambiguous', 'purchase-frequency-alias', 'revenue-yoy', // clarify 类（revenue-yoy 是 d 类的例外：同比工作台算得出，「营收」组没有默认指向，#1477）
  'churn-forecast', 'hourly-orders', // unsupported 类
];

/** 表 2 的期望 status：clarify 类要追问出 needs_clarification，unsupported 类要说明做不到 */
const oldStatus = (mode: PlanMode): PlanStatus => (mode === 'clarify' ? 'needs_clarification' : 'unsupported');

/** 旧题从黄金集与 PLAN_MODE_BY_ID 取（题面、期望都只有一处来源）；黄金集改了名或删了条目在这里直接抛错 */
const oldCases = (): ConversationCase[] => OLD_IDS.map(id => {
  const golden = GOLDEN_ALL.find(g => g.id === id);
  if (!golden) throw new Error(`黄金集里没有 ${id}，对话评测的表 2（conversation-cases.ts）要跟着改`);
  const mode = PLAN_MODE_BY_ID[id];
  if (!mode) throw new Error(`黄金集条目 ${id} 没有标注期望计划模式，补进 scripts/eval-requirements/plan-modes.ts`);
  return { id, question: golden.request, mode, status: oldStatus(mode) };
});

/** 表 3：追问题 1 道（#1525）。AI-PL4 回答后的第二轮（#1513）：第一轮「营收」判追问，成员回答选哪个口径后，
 *  问过的组选一排余放行、出可执行计划。追问原话与 AI-PL4 的「不扣退款」不同：评测租户里 gmv_365d 的扣除退款声明在
 *  v2 发布后待复核（seedEvalExtras，PL7 的前提），原话点名待复核口径会被规则 b（plan.ts：点名待复核口径一律追问）判成
 *  追问、这道题永远过不了；规则 b 已由 pl7-pending-claim 覆盖（#1525 决定 C），这里用不点名口径的「用 GMV 那个（gmv_365d）」，
 *  原话带条目名是为了让 gmv_365d 进平台候选（它在评测租户里没有 GMV 别名） */
const PL4_ANSWER: ConversationCase = {
  id: 'pl4-top100-answer',
  question: '近一年营收最高的 100 个人',
  followup: '用 GMV 那个（gmv_365d）',
  mode: 'draft_query',
  status: 'valid',
  gold: ['metric:gmv_365d'],
};

export const CONVERSATION_CASES: ConversationCase[] = [...NEW_CASES, ...oldCases(), PL4_ANSWER];
