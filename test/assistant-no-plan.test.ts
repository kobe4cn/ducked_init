// test/assistant-no-plan.test.ts —— 「本轮该出计划卡却没出」的纯函数接缝（#1466）：missedPlan 只看本轮工具名与有没有新检索过，
// 兜底（loop.ts 的退回）与对话评测的 noPlan 计数共用它，两边口径一致；不连库
import { describe, expect, it } from 'vitest';
import { DRAFT_TOOLS, missedPlan } from '../app/.server/assistant/no-plan';

describe('missedPlan：本轮该出计划卡却没出（#1466）', () => {
  it('本轮检索过条目、只调了 catalog_search：该出计划卡却没出', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search'], searched: true })).toBe(true);
    expect(missedPlan({ toolsUsed: ['catalog_search', 'catalog_expand'], searched: true })).toBe(true);
  });

  it('本轮没检索过（闲聊、或只沿用 priorPlan 预填的候选）：不算', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search'], searched: false })).toBe(false);
    expect(missedPlan({ toolsUsed: [], searched: false })).toBe(false);
  });

  it('调过 validate_plan：出了（或试过）计划卡，不算', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search', 'validate_plan'], searched: true })).toBe(false);
  });

  it('调过任一起草 / 保存 / 填工作台工具（DRAFT_TOOLS）：这类轮次不以出计划卡为目的，不算', () => {
    for (const tool of DRAFT_TOOLS) {
      expect(missedPlan({ toolsUsed: ['catalog_search', tool], searched: true })).toBe(false);
    }
    expect(DRAFT_TOOLS).toEqual(['validate_definition', 'save_definition_draft', 'validate_mapping', 'save_mapping_draft', 'prefill_workbench']);
  });
});
