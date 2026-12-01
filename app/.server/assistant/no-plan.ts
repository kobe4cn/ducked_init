// app/.server/assistant/no-plan.ts —— 「本轮该出计划卡却没出」的判断（#1466）：纯函数，助手循环的兜底（#1441 的退回）与
// 对话评测的 noPlan 计数（scripts/eval-requirements/conversation.ts）共用同一个口径，两边数得对齐。
// 不带「每轮最多退回一次」（!retried）——那是兜底自己的条件，留在 loop.ts；也不看 ctx.plan 是否存在：plan 只由 validate_plan 写，
// 不调 validate_plan 时必然没有，判工具名就够了
/** 走过这些工具的轮次本来就不以出计划卡为目的（起草 / 保存 / 填工作台），不算没出计划卡（#1441） */
export const DRAFT_TOOLS = ['validate_definition', 'save_definition_draft', 'validate_mapping', 'save_mapping_draft', 'prefill_workbench'];

/** 本轮该出计划卡却没出：检索过新条目（searched，开局从 priorPlan 预填的不算），又没调 validate_plan、也没走起草 / 保存 / 填工作台 */
export const missedPlan = ({ toolsUsed, searched }: { toolsUsed: readonly string[]; searched: boolean }): boolean =>
  searched && !toolsUsed.includes('validate_plan') && !DRAFT_TOOLS.some(name => toolsUsed.includes(name));
