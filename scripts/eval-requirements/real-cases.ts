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

/** 初版两道示例题（#1507 验收标准 1 允许先只有 1–2 道）：题面照 CONVERSATION_CASES 的风格写，期望在评测租户（黄金目录 + seedEvalExtras 的种子）上说得通 */
export const REAL_CASES: RealCase[] = [
  // 采题信号 no_plan：成员问逐月的下单次数，模型检索了却没出计划卡、成员只好换个说法重问。目录里没有按月分组的口径
  // （order_count_365d 只给整个窗口的合计），要走工作台 SQL，与 pl3-by-city 同为 draft_query——qwen4-max 在这一档最稳，适合做调优题
  { id: 'no-plan-monthly-orders', question: '帮我看一下近一年每个月的下单次数', mode: 'draft_query', status: 'valid', split: 'tune', category: 'no_plan' },
  // 采题信号 over_clarify：成员问会员多久没下单，模型追问「沉睡按多少天算」而成员要的就是天数本身。目录里 days_since_last_order
  // （描述「距最近一次下单的天数」、别名「沉睡」）就是这个口径，期望直接复用。初版的留出示例，不进门槛
  { id: 'over-clarify-dormant-days', question: '会员多久没下单了？', mode: 'reuse_result', status: 'valid', split: 'holdout', category: 'over_clarify' },
];

/** PlanStatus 的合法取值（plan.ts 只给了类型没给常量数组，这里写一个用来校验） */
const PLAN_STATUSES: readonly PlanStatus[] = ['valid', 'needs_clarification', 'unsupported', 'invalid'];
/** 三类采题信号（#1458），与 collect.ts 的 SignalKind 同一集合 */
const SIGNAL_KINDS: readonly SignalKind[] = ['over_clarify', 'no_plan', 'assumption_corrected'];

/** 校验真实题（纯函数）：返回错误列表，空表示全部合法。查 id（非空、真实题内不重复、不和人写题重复）、split、category、mode、status、question、notAggregated */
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
