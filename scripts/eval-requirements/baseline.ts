// scripts/eval-requirements/baseline.ts —— 对话评测的基线（#1453，决议 #1429 第 5、6 条，#1436 的 knownFailing，#1507 分组）：
// --write-baseline 把一轮评测按模型写进 baseline/<模型名>.json（真实基线由 #1445 跑出来，基线文件只能由专门更新基线的 PR 修改），
// --compare-baseline 用 compareBaseline 判退步与多余追问的增加。只值导入 node 内置模块与 tools.ts（planPromptVersion）；
// ModelSummary 用 import type 取自 conversation.ts、CaseGroup 取自 real-cases.ts——前者顶层 import conversation-env.ts
// （会改写连接串环境变量），值导入会把这层副作用带进来
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { planPromptVersion } from '../../app/.server/assistant/tools';
import type { CaseSignals, ModelSummary } from './conversation';
import type { CaseGroup } from './real-cases';

/** 一份基线：逐题的通过次数（runs 是跑的次数、passed 是 3 次里过 2 次）与分组、四项计数和已知失败的题（knownFailing 不参与比较，#1436）。
 *  #1507 起逐题带 group、另有按组的汇总 groups，顶层 counts 只算人写题 + 调优集（留出集不进门槛）；旧基线没有这两个字段，
 *  逐题结果全当 human 组、顶层 counts 就是 human 组（compareBaseline 兼容读） */
export interface Baseline {
  model: string;
  planPromptVersion: string;
  commit: string | null;
  writtenAt: string;
  /** runs 是有效运行数（基础设施错误的不算，#1508）；undetermined 的题有效运行不足 3 次、passed 记 false；
   *  infraErrors 是这道题记基础设施错误的运行次数。旧基线没有这三个字段，读时按 0 / false */
  cases: Record<string, { passes: number; runs: number; pass3: boolean; passed: boolean; group?: CaseGroup; infraErrors?: number; undetermined?: boolean }>;
  groups?: Partial<Record<CaseGroup, { total: number; passed: number; counts: CaseSignals }>>;
  counts: CaseSignals;
  /** 基础设施错误的合计（#1508），仅记录用：比较只看逐题的 undetermined */
  infraErrors?: number;
  knownFailing: string[];
}

/** 一个模型的逐题结果写进基线的公共段（#1508）：runs 是有效运行数，未判定的题 passed 记 false 并带上 infraErrors / undetermined，
 *  没有基础设施错误的题不多出字段（与旧格式基线同形） */
const caseEntry = (c: ModelSummary['cases'][number], group: CaseGroup = c.group) => ({
  passes: c.passes, runs: c.valid, pass3: c.pass3, passed: !c.undetermined && c.passes >= 2, group,
  ...(c.infraErrors ? { infraErrors: c.infraErrors } : {}),
  ...(c.undetermined ? { undetermined: true } : {}),
});

/** 一个模型的评测汇总写成基线（纯函数，不落盘）：knownFailing 从上一份基线原样保留，没有上一份时为空。
 *  #1507 默认（human + tune 的一轮）重写非留出的逐题结果与组汇总、保留上一份基线的留出组；opts.holdoutOnly（--holdout --write-baseline）
 *  反过来只重写留出组，人写题 / 调优的逐题结果、组汇总与顶层 counts 从上一份原样保留（没有上一份由调用处拦住，eval-requirements.ts） */
export function toBaseline(summary: ModelSummary, prev?: Baseline, opts: { holdoutOnly?: boolean } = {}): Baseline {
  const cases: Baseline['cases'] = {};
  if (opts.holdoutOnly) {
    // 旧基线（没有 group）的逐题结果全当 human 组，写出时补上标记
    for (const [id, c] of Object.entries(prev?.cases ?? {})) if (c.group !== 'holdout') cases[id] = { ...c, group: c.group ?? 'human' };
    for (const c of summary.cases) cases[c.id] = caseEntry(c, 'holdout');
  } else {
    for (const c of summary.cases) cases[c.id] = caseEntry(c);
    for (const [id, c] of Object.entries(prev?.cases ?? {})) if (c.group === 'holdout') cases[id] = c;
  }
  const groups: Baseline['groups'] = { ...prev?.groups };
  if (opts.holdoutOnly) {
    // 上一份是旧格式（没有 groups）：先用它补出 human 组（顶层 counts 就是 human 组），否则写出的 groups 只有 holdout，
    // countsOf(base, 'human') 会因 groups 已存在而返回 null，人写题的多余追问就不再比较
    if (prev && !prev.groups) {
      const old = Object.values(prev.cases);
      groups.human = { total: old.length, passed: old.filter(c => c.passed).length, counts: prev.counts };
    }
    if (summary.groups.holdout) groups.holdout = summary.groups.holdout;
    else delete groups.holdout;
  } else {
    for (const g of ['human', 'tune'] as const) if (summary.groups[g]) groups[g] = summary.groups[g];
  }
  return {
    model: summary.model,
    planPromptVersion,
    commit: gitCommit(),
    writtenAt: new Date().toISOString(),
    cases,
    counts: opts.holdoutOnly ? (prev?.counts ?? summary.counts) : summary.counts,
    groups,
    ...(summary.infraErrors ? { infraErrors: summary.infraErrors } : {}),
    knownFailing: prev?.knownFailing ?? [],
  };
}

/** 一份基线里某一组的四项计数（#1507）：新格式从 groups 取，旧格式没有 groups 时顶层 counts 就是 human 组 */
const countsOf = (b: Baseline, g: CaseGroup): CaseSignals | null => b.groups?.[g]?.counts ?? (g === 'human' && !b.groups ? b.counts : null);

/** 多余追问率（#1509）：分子是比到的组的多余追问次数之和，分母是这些组的题的 Σ有效运行数（留出题一律不计，
 *  没标 group 的题按 human 算——旧基线的题都没有这个字段）。groups 缺省取这份基线里有的组；比较时由基线的组算两边，
 *  新加的调优题不会把旧基线判失败（沿用 #1507 的分组口径） */
export function overClarifyRate(b: Baseline, groups: readonly CaseGroup[] = (['human', 'tune'] as const).filter(g => countsOf(b, g) !== null)): { count: number; runs: number } {
  let count = 0;
  let runs = 0;
  for (const g of groups) {
    const c = countsOf(b, g);
    if (c) count += c.overClarify;
  }
  for (const c of Object.values(b.cases)) {
    // 留出题一律不计（groups 由调用方给，防混进 holdout）；旧基线的题没有 group 字段，按 human 算
    if (c.group !== 'holdout' && groups.includes(c.group ?? 'human')) runs += c.runs;
  }
  return { count, runs };
}

/** 基线与这一轮的比较（纯函数）：基线里过了、这次没过的题算退步（这次没跑到也算）；基线没有、这次新增的题不算。
 *  knownFailing 里的题退步被忽略；多余追问按「每次有效运行的多余追问率」与基线比、只有更高才算不通过（#1509 起不再比绝对次数——
 *  题数变了以后绝对次数没有可比性；沿用 #1507 的分组口径：只看人写题与调优集，且只有基线里有这一组才比，旧基线没有 groups 时
 *  拿 base.counts 与 current 的 human 组比）。#1507 起留出集不进门槛：任一方标了 holdout 的题跳过。
 *  #1508 起未判定的题（这次有效运行不足 3 次）不进 regressions——那不是模型的退步——单进 undetermined，非空时 ok 为假，
 *  提示评测基础设施失败、请重跑；knownFailing 的题未判定不算；旧基线没有这些字段按 0 / false 读 */
export function compareBaseline(base: Baseline, current: Baseline): {
  ok: boolean;
  regressions: string[];
  undetermined: string[];
  overClarify: { base: { count: number; runs: number }; current: { count: number; runs: number }; worse: boolean };
} {
  const regressions = Object.keys(base.cases)
    .filter(id => !base.knownFailing.includes(id) && base.cases[id]!.passed && !current.cases[id]?.passed)
    .filter(id => base.cases[id]!.group !== 'holdout' && current.cases[id]?.group !== 'holdout')
    .filter(id => !current.cases[id]?.undetermined);
  const undetermined = Object.keys(current.cases)
    .filter(id => current.cases[id]!.undetermined && !base.knownFailing.includes(id));
  // 比率的分组集合由基线决定，再算到这一轮上；交叉相乘比较避免浮点，任一方分母为 0（没跑成有效运行）不判
  const groups = (['human', 'tune'] as const).filter(g => countsOf(base, g) !== null);
  const b = overClarifyRate(base, groups);
  const c = overClarifyRate(current, groups);
  const worse = b.runs > 0 && c.runs > 0 && c.count * b.runs > b.count * c.runs;
  return { ok: regressions.length === 0 && undetermined.length === 0 && !worse, regressions, undetermined, overClarify: { base: b, current: c, worse } };
}

/** 复核的题数上限（#1509）：退步题超过这个数时不复核——真退步太多，复核只会多花模型费用，直接报退步 */
export const RECHECK_MAX_CASES = 3;

/** 一道题的复核结果：两轮合计的通过与有效运行次数、与判出的结论 */
export interface RecheckResult {
  id: string;
  passes: number;
  runs: number;
  verdict: 'pass' | 'regressed' | 'undetermined';
}

/** 复核的合并（#1509，纯函数）：第一轮与复核两轮的 passes / runs 相加（缺的一方按 0——复核被跳过或抛错时整轮为
 *  undefined、没跑到的题只剩第一轮）。合计有效运行 ≥6 才判（RUNS_PER_MODEL 是 3，两轮全跑成正好 6）：过 ≥4 算通过、
 *  过不了仍退步；有效不足 6 次（复核也碰上基础设施错误）沿 #1508 判未判定 */
export function mergeRecheck(first: Baseline['cases'][string] | undefined, recheck: Baseline['cases'][string] | undefined): Omit<RecheckResult, 'id'> {
  const passes = (first?.passes ?? 0) + (recheck?.passes ?? 0);
  const runs = (first?.runs ?? 0) + (recheck?.runs ?? 0);
  let verdict: RecheckResult['verdict'];
  if (runs < 6) verdict = 'undetermined';
  else if (passes >= 4) verdict = 'pass';
  else verdict = 'regressed';
  return { passes, runs, verdict };
}

/** 把复核一轮合并进比较结果（#1509，纯函数）：只复核 regressions 里这次跑到了的题（这次根本没跑到的无从再跑，
 *  留在退步里）；通过移出 regressions，未判定移出 regressions 并并入 undetermined（沿用 #1508 的「评测基础设施失败、
 *  请重跑」）。多余追问率不重算——只用第一轮全量运行，复核运行不计入。返回前按同一口径重算 ok */
export function applyRecheck(
  r: ReturnType<typeof compareBaseline>,
  current: Baseline,
  recheck: Baseline | null,
): { ok: boolean; regressions: string[]; undetermined: string[]; rechecks: RecheckResult[] } {
  const rechecks: RecheckResult[] = [];
  const passed = new Set<string>();
  const undetermined = [...r.undetermined];
  for (const id of r.regressions) {
    const first = current.cases[id];
    if (!first) continue;
    const m = mergeRecheck(first, recheck?.cases[id]);
    rechecks.push({ id, ...m });
    if (m.verdict === 'pass') passed.add(id);
    else if (m.verdict === 'undetermined') undetermined.push(id);
  }
  const regressions = r.regressions.filter(id => !passed.has(id) && !undetermined.includes(id));
  return { ok: regressions.length === 0 && undetermined.length === 0 && !r.overClarify.worse, regressions, undetermined, rechecks };
}

/** 当前提交的短哈希（git 不可用时为 null）：写进基线，方便对照数字是哪次提交跑出来的 */
export function gitCommit(): string | null {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/** 基线文件路径：模型名里的 / 与 \ 换成 -（主脚本结果文件名那处换成 _，两处口径不同，不动它） */
export function baselinePath(model: string): string {
  return join(import.meta.dirname, 'baseline', `${model.replace(/[/\\]/g, '-')}.json`);
}

/** 读基线：没有这份模型的基线文件时返回 null（--compare-baseline 把它记成失败） */
export function readBaseline(model: string): Baseline | null {
  try {
    return JSON.parse(readFileSync(baselinePath(model), 'utf8')) as Baseline;
  } catch {
    return null;
  }
}

/** 写基线：baseline/ 目录不进仓库时也不存在，先建（.gitignore 只忽略 out/，baseline/ 要提交） */
export function writeBaseline(b: Baseline): void {
  const file = baselinePath(b.model);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(b, null, 2)}\n`);
}
