// test/eval-requirements-baseline.test.ts —— 对话评测基线的纯函数（#1453，决议 #1429 第 5、6 条，#1436 的 knownFailing，#1507 分组）：
// toBaseline 把一个模型的汇总写成基线（runs 取 runs 数组长度、passed 是 3 次里过 2 次、knownFailing 从上一份基线原样保留，
// #1507 起逐题带 group、按组写 groups，默认写基线保留上一份的留出组，holdoutOnly 反过来只重写留出组），
// compareBaseline 判退步与多余追问的增加（knownFailing 的题不参与，基线没有的新题不算退步；#1507 起跳过留出题、
// 多余追问按组算只看人写题与调优集，旧格式基线把顶层 counts 当 human 组；#1508 起未判定的题单进 undetermined）。
// #1509 起多余追问改成按比率比（overClarifyRate：分子是比到的组的多余追问之和、分母是这些组的题的 Σ有效运行数，
// 只有更高才不通过）；退步题由 mergeRecheck（两轮相加、合计 6 次有效过 4 判通过）与 applyRecheck
// （通过移出退步、未判定并入 undetermined、没跑到的留在退步）复核再判。
// 只 import baseline.ts，不放进 eval-requirements-conversation.test.ts：那个文件顶层 beforeAll 要建评测租户，纯函数用例不想白等
import { describe, expect, it } from 'vitest';
import type { CaseSignals, ConversationRun, ModelSummary } from '../scripts/eval-requirements/conversation';
import { applyRecheck, compareBaseline, mergeRecheck, overClarifyRate, toBaseline, type Baseline } from '../scripts/eval-requirements/baseline';
import type { CaseGroup } from '../scripts/eval-requirements/real-cases';
import { planPromptVersion } from '../app/.server/assistant/tools';

/** 手写一条判定记录（cases[].runs 的元素）：默认是复用成功的一次 */
const run = (overrides: Partial<ConversationRun> = {}): ConversationRun => ({
  id: 'x', validated: true, mode: 'reuse_result', status: 'valid', retried: false, toolsUsed: ['catalog_search', 'validate_plan'],
  unconfirmed: false, excluded: [],
  searched: true, issues: [], selected: [], aggregated: [], questions: [], retryReason: null,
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

/** 手写一个模型的汇总：cases 是「题 id: 过了几次」（每题照 runsPerCase 条判定记录，次数即长度）。groupOf 给部分题标组
 *  （没标的当 human），groupOver 是各组的多余追问合计；infraOf 给部分题标基础设施错误次数（#1508：那几次记 infraError、
 *  有效运行数相应减少、题标未判定）；顶层 counts 用 overClarify（#1507 起只算 human + tune，各写各的、不互相推） */
const summary = (
  cases: Record<string, number>,
  overClarify = 0,
  runsPerCase = 3,
  groupOf: Record<string, CaseGroup> = {},
  groupOver: Partial<Record<CaseGroup, number>> = {},
  infraOf: Record<string, number> = {},
): ModelSummary => {
  const cs = Object.entries(cases).map(([id, passes]) => {
    const infra = infraOf[id] ?? 0;
    return {
      id, group: groupOf[id] ?? 'human', passes, pass3: infra === 0 && passes === runsPerCase,
      valid: runsPerCase - infra, infraErrors: infra, undetermined: infra > 0,
      runs: [
        ...Array.from({ length: runsPerCase - infra }, (_, i) => run({ id: `r${i}` })),
        ...Array.from({ length: infra }, (_, i) => run({ id: `i${i}`, infraError: 'connect timeout' })),
      ],
    };
  });
  const groups: ModelSummary['groups'] = {};
  for (const g of ['human', 'tune', 'holdout'] as const) {
    const gc = cs.filter(c => c.group === g);
    if (gc.length) groups[g] = { total: gc.length, passed: gc.filter(c => !c.undetermined && c.passes >= 2).length, counts: zeroCounts(groupOver[g] ?? 0) };
  }
  return { model: 'm', cases: cs, groups, counts: zeroCounts(overClarify), infraErrors: cs.reduce((n, c) => n + c.infraErrors, 0) };
};

describe('compareBaseline（#1453 验收标准 3，#1509 起多余追问按比率）', () => {
  it('有题退步（基线过了、这次没过或没跑到）记进 regressions，ok 为假', () => {
    const regressed = compareBaseline(bl({ a: true, b: true }), bl({ a: false, b: true }));
    expect(regressed).toMatchObject({ ok: false, regressions: ['a'], overClarify: { worse: false } });
    // 这次没跑到这道题（cases 里没有）同样算退步
    const missing = compareBaseline(bl({ a: true }), bl({}));
    expect(missing).toMatchObject({ ok: false, regressions: ['a'] });
  });

  it('多余追问率比基线高时 ok 为假；分母不同但比率持平或更低、完全持平都不记（#1509 验收标准 2）', () => {
    // 更高：基线两题 1/6、这次同两题 4/6
    const higher = compareBaseline(bl({ a: true, b: true }, 1), toBaseline(summary({ a: 3, b: 3 }, 0, 3, {}, { human: 4 })));
    expect(higher.overClarify).toMatchObject({ base: { count: 1, runs: 6 }, current: { count: 4, runs: 6 }, worse: true });
    expect(higher.ok).toBe(false);
    // 分母不同、比率持平：基线两题 1/6、这次四题 2/12——绝对次数变多不算退步（旧口径会误判）
    const flat = compareBaseline(bl({ a: true, b: true }, 1), toBaseline(summary({ a: 3, b: 3, c: 3, d: 3 }, 0, 3, {}, { human: 2 })));
    expect(flat.overClarify).toMatchObject({ base: { count: 1, runs: 6 }, current: { count: 2, runs: 12 }, worse: false });
    expect(flat.ok).toBe(true);
    // 分母不同、比率更低：基线两题 4/6、这次四题（多两道新题）5/12
    expect(compareBaseline(bl({ a: true, b: true }, 4), toBaseline(summary({ a: 3, b: 3, c: 3, d: 3 }, 0, 3, {}, { human: 5 }))).ok).toBe(true);
    // 完全持平：两边都是 2/6
    const same = compareBaseline(bl({ a: true, b: true }, 2), toBaseline(summary({ a: 3, b: 3 }, 0, 3, {}, { human: 2 })));
    expect(same).toMatchObject({ ok: true, regressions: [], overClarify: { base: { count: 2, runs: 6 }, current: { count: 2, runs: 6 }, worse: false } });
    // 这次的分母是 0（3 次全碰上基础设施错误）时比率没有意义，不判
    const noRuns = compareBaseline(bl({ a: true }, 1), toBaseline(summary({ a: 0 }, 0, 3, {}, { human: 0 }, { a: 3 })));
    expect(noRuns.overClarify).toMatchObject({ current: { count: 0, runs: 0 }, worse: false });
  });

  it('knownFailing 里的题退步被忽略（#1436），其余题退步照算', () => {
    expect(compareBaseline(bl({ a: true }, 0, ['a']), bl({ a: false }))).toMatchObject({ ok: true, regressions: [] });
    expect(compareBaseline(bl({ a: true, b: true }, 0, ['a']), bl({ a: false, b: false }))).toMatchObject({ ok: false, regressions: ['b'] });
  });

  it('留出集的题退步、留出组多余追问变多都不判门槛失败（#1507 验收标准 2）', () => {
    const base = toBaseline(summary({ a: 3, h1: 3 }, 1, 3, { h1: 'holdout' }, { human: 1, holdout: 1 }));
    const current = toBaseline(summary({ a: 3, h1: 0 }, 1, 3, { h1: 'holdout' }, { human: 1, holdout: 4 }));
    expect(compareBaseline(base, current)).toMatchObject({ ok: true, regressions: [], overClarify: { worse: false } });
    // 只有一方标了 holdout 同样跳过：基线里是普通题、这次按留出跑的，不参与比较
    const movedOut = toBaseline(summary({ h1: 0 }, 0, 3, { h1: 'holdout' }, { holdout: 2 }));
    expect(compareBaseline(bl({ h1: true }), movedOut)).toMatchObject({ ok: true, regressions: [] });
  });

  it('旧格式基线（没有 group / groups）对上新格式当前结果：比率只比 human 组，新加的调优题不判失败（#1507、#1509）', () => {
    const old = bl({ a: true }, 2);
    const even = toBaseline(summary({ a: 3, t1: 3 }, 5, 3, { t1: 'tune' }, { human: 2, tune: 3 }));
    expect(compareBaseline(old, even)).toMatchObject({ ok: true, regressions: [], overClarify: { base: { count: 2, runs: 3 }, current: { count: 2, runs: 3 }, worse: false } });
    // human 组本身变高才算：tune 再多也不记，human 从 2/3 到 4/3 判更高
    const worse = toBaseline(summary({ a: 3, t1: 3 }, 5, 3, { t1: 'tune' }, { human: 4, tune: 3 }));
    expect(compareBaseline(old, worse)).toMatchObject({ ok: false, overClarify: { current: { count: 4, runs: 3 }, worse: true } });
  });

  it('全部持平（基线没有、这次新增的题不参与比较）ok 为真、regressions 为空', () => {
    const same = compareBaseline(bl({ a: true, b: false }), bl({ a: true, b: false, c: true }));
    expect(same).toMatchObject({ ok: true, regressions: [], overClarify: { worse: false } });
  });

  it('未判定的题进 undetermined、不进 regressions、ok 为假；knownFailing 的题未判定不算；旧基线缺字段按 false 读（#1508）', () => {
    // 基线过了 a、这次 a 的 3 次里 1 次基础设施错误（未判定）：不报「退步」，报「评测基础设施失败、请重跑」
    const current = toBaseline(summary({ a: 2 }, 0, 3, {}, {}, { a: 1 }));
    expect(compareBaseline(bl({ a: true }), current)).toMatchObject({ ok: false, undetermined: ['a'], regressions: [], overClarify: { worse: false } });
    // knownFailing 里的题未判定也不算基础设施失败
    expect(compareBaseline(bl({ a: true }, 0, ['a']), current)).toMatchObject({ ok: true, undetermined: [], regressions: [] });
    // 两边都是旧格式（没有 undetermined 字段）照常比：不报未判定
    expect(compareBaseline(bl({ a: true }), bl({ a: true }))).toMatchObject({ ok: true, undetermined: [] });
    // 退步与未判定同时有：各自都报
    const both = compareBaseline(bl({ a: true, b: true }), toBaseline(summary({ a: 2, b: 0 }, 0, 3, {}, {}, { a: 1 })));
    expect(both).toMatchObject({ ok: false, undetermined: ['a'], regressions: ['b'] });
  });
});

describe('overClarifyRate（#1509 验收标准 2）', () => {
  it('分子是比到的组的多余追问之和、分母是这些组的题的有效运行之和：holdout 不计、没标 group 的题按 human', () => {
    const b = toBaseline(summary({ a: 2, t1: 1, h1: 3 }, 0, 3, { t1: 'tune', h1: 'holdout' }, { human: 1, tune: 2, holdout: 4 }));
    expect(overClarifyRate(b)).toEqual({ count: 3, runs: 6 });
    // 旧格式基线（没有 groups、各题也没有 group）：顶层 counts 就是 human 组
    expect(overClarifyRate(bl({ a: true, b: false }, 2))).toEqual({ count: 2, runs: 6 });
    // 分组集合由传入的 groups 决定（compareBaseline 拿基线有的组算两边）：只给 human 时 tune 的计数与题都不进
    expect(overClarifyRate(b, ['human'])).toEqual({ count: 1, runs: 3 });
  });
});

describe('mergeRecheck（#1509 验收标准 1）', () => {
  /** 手写一条逐题结果：只看 passes 与 runs（3 次里过 2 的 passed 判定第一轮已经做过，复核只合并数字） */
  const entry = (passes: number, runs: number) => ({ passes, runs, pass3: false, passed: false });

  it('两轮的 passes / runs 相加，合计有效 ≥6 才判：过 ≥4 算通过、否则仍退步；有效 <6 或缺复核一轮按未判定', () => {
    // 3+3 过 4：通过
    expect(mergeRecheck(entry(1, 3), entry(3, 3))).toEqual({ passes: 4, runs: 6, verdict: 'pass' });
    // 3+3 过 3：仍退步
    expect(mergeRecheck(entry(1, 3), entry(2, 3))).toEqual({ passes: 3, runs: 6, verdict: 'regressed' });
    // 3+2（复核那次碰上基础设施错误）：合计 5 次有效，未判定
    expect(mergeRecheck(entry(2, 3), entry(1, 2))).toEqual({ passes: 3, runs: 5, verdict: 'undetermined' });
    // 复核缺失（被跳过或抛错）：只有第一轮的 3 次有效，未判定
    expect(mergeRecheck(entry(1, 3), undefined)).toEqual({ passes: 1, runs: 3, verdict: 'undetermined' });
  });
});

describe('applyRecheck（#1509 验收标准 1）', () => {
  it('复核通过移出 regressions、未判定并入 undetermined；这次没跑到的题不复核、留在 regressions', () => {
    const base = bl({ a: true, b: true, c: true });
    const current = toBaseline(summary({ a: 1, b: 1 })); // c 这次根本没跑到
    const r = compareBaseline(base, current);
    expect(r.regressions).toEqual(['a', 'b', 'c']);
    // a 复核 3/3：合计 4/6 过 4，通过；b 复核那次 1 次基础设施错误：合计 5 次有效，未判定
    const recheck = toBaseline(summary({ a: 3, b: 1 }, 0, 3, {}, {}, { b: 1 }));
    const merged = applyRecheck(r, current, recheck);
    expect(merged.rechecks).toEqual([
      { id: 'a', passes: 4, runs: 6, verdict: 'pass' },
      { id: 'b', passes: 2, runs: 5, verdict: 'undetermined' },
    ]);
    expect(merged.regressions).toEqual(['c']);
    expect(merged.undetermined).toEqual(['b']);
    expect(merged.ok).toBe(false);
  });

  it('复核全过时移出退步、ok 为真（多余追问率没有变高）', () => {
    const base = bl({ a: true });
    const current = toBaseline(summary({ a: 1 }));
    const merged = applyRecheck(compareBaseline(base, current), current, toBaseline(summary({ a: 3 })));
    expect(merged).toMatchObject({ ok: true, regressions: [], undetermined: [], rechecks: [{ id: 'a', passes: 4, runs: 6, verdict: 'pass' }] });
  });

  it('复核一轮为 null（被跳过或抛错）：这次跑到了的退步题都按未判定', () => {
    const base = bl({ a: true, c: true });
    const current = toBaseline(summary({ a: 1 })); // c 没跑到，留在 regressions
    const merged = applyRecheck(compareBaseline(base, current), current, null);
    expect(merged).toMatchObject({ ok: false, regressions: ['c'], undetermined: ['a'] });
    expect(merged.rechecks).toEqual([{ id: 'a', passes: 1, runs: 3, verdict: 'undetermined' }]);
  });
});

describe('toBaseline（#1453 验收标准 1）', () => {
  it('runs 取 runs 数组长度，passed 是 3 次里过 2 次（passes ≥ 2），四项计数原样带过来', () => {
    const b = toBaseline(summary({ a: 2, b: 1, c: 3 }, 4));
    expect(b.cases.a).toEqual({ passes: 2, runs: 3, pass3: false, passed: true, group: 'human' });
    expect(b.cases.b).toEqual({ passes: 1, runs: 3, pass3: false, passed: false, group: 'human' });
    expect(b.cases.c).toEqual({ passes: 3, runs: 3, pass3: true, passed: true, group: 'human' });
    expect(b.counts).toEqual(zeroCounts(4));
    // 每题只跑 1 次时 runs 也取数组长度
    expect(toBaseline(summary({ a: 0 }, 0, 1)).cases.a).toEqual({ passes: 0, runs: 1, pass3: false, passed: false, group: 'human' });
  });

  it('基础设施错误的运行不计入（#1508）：runs 是有效运行数、infraErrors 带到题与顶层；未判定的题 passed 记 false 并标 undetermined', () => {
    // 3 次里 1 次基础设施错误、两次有效运行都过：runs 记 2、passed 因未判定记 false
    const b = toBaseline(summary({ a: 2, b: 3 }, 0, 3, {}, {}, { a: 1 }));
    expect(b.cases.a).toEqual({ passes: 2, runs: 2, pass3: false, passed: false, group: 'human', infraErrors: 1, undetermined: true });
    // 没有基础设施错误的题不多出字段（与旧格式基线同形）
    expect(b.cases.b).toEqual({ passes: 3, runs: 3, pass3: true, passed: true, group: 'human' });
    expect(b.infraErrors).toBe(1);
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

  it('默认写基线（human + tune）保留上一份的留出组：留出的逐题结果与 groups.holdout 原样带过来（#1507 验收标准 2）', () => {
    const prev = toBaseline(summary({ a: 3, h1: 1 }, 2, 3, { h1: 'holdout' }, { human: 2, holdout: 3 }));
    const b = toBaseline(summary({ a: 3, t1: 3 }, 4, 3, { t1: 'tune' }, { human: 4, tune: 0 }), prev);
    expect(b.cases.h1).toEqual(prev.cases.h1);
    expect(b.cases.h1?.group).toBe('holdout');
    expect(b.groups?.holdout).toEqual(prev.groups?.holdout);
    expect(b.groups?.human).toEqual({ total: 1, passed: 1, counts: zeroCounts(4) });
    expect(b.groups?.tune).toEqual({ total: 1, passed: 1, counts: zeroCounts(0) });
    expect(b.cases.t1?.group).toBe('tune');
    expect(b.counts).toEqual(zeroCounts(4));
  });

  it('holdoutOnly 只重写留出组：人写题 / 调优的逐题结果、组汇总与顶层 counts 从上一份基线原样保留（#1507）', () => {
    const prev = toBaseline(summary({ a: 3, t1: 2, h1: 1 }, 2, 3, { t1: 'tune', h1: 'holdout' }, { human: 2, tune: 0, holdout: 3 }));
    const b = toBaseline(summary({ h2: 3 }, 7, 3, { h2: 'holdout' }, { holdout: 7 }), prev, { holdoutOnly: true });
    expect(Object.keys(b.cases).sort()).toEqual(['a', 'h2', 't1']);
    expect(b.cases.h1).toBeUndefined();
    expect(b.cases.h2).toMatchObject({ group: 'holdout', passed: true });
    expect(b.cases.a).toEqual(prev.cases.a);
    expect(b.groups?.human).toEqual(prev.groups?.human);
    expect(b.groups?.tune).toEqual(prev.groups?.tune);
    expect(b.groups?.holdout).toEqual({ total: 1, passed: 1, counts: zeroCounts(7) });
    expect(b.counts).toEqual(prev.counts);
  });

  it('上一份是旧格式基线（没有 groups）时 holdoutOnly 先用它补出 human 组，门槛照旧比 human 组的多余追问（#1507）', () => {
    const old = bl({ a: true, b: false }, 1);
    const b = toBaseline(summary({ h1: 3 }, 0, 3, { h1: 'holdout' }, { holdout: 5 }), old, { holdoutOnly: true });
    expect(b.groups?.human).toEqual({ total: 2, passed: 1, counts: old.counts });
    expect(b.cases.a).toMatchObject({ group: 'human', passed: true });
    expect(b.cases.b).toMatchObject({ group: 'human', passed: false });
    const current = toBaseline(summary({ a: 3, b: 1 }, 3, 3, {}, { human: 3 }));
    expect(compareBaseline(b, current)).toMatchObject({ ok: false, overClarify: { worse: true } });
  });
});
