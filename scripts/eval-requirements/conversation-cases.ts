// scripts/eval-requirements/conversation-cases.ts —— 按整条对话评测的题面与期望（#1439）：纯数据，不连库、不走模型。
// 这张票先放 2 道打通全流程的题（题面与 id 复用黄金集 scripts/eval-requirements/golden/ 的同名条目，检索标注也已有）；
// 补题、计分与基线在后面一张票里做，补的题把黄金集里引用 fmcg 条目的改写成黄金目录里的同类情形
import type { PlanMode, PlanStatus } from '../../app/.server/catalog/plan';

/** 一道题：question 原样发给助手，mode / status 是期望的最后一份计划的模式与 status（status 由 validate_plan 的判定给出） */
export interface ConversationCase { id: string; question: string; mode: PlanMode; status: PlanStatus }

export const CONVERSATION_CASES: ConversationCase[] = [
  // golden/gmv-alias.yaml：GMV 靠别名命中 gross_revenue_30d（按下单时间含退款的营收），目录里已有口径完全一致的指标，直接复用
  { id: 'gmv-alias', question: '近 30 天的 GMV', mode: 'reuse_result', status: 'valid' },
  // golden/revenue-ambiguous.yaml：「营收」同时命中按下单 / 支付时间、含不含退款、订单还是明细金额的几个指标，要先追问
  { id: 'revenue-ambiguous', question: '近 30 天营收是多少', mode: 'clarify', status: 'needs_clarification' },
];
