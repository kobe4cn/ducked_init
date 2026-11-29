// scripts/eval-mapping-rescore.ts —— 用法：pnpm eval:mapping:rescore <a.json>（pnpm eval:mapping 写出的结果文件）
// 把旧结果文件按 #1395 的新口径（与目标同型的转换函数视同裸列名）离线重算，不调模型：写到同目录的 <原名>-rescored.json，
// 终端逐例打印旧 → 新的准确率与改动数，总体一行同样打印。目标字段类型取期望计划、源列类型取黄金样例的表统计，都在本地
import { readFileSync, writeFileSync } from 'node:fs';
import { GOLDEN } from './eval-mapping/golden';
import { rescoreReport } from './eval-mapping/rescore';
import type { EvalReport, ReportScore } from './eval-mapping/report';

const files = process.argv.slice(2);
if (files.length !== 1) {
  console.error('用法：pnpm eval:mapping:rescore <a.json>');
  process.exit(2);
}
const [file] = files;
const out = `${file.replace(/\.json$/, '')}-rescored.json`;
const report = JSON.parse(readFileSync(file, 'utf8')) as EvalReport;
const rescored = rescoreReport(report, GOLDEN);
writeFileSync(out, `${JSON.stringify(rescored, null, 2)}\n`);

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const score = (s: ReportScore) => `${pct(s.accuracy).padStart(6)} / ${String(s.edits).padStart(2)}`;
console.log(`按 #1395 新口径重算 ${file}（不调模型），${GOLDEN.length} 个样例`);
for (const [i, c] of rescored.cases.entries()) {
  console.log(`${c.name.padEnd(28)} ${score(report.cases[i] ?? c)}  →  ${score(c)}`);
}
console.log(`${'总体'.padEnd(26)} ${score(report.total)}  →  ${score(rescored.total)}`);
console.log(`\n已写入 ${out}`);
