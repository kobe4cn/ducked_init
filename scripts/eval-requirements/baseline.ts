// scripts/eval-requirements/baseline.ts —— 对话评测的基线（#1453，决议 #1429 第 5、6 条，#1436 的 knownFailing）：
// --write-baseline 把一轮评测按模型写进 baseline/<模型名>.json（真实基线由 #1445 跑出来，基线文件只能由专门更新基线的 PR 修改），
// --compare-baseline 用 compareBaseline 判退步与多余追问的增加。只值导入 node 内置模块与 tools.ts（planPromptVersion）；
// ModelSummary 用 import type 取自 conversation.ts——它顶层 import conversation-env.ts（会改写连接串环境变量），值导入会把这层副作用带进来
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { planPromptVersion } from '../../app/.server/assistant/tools';
import type { CaseSignals, ModelSummary } from './conversation';

/** 一份基线：逐题的通过次数（runs 是跑的次数、passed 是 3 次里过 2 次）、四项计数与已知失败的题（knownFailing 不参与比较，#1436） */
export interface Baseline {
  model: string;
  planPromptVersion: string;
  commit: string | null;
  writtenAt: string;
  cases: Record<string, { passes: number; runs: number; pass3: boolean; passed: boolean }>;
  counts: CaseSignals;
  knownFailing: string[];
}

/** 一个模型的评测汇总写成基线（纯函数，不落盘）：knownFailing 从上一份基线原样保留，没有上一份时为空 */
export function toBaseline(summary: ModelSummary, prev?: Baseline): Baseline {
  const cases: Baseline['cases'] = {};
  for (const c of summary.cases) {
    cases[c.id] = { passes: c.passes, runs: c.runs.length, pass3: c.pass3, passed: c.passes >= 2 };
  }
  return {
    model: summary.model,
    planPromptVersion,
    commit: gitCommit(),
    writtenAt: new Date().toISOString(),
    cases,
    counts: summary.counts,
    knownFailing: prev?.knownFailing ?? [],
  };
}

/** 基线与这一轮的比较（纯函数）：基线里过了、这次没过的题算退步（这次没跑到也算）；基线没有、这次新增的题不算。
 *  knownFailing 里的题退步被忽略；多余追问比基线多也算不通过（减少与持平不记） */
export function compareBaseline(base: Baseline, current: Baseline): { ok: boolean; regressions: string[]; overClarifyDelta: number } {
  const regressions = Object.keys(base.cases)
    .filter(id => !base.knownFailing.includes(id) && base.cases[id].passed && !current.cases[id]?.passed);
  const overClarifyDelta = current.counts.overClarify - base.counts.overClarify;
  return { ok: regressions.length === 0 && overClarifyDelta <= 0, regressions, overClarifyDelta };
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
