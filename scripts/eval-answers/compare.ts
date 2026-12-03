// scripts/eval-answers/compare.ts —— 结果评测的比对（#1557 验收标准 2）：纯函数，不连库、不调模型，compareResult 只 import 类型。
// 规则：行数一致；每个期望维度在实际结果里找一列，要求两列的归一化取值多重集相等（不看列名，助手的 SQL 常常多带一列或换列序）；
// 再按维度值拼行键对齐两边的行；每个度量在剩下的列里找一列，所有对齐行都满足 |a−e| ≤ 0.5%·|e|（e = 0 时 |a| ≤ 1e-9）；
// 多出来的列不看、行序不看。数值先 Number()：真值侧 DECIMAL / BIGINT 与工作台侧行里的字符串都这样转
import type { AnswerCase } from './cases';

export interface CompareVerdict { ok: boolean; reason?: string }

/** 相对容差 0.5%；期望为 0 时的绝对容差 */
const TOLERANCE = 0.005;
const ZERO_TOLERANCE = 1e-9;

/** 维度值归一化：转字符串、trim；month 取前 7 位，Date 或时间戳（epoch 毫秒的数）先转 ISO 字符串再取 */
function dimValue(v: unknown, kind: AnswerCase['dims'][number]['kind']): string {
  let s: string;
  if (v instanceof Date) s = v.toISOString();
  else if (typeof v === 'number' && Math.abs(v) >= 1e11) s = new Date(v).toISOString();
  else s = String(v ?? '');
  s = s.trim();
  return kind === 'month' ? s.slice(0, 7) : s;
}

/** 多重集相等：排序后逐位比 */
function sameMultiset(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const as = [...a].sort();
  const bs = [...b].sort();
  return as.every((x, i) => x === bs[i]);
}

export function compareResult(
  expected: { rows: Record<string, unknown>[]; dims: AnswerCase['dims']; measures: string[] },
  actual: { columns: { name: string }[]; rows: unknown[][] },
): CompareVerdict {
  // 1. 行数一致
  if (expected.rows.length !== actual.rows.length) return { ok: false, reason: `行数 ${expected.rows.length}≠${actual.rows.length}` };

  // 2. 每个维度找一列：归一化取值的多重集相等（一列只能配一个维度）
  const used = new Set<number>();
  const dimCol: number[] = [];
  for (const d of expected.dims) {
    const want = expected.rows.map(r => dimValue(r[d.col], d.kind));
    const found = actual.columns.findIndex((_, i) => !used.has(i) && sameMultiset(actual.rows.map(row => dimValue(row[i], d.kind)), want));
    if (found < 0) return { ok: false, reason: `找不到与 ${d.col} 对得上的列` };
    used.add(found);
    dimCol.push(found);
  }

  // 3. 按维度值拼行键对齐两边的行
  const expectedByKey = new Map(expected.rows.map(r => [expected.dims.map((d, k) => dimValue(r[d.col], d.kind)).join('\u0000'), r]));
  const actualByKey = new Map(actual.rows.map(row => [dimCol.map((ci, k) => dimValue(row[ci], expected.dims[k]!.kind)).join('\u0000'), row]));

  // 4. 每个度量在剩下的列里找一列：所有对齐行都在容差内。没有列能对上时不通过——
  //    有数值列但都超容差时，reason 报最接近那列的最大偏差；连数值列都没有时报找不到列
  for (const m of expected.measures) {
    let best: number | null = null; // 数值列里最接近的最大相对偏差（都超容差时报 reason 用）
    let matched = false;
    for (let i = 0; i < actual.columns.length && !matched; i++) {
      if (used.has(i)) continue;
      let worst = 0;
      let numeric = true;
      let within = true;
      for (const [key, erow] of expectedByKey) {
        const arow = actualByKey.get(key);
        if (!arow) { numeric = false; break; } // 行键对不上（同维度的取值各自相等但组合不同）
        const e = Number(erow[m]);
        const a = Number(arow[i]);
        if (!Number.isFinite(e) || !Number.isFinite(a)) { numeric = false; break; }
        // 相对偏差：e = 0 时分母按 1（容差另按绝对值 1e-9 判，这里只用于挑最接近的列与报 reason）
        worst = Math.max(worst, Math.abs(a - e) / Math.max(Math.abs(e), 1));
        if (Math.abs(a - e) > (e === 0 ? ZERO_TOLERANCE : TOLERANCE * Math.abs(e))) within = false;
      }
      if (!numeric) continue;
      if (within) {
        used.add(i);
        matched = true;
        break;
      }
      if (best === null || worst < best) best = worst;
    }
    if (!matched) {
      const reason = best === null ? `找不到与 ${m} 对得上的列` : best < 1 ? `${m} 偏差 ${(best * 100).toFixed(1)}%` : `${m} 对不上`;
      return { ok: false, reason };
    }
  }

  // 5. 多出来的列不看，列名也不看
  return { ok: true };
}
