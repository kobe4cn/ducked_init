// test/eval-requirements-baseline.test.ts —— 对话评测基线的纯函数（#1453，决议 #1429 第 5、6 条，#1436 的 knownFailing）：
// toBaseline 把一个模型的汇总写成基线（runs 取 runs 数组长度、passed 是 3 次里过 2 次、knownFailing 从上一份基线原样保留），
// compareBaseline 判退步与多余追问的增加（knownFailing 的题不参与，基线没有的新题不算退步）。
// 只 import baseline.ts，不放进 eval-requirements-conversation.test.ts：那个文件顶层 beforeAll 要建评测租户，纯函数用例不想白等
import { describe, expect, it } from 'vitest';
import type { CaseSignals, ConversationRun, ModelSummary } from '../scripts/eval-requirements/conversation';
import { compareBaseline, toBaseline, type Baseline } from '../scripts/eval-requirements/baseline';
import { planPromptVersion } from '../app/.server/assistant/tools';

/** 手写一条判定记录（cases[].runs 的元素）：默认是复用成功的一次 */
const run = (overrides: Partial<ConversationRun> = {}): ConversationRun => ({
  id: 'x', validated: true, mode: 'reuse_result', status: 'valid', retried: false, toolsUsed: ['catalog_search', 'validate_plan'],
  unconfirmed: false, excluded: [],
  searched: true, issues: [], selected: [], aggregated: [], retryReason: null,
  ...overrides,
});

const zeroCounts = (overClarify: number): CaseSignals => ({ overClarify, underClarify: 0, noPlan: 0, retried: 0 });

/** 手写一份基线：cases 是「题 id: 过没过」，overClarify 是多余追问合计，knownFailing 是已知失败的题 */
const bl = (cases: Record<string, boolean>, overClarify = 0, knownFailing: string[] = []): Baseline => ({
  model: 'm', planPromptVersion: 'v1', commit: null, writtenAt: '2026-01-01T00:00:00.000Z',
  cases: Object.fromEntries(Object.entries(cases).map(([id, passed]) => [id, { passes: passed ? 3 : 1, runs: 3, pass3: passed, passed }])),
  counts: zeroCounts(overClarify),
  knownFailing,
});

/** 手写一个模型的汇总：cases 是「题 id: 过了几次」（每题照 runsPerCase 条判定记录，次数即长度） */
const summary = (cases: Record<string, number>, overClarify = 0, runsPerCase = 3): ModelSummary => ({
  model: 'm',
  cases: Object.entries(cases).map(([id, passes]) => ({
    id, passes, pass3: passes === runsPerCase,
    runs: Array.from({ length: runsPerCase }, (_, i) => run({ id: `r${i}` })),
  })),
  counts: zeroCounts(overClarify),
});

describe('compareBaseline（#1453 验收标准 3）', () => {
  it('有题退步（基线过了、这次没过或没跑到）记进 regressions，ok 为假', () => {
    const regressed = compareBaseline(bl({ a: true, b: true }), bl({ a: false, b: true }));
    expect(regressed).toMatchObject({ ok: false, regressions: ['a'], overClarifyDelta: 0 });
    // 这次没跑到这道题（cases 里没有）同样算退步
    const missing = compareBaseline(bl({ a: true }), bl({}));
    expect(missing).toMatchObject({ ok: false, regressions: ['a'] });
  });

  it('多余追问比基线多时 overClarifyDelta 为正、ok 为假；持平与减少不记退步', () => {
    const more = compareBaseline(bl({ a: true }, 1), bl({ a: true }, 3));
    expect(more).toMatchObject({ ok: false, overClarifyDelta: 2, regressions: [] });
    expect(compareBaseline(bl({ a: true }, 2), bl({ a: true }, 2)).ok).toBe(true);
    expect(compareBaseline(bl({ a: true }, 3), bl({ a: true }, 1)).ok).toBe(true);
  });

  it('knownFailing 里的题退步被忽略（#1436），其余题退步照算', () => {
    expect(compareBaseline(bl({ a: true }, 0, ['a']), bl({ a: false }))).toMatchObject({ ok: true, regressions: [] });
    expect(compareBaseline(bl({ a: true, b: true }, 0, ['a']), bl({ a: false, b: false }))).toMatchObject({ ok: false, regressions: ['b'] });
  });

  it('全部持平（基线没有、这次新增的题不参与比较）ok 为真、regressions 为空', () => {
    const same = compareBaseline(bl({ a: true, b: false }), bl({ a: true, b: false, c: true }));
    expect(same).toMatchObject({ ok: true, regressions: [], overClarifyDelta: 0 });
  });
});

describe('toBaseline（#1453 验收标准 1）', () => {
  it('runs 取 runs 数组长度，passed 是 3 次里过 2 次（passes ≥ 2），四项计数原样带过来', () => {
    const b = toBaseline(summary({ a: 2, b: 1, c: 3 }, 4));
    expect(b.cases.a).toEqual({ passes: 2, runs: 3, pass3: false, passed: true });
    expect(b.cases.b).toEqual({ passes: 1, runs: 3, pass3: false, passed: false });
    expect(b.cases.c).toEqual({ passes: 3, runs: 3, pass3: true, passed: true });
    expect(b.counts).toEqual(zeroCounts(4));
    // 每题只跑 1 次时 runs 也取数组长度
    expect(toBaseline(summary({ a: 0 }, 0, 1)).cases.a).toEqual({ passes: 0, runs: 1, pass3: false, passed: false });
  });

  it('knownFailing 从上一份基线原样保留，没有上一份时为空；版本号、提交与写出时间都带上', () => {
    const prev = bl({ a: true }, 0, ['a']);
    expect(toBaseline(summary({ a: 3 }), prev).knownFailing).toEqual(['a']);
    expect(toBaseline(summary({ a: 3 })).knownFailing).toEqual([]);

    const b = toBaseline(summary({ a: 3 }));
    expect(b.model).toBe('m');
    expect(b.planPromptVersion).toBe(planPromptVersion);
    expect(b.commit === null || /^[0-9a-f]+$/.test(b.commit)).toBe(true);
    expect(Number.isNaN(Date.parse(b.writtenAt))).toBe(false);
  });
});
