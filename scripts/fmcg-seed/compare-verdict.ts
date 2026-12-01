// scripts/fmcg-seed/compare-verdict.ts —— verify.ts 核对指标 / 标签快照的一行结果的判定（#1457）。
// 期望与实际都查不出行时，「0 缺、0 多、0 不符」只是窗口内没有数据、什么都没比到：判成空跑（vacuous）不算通过，
// 免得快照的 asOf 晚于真值数据截止日时按天窗口的指标看起来全对（#1434 复核时发现）。
// 纯函数、不 import DuckDB；字段经 Number 转（DuckDB 的 getRowObjectsJson 给的可能是字符串数字），缺的键按 NaN 处理、不会落进任一分支
export function compareVerdict(r: Record<string, unknown>): 'pass' | 'vacuous' | 'mismatch' {
  if (Number(r.快照里缺) > 0 || Number(r.快照里多) > 0 || Number(r.取值不符) > 0) return 'mismatch';
  if (Number(r.期望行数) === 0 && Number(r.实际行数) === 0) return 'vacuous';
  return 'pass';
}
