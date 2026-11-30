// test/eval-mapping.test.ts —— 映射评测（#217，ADR-0035）：黄金集的期望 YAML 都能对着自己的表统计过校验（自定义样例带登记）、规则草稿都能生成、六类样例都有；
// runCase 用假 fetch 跑出的准确率与人工改动项数：与期望一致、改一个表达式少一列、不合 Schema、不过校验时的问题清单（脱敏）；
// 提示词带固定目录，个别项不过校验时与产品同样部分采用（带 partial 与 dropped）；自定义实体样例与产品一样不调模型，按规则草稿打分、带 rules: true（#1268）；
// 比较前先归一化表达式（#1371）：等价写法不扣分，结果带逐字段的期望 / 实际与判定，normalizeExpr 统一 CAST / :: 与函数写法（纯函数，不读库）；
// #1395 起带类型上下文比较：与目标同型的转换函数视同裸列名，类型不一致仍算改
// #1408：模型把主键与外键对调时，评测与产品一样传表上下文按源表主键兜底（主键改回、对调的外键删掉，记部分采用）
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { entityOf, type FieldType } from '../app/lib/canonical-model';
import { setLlmFetch } from '../app/.server/llm';
import { draftCustomMapping, draftMapping } from '../app/.server/pipeline/mapping-draft';
import { checkMapping, type FieldSpec } from '../app/.server/pipeline/mapping-spec';
import type { ModelDraft, ModelField } from '../app/.server/pipeline/model-draft';
import { GOLDEN, type GoldenCase } from '../scripts/eval-mapping/golden';
import { normalizeExpr, type ExprTypes } from '../scripts/eval-mapping/normalize';
import { redactIssues, runCase, summarize } from '../scripts/eval-mapping/score';
import { fakeLlm, json } from './pipeline/llm-fixtures';

afterEach(() => { setLlmFetch(undefined); });

const PROVIDER = { baseUrl: 'https://llm.example.com/v1', model: 'test-model', apiKey: 'sk-eval-secret', source: 'platform' as const };

/** 期望 YAML 原样转成模型输出：字段、值字典与 dedupe */
function perfectDraft(c: GoldenCase): ModelDraft {
  const spec = parse(c.expectedYaml) as { fields: Record<string, FieldSpec>; dedupe?: { key: string[]; latest?: string } };
  const fields = Object.entries(spec.fields).map(([field, raw]): ModelField => {
    const f = typeof raw === 'string' ? { expr: raw } : raw;
    return {
      field, expr: f.expr, confidence: 0.9, reason: '依据',
      ...(f.dictionary && { dictionary: Object.entries(f.dictionary).map(([from, to]) => ({ from, to })) }),
    };
  });
  return { fields, ...(spec.dedupe && { dedupe: { ...spec.dedupe, confidence: 0.8, reason: '有重复' } }) };
}

const caseNamed = (name: string) => GOLDEN.find(c => c.name === name)!;

describe('映射黄金集', () => {
  it('期望 YAML 都能对着自己的表统计过校验（自定义样例带登记），规则草稿都能生成，六类样例都有', () => {
    for (const c of GOLDEN) {
      const reg = c.registration;
      const r = checkMapping(c.expectedYaml, () => c.profile.columns.map(({ name, type }) => ({ name, type })), reg && new Map([[reg.name, reg]]));
      expect(r.ok ? [] : r.issues, c.name).toEqual([]);
      expect(() => (reg ? draftCustomMapping(c.profile, reg) : draftMapping(c.profile, entityOf(c.entity)!)), c.name).not.toThrow();
    }
    expect(GOLDEN.length).toBeGreaterThanOrEqual(10);
    expect(new Set(GOLDEN.flatMap(c => c.kinds))).toEqual(new Set(['rename', 'cents', 'status_enum', 'dedupe', 'custom_entity', 'event_type']));
  });
});

describe('映射评测跑分', () => {
  it('模型输出与期望一致：准确率 1、改动 0', async () => {
    const c = caseNamed('dedupe-orders');
    const { f } = fakeLlm(setLlmFetch, () => json(perfectDraft(c)));
    const r = await runCase(c, PROVIDER);
    expect(r).toEqual({
      name: 'dedupe-orders', accuracy: 1, correct: 7, expected: 7, edits: 0,
      fields: ['order_id', 'customer_id', 'status', 'amount', 'created_at', 'paid_at', 'updated_at'].map(f => ({ field: f, verdict: 'ok' })),
    });
    // 不带样本行；带固定目录：system 有目录说明，user 是目录各段加起草输入
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toContain('字段口径以目录为准');
    expect(JSON.parse(body.messages[1].content.split('# 起草输入\n')[1]).table).not.toHaveProperty('samples');
  });

  it('改一个表达式、少一列、没给去重：准确率与改动项数照差异算', async () => {
    const c = caseNamed('dedupe-orders');
    const draft = perfectDraft(c);
    draft.fields = draft.fields.filter(f => f.field !== 'paid_at').map(f => (f.field === 'amount' ? { ...f, expr: 'pay_amount / 100' } : f));
    delete draft.dedupe;
    fakeLlm(setLlmFetch, () => json(draft));
    // 7 列里 paid_at 删了、amount 改了 → 5/7；改动 = 删 1 + 改 1 + 取最新字段 1（去重键回落到实体主键 order_id，与期望相同）
    expect(await runCase(c, PROVIDER)).toEqual({
      name: 'dedupe-orders', accuracy: 5 / 7, correct: 5, expected: 7, edits: 3,
      fields: [
        { field: 'order_id', verdict: 'ok' },
        { field: 'customer_id', verdict: 'ok' },
        { field: 'status', verdict: 'ok' },
        { field: 'amount', verdict: 'changed', expected: 'pay_amount', actual: 'pay_amount / 100', diff: ['expr'] },
        { field: 'created_at', verdict: 'ok' },
        { field: 'paid_at', verdict: 'missing', expected: 'pay_paid_at' },
        { field: 'updated_at', verdict: 'ok' },
      ],
    });
  });

  it('等价写法不扣分（#1371）：归一化后相同的列算对并只记 ok，真改了的列与没给的列在 fields 里带期望 / 实际', async () => {
    const c = caseNamed('rename-customers');
    const draft = perfectDraft(c);
    // customer_id 写成大写加空格、name 多包一层括号：与期望等价不算改；phone 换成 decimal(mobile)（mobile 是 VARCHAR，转 decimal 与目标 string 不同型，仍算改）；updated_at 没给
    const exprs: Record<string, string> = { customer_id: 'STRING( customer_id )', name: '( nick_name )', phone: 'decimal(mobile)' };
    draft.fields = draft.fields
      .filter(f => f.field !== 'updated_at')
      .map(f => (f.field in exprs ? { ...f, expr: exprs[f.field] } : f));
    fakeLlm(setLlmFetch, () => json(draft));
    const r = await runCase(c, PROVIDER);
    // 9 列里 phone 改了、updated_at 没给 → 7/9；改动 = 改 1 + 补回 1
    expect(r).toMatchObject({ name: 'rename-customers', accuracy: 7 / 9, correct: 7, expected: 9, edits: 2 });
    expect(r.fields).toHaveLength(9);
    expect(r.fields).toContainEqual({ field: 'customer_id', verdict: 'ok' });
    expect(r.fields).toContainEqual({ field: 'name', verdict: 'ok' });
    expect(r.fields).toContainEqual({ field: 'email', verdict: 'ok' });
    expect(r.fields).toContainEqual({ field: 'phone', verdict: 'changed', expected: 'mobile', actual: 'decimal(mobile)', diff: ['expr'] });
    expect(r.fields).toContainEqual({ field: 'updated_at', verdict: 'missing', expected: 'updated_at' });
    // 判对的列不带期望与实际表达式
    expect(r.fields!.find(f => f.field === 'customer_id')).not.toHaveProperty('expected');
  });

  it('normalizeExpr（#1371）：CAST、:: 与函数写法归一成同一个值；空白、括号、大小写不影响；多包一层转换、列名大小写不同不算相同', () => {
    const forms = ['CAST(x AS VARCHAR)', 'x::varchar', 'STRING( x )', 'string(x)', '((string(x)))'];
    for (const a of forms) for (const b of forms) expect(normalizeExpr(a), `${a} vs ${b}`).toBe(normalizeExpr(b));
    expect(normalizeExpr('CAST(x AS BIGINT)')).toBe(normalizeExpr('integer(x)'));
    expect(normalizeExpr('x::decimal')).toBe(normalizeExpr('decimal(x)'));
    expect(normalizeExpr('x')).not.toBe(normalizeExpr('string(x)'));
    expect(normalizeExpr('X')).not.toBe(normalizeExpr('x'));
  });

  it('normalizeExpr 带 types（#1395）：与目标同型的转换函数视同裸列名（CAST、:: 先改写再判）；类型不一致不剥；integer→decimal 放行', () => {
    const types = (target: FieldType, columns: Record<string, string>): ExprTypes =>
      ({ target, columnType: name => columns[name] });
    // 同型：sku 是 VARCHAR、目标是 string → string(sku) 视同裸列 sku
    const sku = types('string', { sku: 'VARCHAR' });
    for (const form of ['string(sku)', 'CAST(sku AS VARCHAR)', 'sku::varchar', 'STRING( sku )', '((string(sku)))']) {
      expect(normalizeExpr(form, sku), form).toBe(normalizeExpr('sku'));
    }
    // 类型不一致：VARCHAR 列转 decimal（目标是 decimal）不剥
    const varcharToDecimal = types('decimal', { sku: 'VARCHAR' });
    expect(normalizeExpr('decimal(sku)', varcharToDecimal)).not.toBe(normalizeExpr('sku', varcharToDecimal));
    // 源列类型认不出（kindOf 是 other）不剥
    expect(normalizeExpr('string(x)', types('string', { x: 'JSONB' }))).not.toBe(normalizeExpr('x'));
    // integer→decimal 放行：BIGINT 列转 decimal（目标是 decimal）视同裸列
    expect(normalizeExpr('decimal(points)', types('decimal', { points: 'BIGINT' }))).toBe(normalizeExpr('points'));
    // 两个参数的写法（带格式的 timestamp）不剥
    expect(normalizeExpr("timestamp(sold_at, '%Y-%m-%d')", types('timestamp', { sold_at: 'VARCHAR' })))
      .not.toBe(normalizeExpr('sold_at'));
  });

  it('模型返回不合 Schema：失败于模型调用，准确率 0，改动是期望的全部列加去重', async () => {
    const c = caseNamed('dedupe-orders');
    fakeLlm(setLlmFetch, () => json({ fields: [{ field: 'order_id' }] }));
    const r = await runCase(c, PROVIDER);
    expect(r).toMatchObject({ accuracy: 0, correct: 0, expected: 7, edits: 8, failed: { stage: 'model' } });
    expect(r.failed!.message).toContain('不符合 Schema');
  });

  it('转出的映射不过校验：没映射主键（定位不到个别项）整份不采用，失败于映射校验并记问题数，Key 不出现在结果里', async () => {
    const c = caseNamed('chinese-status');
    fakeLlm(setLlmFetch, () => json({ fields: [{ field: 'amount', expr: 'no_such_column', confidence: 0.5, reason: '猜的' }] }));
    const r = await runCase(c, PROVIDER);
    expect(r).toMatchObject({ accuracy: 0, expected: 8, edits: 8, failed: { stage: 'mapping', issues: expect.any(Number) } });
    expect(r.failed!.issues).toBeGreaterThan(0);
    expect(r).not.toHaveProperty('partial');
    expect(JSON.stringify(r)).not.toContain(PROVIDER.apiKey);
  });

  it('自定义实体样例：不调模型（#1268），按规则草稿打分并带 rules: true；这里规则草稿与期望一致', async () => {
    const c = caseNamed('custom-store');
    const { f } = fakeLlm(setLlmFetch, () => json({ fields: [{ field: 'store_name', expr: 'store_name', confidence: 0.9, reason: 'x' }] }));
    const r = await runCase(c, PROVIDER);
    expect(f).not.toHaveBeenCalled();
    expect(r).toEqual({
      name: 'custom-store', accuracy: 1, correct: 3, expected: 3, edits: 0, rules: true,
      fields: ['store_id', 'store_name', 'region_id'].map(f => ({ field: f, verdict: 'ok' })),
    });
    expect(r).not.toHaveProperty('partial');
  });

  it('值字典写了非标准枚举值：问题清单带路径与消息，源取值与模型给的值都换成 <值>', async () => {
    const c = caseNamed('chinese-header-code-status');
    const draft = perfectDraft(c);
    const wrong: Record<string, string> = { '3': 'delivering', '4': 'canceled_x', '21': 'refund_done' };
    // 同时没映射主键：有定位不到个别项的问题，整份不采用（否则只去掉 status 就部分采用了）
    draft.fields = draft.fields.filter(f => f.field !== 'order_id').map(f => (f.field === 'status'
      ? { ...f, dictionary: f.dictionary!.map(d => ({ from: d.from, to: wrong[d.from] ?? d.to })) }
      : f));
    fakeLlm(setLlmFetch, () => json(draft));
    const r = await runCase(c, PROVIDER);
    expect(r.failed).toMatchObject({ stage: 'mapping', issues: 4 });
    const dict = r.failed!.problems!.filter(p => p.path.includes('dictionary'));
    expect(dict).toHaveLength(3);
    for (const p of dict) {
      expect(p).toEqual({ path: 'fields.status.dictionary.<值>', message: expect.stringContaining('<值> 不是标准枚举值（可选：created、') });
    }
    const text = JSON.stringify(r);
    for (const v of [...Object.values(wrong), 'dictionary.3', 'dictionary.21']) expect(text).not.toContain(v);
  });

  it('个别字段引用不存在的列：部分采用，带 partial 与 dropped，准确率按采用的 YAML 算', async () => {
    const c = caseNamed('dedupe-orders');
    const draft = perfectDraft(c);
    draft.fields = draft.fields.map(f => (f.field === 'paid_at' ? { ...f, expr: 'no_such_column' } : f));
    fakeLlm(setLlmFetch, () => json(draft));
    const r = await runCase(c, PROVIDER);
    // 采用的 YAML 里 paid_at 退回规则草稿：规则草稿没有它，于是删掉 → 期望 7 列里错 1 列、改动 1 项（加回 paid_at）
    const rulesYaml = draftMapping(c.profile, entityOf(c.entity)!);
    expect(parse(rulesYaml).fields).not.toHaveProperty('paid_at');
    expect(r).toEqual({
      name: 'dedupe-orders', accuracy: 6 / 7, correct: 6, expected: 7, edits: 1, partial: true, dropped: ['fields.paid_at'],
      fields: [
        { field: 'order_id', verdict: 'ok' },
        { field: 'customer_id', verdict: 'ok' },
        { field: 'status', verdict: 'ok' },
        { field: 'amount', verdict: 'ok' },
        { field: 'created_at', verdict: 'ok' },
        { field: 'paid_at', verdict: 'missing', expected: 'pay_paid_at' },
        { field: 'updated_at', verdict: 'ok' },
      ],
    });
    expect(r).not.toHaveProperty('failed');
  });

  it('模型把主键与外键对调（#1408）：评测与产品一样把表上下文传给 adoptModelDraft，主键字段改回源表主键 card_no 判 ok，对调的外键删掉判 missing，记部分采用', async () => {
    const c = caseNamed('membership-status');
    const draft = perfectDraft(c);
    // 期望是 membership_id → card_no、customer_id → member_id；模型把两者对调
    const swapped: Record<string, string> = { membership_id: 'member_id', customer_id: 'card_no' };
    draft.fields = draft.fields.map(f => (f.field in swapped ? { ...f, expr: swapped[f.field] } : f));
    fakeLlm(setLlmFetch, () => json(draft));
    const r = await runCase(c, PROVIDER);
    // 规则草稿没有 customer_id，对调的外键被删掉
    expect(parse(draftMapping(c.profile, entityOf(c.entity)!)).fields).not.toHaveProperty('customer_id');
    expect(r).toMatchObject({ name: 'membership-status', partial: true });
    expect(r).not.toHaveProperty('failed');
    expect(r.dropped).toEqual(['fields.membership_id', 'fields.customer_id']);
    expect(r.fields).toContainEqual({ field: 'membership_id', verdict: 'ok' });
    expect(r.fields).toContainEqual({ field: 'customer_id', verdict: 'missing', expected: 'member_id' });
  });

  it('redactIssues：引号片段、多余的内容换成 <值>，不带 hint 与行列', () => {
    expect(redactIssues([
      { line: 3, col: 5, path: 'fields.amount', message: '多余的内容：abc 123', hint: 'amount: x' },
      { line: 4, col: 1, path: 'fields.order_id', message: '没有列「秘密列」，也没有 "abc" 与 “啊”' },
      { line: 5, col: 1, path: 'fields.status.otherwise', message: 'foo bar 不是标准枚举值（可选：created、paid，或 null）' },
    ])).toEqual([
      { path: 'fields.amount', message: '多余的内容：<值>' },
      { path: 'fields.order_id', message: '没有列「<值>」，也没有 "<值>" 与 “<值>”' },
      { path: 'fields.status.otherwise', message: '<值> 不是标准枚举值（可选：created、paid，或 null）' },
    ]);
  });

  it('总体准确率按列加权，改动项数相加，按样例数分开计整份通过 / 部分采用 / 失败', () => {
    expect(summarize([
      { name: 'a', accuracy: 1, correct: 10, expected: 10, edits: 0 },
      { name: 'b', accuracy: 0, correct: 0, expected: 6, edits: 7, failed: { stage: 'model', message: 'x' } },
      { name: 'c', accuracy: 0.5, correct: 2, expected: 4, edits: 1, partial: true, dropped: ['fields.x'] },
    ])).toEqual({ accuracy: 12 / 20, correct: 12, expected: 20, edits: 8, full: 1, partial: 1, failed: 1 });
  });
});
