// app/.server/assistant/no-plan.ts —— 「本轮该出计划卡却没出」的判断（#1466）：纯函数，助手循环的兜底（#1441 的退回）与
// 对话评测的 noPlan 计数（scripts/eval-requirements/conversation.ts）共用同一个口径，两边数得对齐。
// 不带「每轮最多退回一次」（!retried）——那是兜底自己的条件，留在 loop.ts；planned 由调用方给（loop 里是 !!ctx.plan、评测里是 mode 非 null）：
// 结构不合法时 validate_plan 不写 ctx.plan，只看工具名会把「试过但没出」错判成「出了」（#1467）
/** 走过这些工具的轮次本来就不以出计划卡为目的（起草 / 保存 / 填工作台），不算没出计划卡（#1441） */
export const DRAFT_TOOLS = ['validate_definition', 'save_definition_draft', 'validate_mapping', 'save_mapping_draft', 'prefill_workbench'];

/** 本轮该出计划卡却没出（#1467 补齐路径）：没拿到结构合格的计划（!planned），又没走起草 / 保存 / 填工作台，
 *  并且「检索过新条目（searched，开局从 priorPlan 预填的不算）」或看过目录 / 试过校验（toolsUsed 含 catalog_overview 或 validate_plan）任一 */
export const missedPlan = ({ toolsUsed, searched, planned }: { toolsUsed: readonly string[]; searched: boolean; planned: boolean }): boolean =>
  !planned
  && (searched || toolsUsed.includes('validate_plan') || toolsUsed.includes('catalog_overview'))
  && !DRAFT_TOOLS.some(name => toolsUsed.includes(name));
