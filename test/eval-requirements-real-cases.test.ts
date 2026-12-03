// test/eval-requirements-real-cases.test.ts —— 从对话采来的真实题的校验与选题（#1507，#1458 拆分 3）：
// validateRealCases 查 id（非空、不和人写题重复、真实题内不重复）、split、category、mode、status、question、notAggregated；
// pickConversationCases 默认选人写题 + 真实题·调优（--holdout 只跑留出集），--cases 的 id 只在人写题 + 调优题里找，未知 id 抛错。
// 纯函数，不连库、不调模型；real-cases.ts 不能 import conversation.ts（顶层 conversation-env 副作用），这里同样只 import 它与 conversation-cases
import { describe, expect, it } from 'vitest';
import type { PlanMode, PlanStatus } from '../app/.server/catalog/plan';
import type { ConversationCase } from '../scripts/eval-requirements/conversation-cases';
import { CONVERSATION_CASES } from '../scripts/eval-requirements/conversation-cases';
import { pickConversationCases, REAL_CASES, validateRealCases, type RealCase } from '../scripts/eval-requirements/real-cases';

/** 手写一道真实题（默认合法），字段用 overrides 换掉 */
const real = (overrides: Partial<RealCase> = {}): RealCase => ({
  id: 'x-new-case', question: '某道真实题的原话', mode: 'reuse_result', status: 'valid',
  split: 'tune', category: 'over_clarify', ...overrides,
});

describe('validateRealCases（#1507 验收标准 1）', () => {
  it('仓库里的 REAL_CASES 校验后没有错误，至少一道 tune、一道 holdout，id 不与人写题重复', () => {
    expect(validateRealCases(REAL_CASES, CONVERSATION_CASES)).toEqual([]);
    const splits = new Set(REAL_CASES.map(c => c.split));
    expect(splits.has('tune')).toBe(true);
    expect(splits.has('holdout')).toBe(true);
    expect(REAL_CASES.some(c => CONVERSATION_CASES.some(h => h.id === c.id))).toBe(false);
  });

  it('id 为空、与人写题重复、真实题内重复各自报错', () => {
    expect(validateRealCases([real({ id: '' })], CONVERSATION_CASES).join('；')).toContain('id');
    expect(validateRealCases([real({ id: CONVERSATION_CASES[0]!.id })], CONVERSATION_CASES).join('；')).toContain('重复');
    expect(validateRealCases([real(), real()], CONVERSATION_CASES).join('；')).toContain('重复');
  });

  it('split 只能是 tune / holdout，category 必须是三类信号，mode / status 必须是合法取值', () => {
    expect(validateRealCases([real({ split: 'x' as 'tune' })], CONVERSATION_CASES).join('；')).toContain('split');
    expect(validateRealCases([real({ category: 'x' as 'over_clarify' })], CONVERSATION_CASES).join('；')).toContain('category');
    expect(validateRealCases([real({ mode: 'x' as PlanMode })], CONVERSATION_CASES).join('；')).toContain('mode');
    expect(validateRealCases([real({ status: 'x' as PlanStatus })], CONVERSATION_CASES).join('；')).toContain('status');
  });

  it('question 不能是空白，notAggregated 如果有必须是字符串数组', () => {
    expect(validateRealCases([real({ question: '  ' })], CONVERSATION_CASES).join('；')).toContain('question');
    expect(validateRealCases([real({ notAggregated: 'metric:aov_365d' as unknown as string[] })], CONVERSATION_CASES).join('；')).toContain('notAggregated');
    expect(validateRealCases([real({ notAggregated: ['metric:aov_365d', 1 as unknown as string] })], CONVERSATION_CASES).join('；')).toContain('notAggregated');
  });

  it('gold 如果有必须是非空字符串数组，空数组、非字符串项各自报错（#1556）', () => {
    expect(validateRealCases([real({ gold: [] })], CONVERSATION_CASES).join('；')).toContain('gold');
    expect(validateRealCases([real({ gold: ['metric:revenue_365d', 1 as unknown as string] })], CONVERSATION_CASES).join('；')).toContain('gold');
    expect(validateRealCases([real({ gold: '' as unknown as string[] })], CONVERSATION_CASES).join('；')).toContain('gold');
    expect(validateRealCases([real({ gold: ['metric:revenue_365d'] })], CONVERSATION_CASES)).toEqual([]);
  });
});

describe('pickConversationCases（#1507 验收标准 1）', () => {
  it('默认选全部人写题（group human）加真实题·调优（group tune），不含留出', () => {
    const picked = pickConversationCases({});
    expect(picked.filter(p => p.group === 'human').map(p => p.c.id)).toEqual(CONVERSATION_CASES.map(c => c.id));
    expect(picked.filter(p => p.group === 'tune').map(p => p.c.id)).toEqual(REAL_CASES.filter(c => c.split === 'tune').map(c => c.id));
    expect(picked.some(p => p.group === 'holdout')).toBe(false);
  });

  it('holdout: true 只选留出集（group holdout），没有人写题', () => {
    const picked = pickConversationCases({ holdout: true });
    expect(picked.map(p => p.c.id)).toEqual(REAL_CASES.filter(c => c.split === 'holdout').map(c => c.id));
    expect(picked.every(p => p.group === 'holdout')).toBe(true);
  });

  it('ids 只在人写题 + 调优题里找，未知 id（包括留出题的 id）抛错', () => {
    const humanId = CONVERSATION_CASES[0]!.id;
    const tuneId = REAL_CASES.find(c => c.split === 'tune')!.id;
    const holdoutId = REAL_CASES.find(c => c.split === 'holdout')!.id;
    expect(pickConversationCases({ ids: [humanId, tuneId] }).map(p => p.c.id)).toEqual([humanId, tuneId]);
    expect(() => pickConversationCases({ ids: ['不存在'] })).toThrow('没有这些对话题：不存在');
    expect(() => pickConversationCases({ ids: [holdoutId] })).toThrow('没有这些对话题');
  });

  it('注入的真实题不合法时抛错（不走到选题）', () => {
    const human: ConversationCase[] = [];
    expect(() => pickConversationCases({ ids: ['x'] }, human, [real({ split: 'x' as 'tune' })])).toThrow('不合法');
  });
});
