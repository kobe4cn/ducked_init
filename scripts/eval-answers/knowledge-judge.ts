// scripts/eval-answers/knowledge-judge.ts —— 知识题的判定（#1598）：不连库的纯函数，好在不调模型的单元测试里直接断言。
// 建标签题（kind: 'tag'）要求计划模式是 draft_definition 且每一组期望条目里至少选中一个（组内命中任一即可，直接用
// scripts/eval-requirements/gold.ts 的 goldHit——那个文件只 import type，值导入不带副作用），缺的组全部列进 reason；
// 追问题（kind: 'ask'）按「该问 / 不该问」判定：「问了」= 计划模式是 clarify 或状态是 needs_clarification（与
// scripts/eval-requirements/score.ts 的 clarify 判法同一口径），与 shouldAsk 相等才通过。没有计划（整个为 null 或
// mode 为 null）一律不通过。除 goldHit 外类型只用 import type
import type { PlanMode, PlanStatus } from '../../app/.server/catalog/plan';
import { goldHit } from '../eval-requirements/gold';
import type { KnowledgeCase } from './knowledge-cases';

/** 一次运行里判定的输入：mode 为 null 表示没有计划 */
export interface KnowledgeTurn {
  mode: PlanMode | null;
  status: PlanStatus | null;
  selected: string[];
}

/** 判定结果：passed 为是否通过，不通过时 reason 写缺什么 / 错在哪（通过时为 null） */
export interface KnowledgeVerdict {
  passed: boolean;
  reason: string | null;
}

/** 判一道知识题（纯函数）：建标签题逐组看 selected 与该组有没有交集；追问题看「问了」与 shouldAsk 是否相等 */
export function judgeKnowledge(c: KnowledgeCase, p: KnowledgeTurn | null): KnowledgeVerdict {
  if (p === null || p.mode === null) return { passed: false, reason: '没有计划' };
  if (c.kind === 'tag') {
    if (p.mode !== 'draft_definition') return { passed: false, reason: `计划模式是 ${p.mode}，不是 draft_definition` };
    const missing = (c.groups ?? []).filter(g => !goldHit(p.selected, g));
    if (missing.length) return { passed: false, reason: `缺：${missing.map(g => g.join(' / ')).join('；')}` };
    return { passed: true, reason: null };
  }
  const asked = p.mode === 'clarify' || p.status === 'needs_clarification';
  if (asked === c.shouldAsk) return { passed: true, reason: null };
  return { passed: false, reason: c.shouldAsk ? '该问没问' : '不该问却问了' };
}
