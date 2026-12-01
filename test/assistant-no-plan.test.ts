// test/assistant-no-plan.test.ts —— 「本轮该出计划卡却没出」的纯函数接缝（#1466）：missedPlan 只看本轮工具名、有没有新检索过与有没有
// 拿到结构合格的计划（planned，#1467），兜底（loop.ts 的退回）与对话评测的 noPlan 计数共用它，两边口径一致；不连库
import { describe, expect, it } from 'vitest';
import { DRAFT_TOOLS, missedPlan } from '../app/.server/assistant/no-plan';

describe('missedPlan：本轮该出计划卡却没出（#1466，#1467 补齐没出的路径）', () => {
  it('本轮检索过条目、只调了 catalog_search：该出计划卡却没出', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search'], searched: true, planned: false })).toBe(true);
    expect(missedPlan({ toolsUsed: ['catalog_search', 'catalog_expand'], searched: true, planned: false })).toBe(true);
  });

  it('只调了 catalog_overview 看目录（没检索、没校验）：也算没出计划卡（#1467）', () => {
    expect(missedPlan({ toolsUsed: ['catalog_overview'], searched: false, planned: false })).toBe(true);
    expect(missedPlan({ toolsUsed: ['catalog_overview', 'catalog_overview'], searched: false, planned: false })).toBe(true);
  });

  it('调了 validate_plan 但没得到结构合格的计划（planned 为 false）：也算没出计划卡（#1467）', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search', 'validate_plan'], searched: true, planned: false })).toBe(true);
  });

  it('本轮拿到了结构合格的计划（planned 为 true）：出了计划卡，不算', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search', 'validate_plan'], searched: true, planned: true })).toBe(false);
  });

  it('没检索过、没看目录、没校验（闲聊）：不算', () => {
    expect(missedPlan({ toolsUsed: ['catalog_search'], searched: false, planned: false })).toBe(false);
    expect(missedPlan({ toolsUsed: [], searched: false, planned: false })).toBe(false);
  });

  it('调过任一起草 / 保存 / 填工作台工具（DRAFT_TOOLS）：这类轮次不以出计划卡为目的，不算', () => {
    for (const tool of DRAFT_TOOLS) {
      expect(missedPlan({ toolsUsed: ['catalog_search', tool], searched: true, planned: false })).toBe(false);
    }
    expect(DRAFT_TOOLS).toEqual(['validate_definition', 'save_definition_draft', 'validate_mapping', 'save_mapping_draft', 'prefill_workbench']);
  });
});
