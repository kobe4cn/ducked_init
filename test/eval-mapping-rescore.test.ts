// test/eval-mapping-rescore.test.ts —— 映射评测的离线重算（#1395）：#1395 起与目标同型的转换函数视同裸列名，
// rescoreReport 把旧结果文件里 verdict 是 changed 且 diff 恰为 ['expr'] 的字段按新口径重判（两边带类型上下文归一化后相同才翻成 ok），
// 样例与总体的 accuracy、edits 相应更新；类型不一致（BIGINT 源列包 string()，目标是 string）不翻、missing 与 otherwise 不动（纯函数，不调模型）
import { describe, expect, it } from 'vitest';
import { GOLDEN } from '../scripts/eval-mapping/golden';
import { rescoreReport } from '../scripts/eval-mapping/rescore';
import type { EvalReport, ReportCase } from '../scripts/eval-mapping/report';
import type { FieldResult } from '../scripts/eval-mapping/score';

/** 只有一个样例的结果文件骨架 */
const reportOf = (c: ReportCase): EvalReport => ({
  model: 'qwen4-max',
  host: 'dashscope.example.com',
  promptHash: '8a1cabbffcac',
  startedAt: '2026-11-29T18:07:23.670Z',
  cases: [c],
  total: { accuracy: c.accuracy, edits: c.edits, full: 0, partial: 0, failed: 0 },
});

describe('映射评测离线重算', () => {
  it('#1395 重判多包同型转换的字段：product-rename 的 5 个字段翻成 ok，样例与总体准确率 1、改动 0', () => {
    // 2026-11-29 复跑（#1387）里 product-rename 的 5 个失分字段：列都选对了，只是多包了一层转换
    const fields: FieldResult[] = [
      { field: 'product_id', verdict: 'changed', expected: 'sku', actual: 'string(sku)', diff: ['expr'] },
      { field: 'name', verdict: 'changed', expected: 'title', actual: 'string(title)', diff: ['expr'] },
      { field: 'category', verdict: 'changed', expected: 'category', actual: 'string(category)', diff: ['expr'] },
      { field: 'brand', verdict: 'changed', expected: 'brand', actual: 'string(brand)', diff: ['expr'] },
      { field: 'price', verdict: 'changed', expected: 'list_price', actual: 'decimal(list_price)', diff: ['expr'] },
    ];
    const r = rescoreReport(reportOf({ name: 'product-rename', accuracy: 0, edits: 5, fields }), GOLDEN);
    expect(r.cases[0]).toMatchObject({ name: 'product-rename', accuracy: 1, edits: 0 });
    expect(r.cases[0].fields).toEqual(['product_id', 'name', 'category', 'brand', 'price'].map(field => ({ field, verdict: 'ok' })));
    expect(r.total).toEqual({ accuracy: 1, edits: 0, full: 0, partial: 0, failed: 0 });
  });

  it('类型不一致不翻：期望 string(订单状态) 的源列是 BIGINT（目标是 string），仍按改动计；missing 与 otherwise 不动', () => {
    const fields: FieldResult[] = [
      // chinese-header-code-status 的 status：BIGINT 列包成 string()，源列类型与目标不同型，不剥
      { field: 'status', verdict: 'changed', expected: 'string(订单状态)', actual: '订单状态', diff: ['expr'] },
      { field: 'order_id', verdict: 'missing', expected: '订单编号' },
      { field: 'amount', verdict: 'changed', expected: 'x', actual: 'y', diff: ['otherwise'] },
    ];
    const r = rescoreReport(reportOf({ name: 'chinese-header-code-status', accuracy: 0, edits: 3, fields }), GOLDEN);
    expect(r.cases[0].fields).toEqual(fields);
    expect(r.cases[0]).toMatchObject({ accuracy: 0, edits: 3 });
    expect(r.total).toEqual({ accuracy: 0, edits: 3, full: 0, partial: 0, failed: 0 });
  });

  it('diff 带 otherwise 的字段不重判：与 string(x) 等价也只翻表达式那一项是不可能的，保持 changed', () => {
    // membership-status 的 status：diff 是 ['expr', 'otherwise']，值字典的兜底也不同，不在这次口径变化里
    const fields: FieldResult[] = [
      { field: 'status', verdict: 'changed', expected: 'status', actual: 'string(status)', diff: ['expr', 'otherwise'] },
      { field: 'level', verdict: 'changed', expected: 'tier', actual: 'string(tier)', diff: ['expr'] },
    ];
    const r = rescoreReport(reportOf({ name: 'membership-status', accuracy: 0, edits: 2, fields }), GOLDEN);
    expect(r.cases[0].fields![0]).toMatchObject({ field: 'status', verdict: 'changed' });
    expect(r.cases[0].fields![1]).toEqual({ field: 'level', verdict: 'ok' });
    expect(r.cases[0]).toMatchObject({ accuracy: 1 / 2, edits: 1 });
    expect(r.total).toEqual({ accuracy: 1 / 2, edits: 1, full: 0, partial: 0, failed: 0 });
  });
});
