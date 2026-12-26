// test/eval-requirements-gold.test.ts —— 对话评测的金标条目（#1556）：期望出计划的题（status 是 valid 且 mode 不是
// clarify / unsupported）都标了非空 gold，其余题（追问、做不到）都不标；每个金标 id 都在检索黄金集的固定目录里
// （expand 能找到，或等于 seedEvalExtras 加的 metric:gmv_365d），且不依赖 order_item（评测租户会跳过那些条目）；
// producedPlan / goldHit / summarizeGold 的分母口径——基础设施错误、failed、clarify、mode 为 null 的运行不进分母，
// 没有 gold 的题不进分母，按组分开计，misses 只列至少错了一次的题。
// 纯函数，不连库、不调模型；gold.ts 只 import type conversation.ts（顶层 conversation-env 副作用），这里同样不值导入它
import { describe, expect, it } from 'vitest';
import { expand } from '../app/.server/catalog';
import type { ConversationRun } from '../scripts/eval-requirements/conversation';
import { CONVERSATION_CASES } from '../scripts/eval-requirements/conversation-cases';
import { goldHit, producedPlan, summarizeGold } from '../scripts/eval-requirements/gold';
import { REAL_CASES } from '../scripts/eval-requirements/real-cases';
import type { CaseGroup } from '../scripts/eval-requirements/real-cases';
import { RETRIEVAL_CATALOG } from '../scripts/eval-requirements/retrieval-catalog';

/** 这道题期望出计划（gold 只给这些题标）：status 是 valid 且不是追问 / 做不到 */
const expectsPlan = (c: { mode: string; status: string }): boolean =>
  c.status === 'valid' && c.mode !== 'clarify' && c.mode !== 'unsupported';

describe('对话评测的金标标注（#1556 验收标准 1）', () => {
  it('人写题和真实题里，期望出计划的题都有非空 gold，其余题都没有 gold', () => {
    for (const c of [...CONVERSATION_CASES, ...REAL_CASES]) {
      if (expectsPlan(c)) {
        expect(c.gold, c.id).toBeDefined();
        expect(c.gold!.length, c.id).toBeGreaterThan(0);
        expect(c.gold!.every(g => typeof g === 'string' && g.trim()), c.id).toBe(true);
      } else {
        expect(c.gold, c.id).toBeUndefined();
      }
    }
  });

  it('每个金标 id 都在固定目录里（或等于 seedEvalExtras 的 gmv_365d），且不依赖 order_item', () => {
    for (const c of [...CONVERSATION_CASES, ...REAL_CASES]) {
      for (const id of c.gold ?? []) {
        if (id !== 'metric:gmv_365d') expect(expand(RETRIEVAL_CATALOG, id), `${c.id} ${id}`).not.toBeNull();
        expect(id.startsWith('metric:item_') || id.startsWith('field:order_item.'), `${c.id} ${id}`).toBe(false);
      }
    }
  });
});

/** 造一次运行（默认出了 reuse_result 计划、选了 revenue_365d），字段用 overrides 换掉 */
const run = (overrides: Partial<ConversationRun> = {}): ConversationRun => ({
  id: 'x', validated: true, mode: 'reuse_result', status: 'valid', retried: false, toolsUsed: [],
  unconfirmed: false, excluded: [], searched: true, issues: [], selected: ['metric:revenue_365d'],
  aggregated: [], questions: [], retryReason: null, ...overrides,
});

describe('选对条目的口径（#1556 验收标准 2）', () => {
  it('producedPlan：基础设施错误、failed、mode 为 null 或 clarify 的运行不算出了计划', () => {
    expect(producedPlan(run())).toBe(true);
    expect(producedPlan(run({ mode: 'draft_definition' }))).toBe(true);
    expect(producedPlan(run({ mode: 'draft_query' }))).toBe(true);
    expect(producedPlan(run({ infraError: 'connect timeout' }))).toBe(false);
    expect(producedPlan(run({ failed: '400 bad request' }))).toBe(false);
    expect(producedPlan(run({ mode: null }))).toBe(false);
    expect(producedPlan(run({ mode: 'clarify' }))).toBe(false);
    expect(producedPlan(run({ mode: 'unsupported' }))).toBe(false);
  });

  it('goldHit：selected 与金标有交集就算命中', () => {
    expect(goldHit(['metric:revenue_365d'], ['field:order.amount', 'metric:revenue_365d'])).toBe(true);
    expect(goldHit(['field:order.amount', 'tag:high_spender'], ['tag:high_spender'])).toBe(true);
    expect(goldHit(['metric:revenue_30d'], ['metric:revenue_365d'])).toBe(false);
    expect(goldHit([], ['metric:revenue_365d'])).toBe(false);
  });

  it('summarizeGold：分母只算有金标且出了计划的运行，按组分开计，某组分母为 0 不出这组', () => {
    const summary = summarizeGold([
      // 人写题有金标：3 次里 2 次选对（1 次选错、1 次没出计划——没出的不进分母）
      { id: 'a', group: 'human', gold: ['metric:revenue_365d'], runs: [
        run(), run({ selected: ['metric:revenue_30d'] }), run({ mode: null, selected: [] }),
      ] },
      // 没有金标的题（追问 / 做不到）不进分母
      { id: 'b', group: 'human', runs: [run(), run()] },
      // 调优题有金标但全是基础设施错误 / failed：不进分母，这组不出
      { id: 'c', group: 'tune', gold: ['field:order.amount'], runs: [
        run({ infraError: 'timeout' }), run({ failed: 'boom' }),
      ] },
      // 留出题有金标：1 次选对
      { id: 'd', group: 'holdout', gold: ['field:order.amount'], runs: [run({ selected: ['field:order.amount'] })] },
    ]);
    expect(summary.groups.human).toEqual({ runs: 2, hits: 1 });
    expect(summary.groups.tune).toBeUndefined();
    expect(summary.groups.holdout).toEqual({ runs: 1, hits: 1 });
    expect(summary.misses).toEqual([
      { id: 'a', group: 'human', misses: 1, selected: [['metric:revenue_30d']] },
    ]);
  });

  it('summarizeGold：misses 只列至少错了一次的题，同一题多次选错合并成一条、当次 selected 按次序都记', () => {
    const summary = summarizeGold([
      { id: 'a', group: 'tune' as CaseGroup, gold: ['field:order.status'], runs: [
        run({ selected: ['field:order.channel'] }),
        run({ selected: ['field:order.status'] }),
        run({ selected: ['field:order.channel', 'field:order.amount'] }),
      ] },
    ]);
    expect(summary.groups.tune).toEqual({ runs: 3, hits: 1 });
    expect(summary.misses).toEqual([
      { id: 'a', group: 'tune', misses: 2, selected: [['field:order.channel'], ['field:order.channel', 'field:order.amount']] },
    ]);
  });
});
