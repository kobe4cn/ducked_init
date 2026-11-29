// scripts/eval-mapping/rescore.ts —— 离线重算（#1395）：#1395 起与目标同型的转换函数（string(x) 等）视同裸列名，旧结果文件按新口径重新计分，不调模型。
// 只重判 verdict 是 changed 且 diff 恰为 ['expr'] 的字段（两边带类型上下文归一化后相同才翻成 ok），样例与总体的 accuracy、edits 相应更新；
// missing / extra / otherwise 与 full / partial / failed 不动；没有 fields 的旧文件原样返回。纯函数，不读库、不调模型
import { checkMapping } from '../../app/.server/pipeline/mapping-spec';
import type { FieldType } from '../../app/lib/canonical-model';
import type { GoldenCase } from './golden';
import { normalizeExpr, type ExprTypes } from './normalize';
import type { EvalReport, ReportCase } from './report';
import type { FieldResult } from './score';

/** 一个黄金样例的期望计划：目标字段类型按字段名查、源列类型按列名查，另给期望列数；期望 YAML 不过校验时抛错（黄金集写错了） */
function expectedOf(c: GoldenCase): { typesOf(field: string): ExprTypes | undefined; count: number } {
  const columns = () => c.profile.columns.map(({ name, type }) => ({ name, type }));
  const customEntities = c.registration && new Map([[c.registration.name, c.registration]]);
  const want = checkMapping(c.expectedYaml, columns, customEntities);
  if (!want.ok) throw new Error(`黄金样例 ${c.name} 的期望映射不过校验：${want.issues.map(i => i.message).join('；')}`);
  const srcTypes = new Map(c.profile.columns.map(({ name, type }) => [name, type]));
  const targets = new Map(want.plan.columns.map((p): [string, FieldType] => [p.name, p.type]));
  return { typesOf: field => {
    const target = targets.get(field);
    return target && { target, columnType: name => srcTypes.get(name) };
  }, count: want.plan.columns.length };
}

/** 按新口径重算一份结果文件：目标字段类型取期望计划、源列类型取黄金样例的表统计，都是本地的，不调模型 */
export function rescoreReport(report: EvalReport, cases: GoldenCase[]): EvalReport {
  const byName = new Map(cases.map(c => [c.name, c]));
  let expected = 0; // E：有 fields 的样例按非 extra 字段数，没有的按期望计划列数
  let flipped = 0; // 翻成 ok 的字段总数
  const rescored: ReportCase[] = [];
  for (const rc of report.cases) {
    const c = byName.get(rc.name);
    const want = c && expectedOf(c);
    if (!rc.fields) { expected += want?.count ?? 0; rescored.push(rc); continue; } // 旧结果文件没有逐字段数据，原样返回
    const nonExtra = rc.fields.filter(f => f.verdict !== 'extra').length;
    expected += nonExtra;
    if (!want) { rescored.push(rc); continue; } // 黄金集里没有这个样例，重判不了
    let caseFlipped = 0;
    const fields = rc.fields.map((f): FieldResult => {
      // 只重判改了表达式的字段：值字典、兜底不同的（otherwise）不在这次口径变化里
      const t = f.verdict === 'changed' && f.diff?.length === 1 && f.diff[0] === 'expr' ? want.typesOf(f.field) : undefined;
      if (t && f.expected !== undefined && f.actual !== undefined && normalizeExpr(f.expected, t) === normalizeExpr(f.actual, t)) {
        caseFlipped++;
        return { field: f.field, verdict: 'ok' };
      }
      return f;
    });
    flipped += caseFlipped;
    const ok = fields.filter(f => f.verdict === 'ok').length;
    rescored.push({ ...rc, fields, accuracy: nonExtra ? ok / nonExtra : rc.accuracy, edits: rc.edits - caseFlipped });
  }
  return {
    ...report,
    cases: rescored,
    total: {
      ...report.total,
      accuracy: expected ? (Math.round(report.total.accuracy * expected) + flipped) / expected : report.total.accuracy,
      edits: report.total.edits - flipped,
    },
  };
}
