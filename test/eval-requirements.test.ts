// test/eval-requirements.test.ts —— 需求评测（#279，ADR-0041）：黄金集的期望都能对着固定上下文过校验、指标与标签都有、只引用目录里有的字段；
// runCase 用假 fetch 跑出的校验通过与结构命中：与期望一致、字段写错、不合 Schema，以及「做不到」的计分（#1210：期望做不到的样例给出 unsupported 算通过，
// 普通样例给出 unsupported 失败于 stage unsupported）；runPlanCase（#423，ADR-0050）用假模型选计划模式：
// 一致记对、不一致或解析失败记错，查看者条目用查看者目录，system 带与助手同源的 memberLimits(role)（#1405）；
// #1464 起带本条检索的歧义判定，结果带最后一次校验的 status，期望 clarify 的按 status 是 needs_clarification 记对，选模式文字与产品同源（纯函数，不读库）
import { afterEach, describe, expect, it } from 'vitest';
import { stringify } from 'yaml';
import { expand } from '../app/.server/catalog';
import { AGGREGATE_FNS, semanticHash, type PlanMode } from '../app/.server/catalog/plan';
import { CLAIM_TYPES } from '../app/lib/semantic-claims';
import { setLlmFetch } from '../app/.server/llm';
import { DSL_KINDS } from '../app/.server/pipeline/dsl';
import { CATALOG, CONTEXT, GOLDEN, GOLDEN_ALL } from '../scripts/eval-requirements/golden';
import { RETRIEVAL_CATALOG } from '../scripts/eval-requirements/retrieval-catalog';
import { retrieve } from '../scripts/eval-requirements/retrieval';
import { runCase, runPlanCase, planSystem, summarize } from '../scripts/eval-requirements/score';
import { fakeLlm, json, text } from './pipeline/llm-fixtures';
import { MAX_FIXES, memberLimits, planModeLines } from '../app/.server/assistant/loop';
import { PLAN_EXAMPLE, PLAN_MODE_RULE, VALIDATE_PLAN_DESCRIPTION } from '../app/.server/assistant/tools';

afterEach(() => { setLlmFetch(undefined); });

const PROVIDER = { baseUrl: 'https://llm.example.com/v1', model: 'test-model', apiKey: 'sk-eval-secret', source: 'platform' as const };

const caseNamed = (id: string) => GOLDEN.find(c => c.id === id)!;
const entryNamed = (id: string) => GOLDEN_ALL.find(g => g.id === id)!;
const clone = <T>(x: T): T => structuredClone(x);

describe('需求黄金集', () => {
  it('期望都能对着固定上下文过校验，指标与标签都有，引用的字段都在目录里', () => {
    expect(GOLDEN.length).toBeGreaterThanOrEqual(8);
    expect(new Set(GOLDEN.map(c => c.kind))).toEqual(new Set(['metric', 'tag']));
    expect(new Set(GOLDEN.map(c => c.id)).size).toBe(GOLDEN.length);
    for (const c of GOLDEN) {
      if (c.expectedUnsupported) continue; // 期望做不到的样例没有 expected
      const r = DSL_KINDS[c.kind].check(stringify(c.expected), CONTEXT);
      expect(r.ok ? [] : r.issues, c.id).toEqual([]);
      // 敏感字段不在目录里：期望只能用目录里有的字段
      if (r.ok) for (const f of DSL_KINDS[c.kind].dependencies(r.spec).fields) expect(expand(CATALOG, `field:${f.entity}.${f.field}`), `${c.id} ${f.entity}.${f.field}`).not.toBeNull();
    }
  });

  it('d 类的 hourly-orders、churn-forecast、revenue-yoy 是期望做不到的指标样例，没有 expected', () => {
    const ids = GOLDEN.filter(c => c.expectedUnsupported).map(c => c.id);
    expect(ids).toEqual(['churn-forecast', 'hourly-orders', 'revenue-yoy']);
    for (const id of ids) expect(caseNamed(id)).toEqual({ id, kind: 'metric', request: entryNamed(id).request, expectedUnsupported: true });
  });
});

describe('需求评测跑分', () => {
  it('指标：模型输出与期望一致时校验通过、命中率 1，消息与产品相同', async () => {
    const c = caseNamed('paid-revenue-by-city');
    // 模型答复是指标起草的输出形状（#1162）：spec 加 items / unknowns / unsupported；平铺的答复由宽松 Schema 放行（下一例）
    const { f } = fakeLlm(setLlmFetch, () => json({ spec: c.expected, items: [], unknowns: [], unsupported: [] }));
    const r = await runCase(PROVIDER, c);
    expect(r).toEqual({
      id: 'paid-revenue-by-city', kind: 'metric', valid: true, hits: 6, items: 6, hitRate: 1,
      structure: { kind: true, entity: true, measure: true, fields: true, filter: true, dimensions: true },
    });
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.messages[0].content).toContain('## capability:metric-dsl');
    expect(body.messages[1].content.endsWith(`# 需求\n\n${c.request}`)).toBe(true);
  });

  it('别名需求（pv-7d-alias）：起草目录带别名，发给模型的消息里有别名指向的字段条目与业务说明', async () => {
    const c = caseNamed('pv-7d-alias');
    const { f } = fakeLlm(setLlmFetch, () => json({ spec: c.expected, items: [], unknowns: [], unsupported: [] }));
    expect(await runCase(PROVIDER, c)).toMatchObject({ id: 'pv-7d-alias', kind: 'metric', valid: true, hitRate: 1 });
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    // 「PV」是挂在 field:event.event_type 上的别名（retrieval-catalog 的 ALIASES）：别名一路把它排进搜出的条目，业务说明才进得了上下文
    expect(body.messages[1].content).toContain('## field:event.event_type');
    expect(body.messages[1].content).toContain('业务说明：浏览是 view');
  });

  it('等价写法不扣分：eq 与单值 in、带基础实体前缀的字段、键的顺序', async () => {
    const c = caseNamed('paid-revenue-by-city');
    fakeLlm(setLlmFetch, () => json({
      dimensions: [{ path: 'order.customer_id->customer.city', name: 'customer_city' }],
      window: { days: 30, field: 'order.created_at' },
      filter: [{ value: ['paid'], op: 'in', field: 'status' }],
      measure: { field: 'amount', agg: 'sum' },
      base: 'order',
    }));
    expect(await runCase(PROVIDER, c)).toMatchObject({ valid: true, hits: 6, hitRate: 1 });
  });

  it('标签：模型输出与期望一致时命中率 1', async () => {
    const c = caseNamed('spend-tier');
    fakeLlm(setLlmFetch, () => json(c.expected));
    expect(await runCase(PROVIDER, c)).toEqual({
      id: 'spend-tier', kind: 'tag', valid: true, hits: 3, items: 3, hitRate: 1, structure: { kind: true, metrics: true, rules: true },
    });
  });

  it('度量字段写错：校验不过，度量与字段两项不命中', async () => {
    const c = caseNamed('avg-completed-order-amount');
    const draft = clone(c.expected) as { measure: { field: string } };
    draft.measure.field = 'pay_amount';
    fakeLlm(setLlmFetch, () => json(draft));
    const r = await runCase(PROVIDER, c);
    expect(r).toMatchObject({
      valid: false, hits: 4, items: 6, hitRate: 4 / 6,
      structure: { kind: true, entity: true, measure: false, fields: false, filter: true, dimensions: true },
      failed: { stage: 'definition', issues: expect.any(Number) },
    });
  });

  it('过滤取值写错、标签阈值写错：仍过校验，只有对应的项不命中', async () => {
    const metric = caseNamed('refund-rate');
    const draft = clone(metric.expected) as { measure: { numerator: { filter: { value: string }[] } } };
    draft.measure.numerator.filter[0]!.value = 'cancelled';
    fakeLlm(setLlmFetch, () => json(draft));
    expect(await runCase(PROVIDER, metric)).toMatchObject({ valid: true, hits: 5, hitRate: 5 / 6, structure: { measure: false } });

    const tag = caseNamed('churn-risk');
    fakeLlm(setLlmFetch, () => json({ ...tag.expected, rules: [{ value: 'at_risk', when: { gt: 60 } }] }));
    expect(await runCase(PROVIDER, tag)).toMatchObject({ valid: true, hits: 2, structure: { metrics: true, rules: false } });
  });

  it('只多一条过滤：仍过校验，只有过滤项不命中，字段项不重复计', async () => {
    const c = caseNamed('paid-revenue-by-city');
    const draft = clone(c.expected) as { filter: { field: string; op: string; value: unknown }[] };
    draft.filter.push({ field: 'channel', op: 'in', value: ['store'] });
    fakeLlm(setLlmFetch, () => json(draft));
    expect(await runCase(PROVIDER, c)).toMatchObject({ valid: true, hits: 5, hitRate: 5 / 6, structure: { filter: false, fields: true } });
  });

  it('模型返回不合 Schema：失败于模型调用，各项都不命中，Key 不出现在结果里', async () => {
    const c = caseNamed('order-count-90d');
    fakeLlm(setLlmFetch, () => json({ base: 'order' }));
    const r = await runCase(PROVIDER, c);
    expect(r).toMatchObject({ valid: false, hits: 0, items: 6, hitRate: 0, failed: { stage: 'model' } });
    expect(r.failed!.message).toContain('不符合 Schema');
    expect(JSON.stringify(r)).not.toContain(PROVIDER.apiKey);
  });

  it('期望做不到的标签样例：模型回顶层 unsupported 算通过，记下原因，不计结构项', async () => {
    const c = { id: 'tag-unsupported', kind: 'tag' as const, request: '按下个月的流失概率分层', expectedUnsupported: true };
    fakeLlm(setLlmFetch, () => json({ unsupported: ['平台不做预测'] }));
    expect(await runCase(PROVIDER, c)).toEqual({
      id: 'tag-unsupported', kind: 'tag', expectedUnsupported: true, valid: true, unsupported: ['平台不做预测'], structure: {}, hits: 0, items: 0, hitRate: 1,
    });
  });

  it('期望做不到的指标样例：unsupported 非空算通过；unsupported 为空、只给了定义算失败于定义校验', async () => {
    const c = caseNamed('churn-forecast');
    const spec = caseNamed('order-count-90d').expected;
    fakeLlm(setLlmFetch, () => json({ spec, items: [], unknowns: [], unsupported: ['预测流失概率'] }));
    expect(await runCase(PROVIDER, c)).toEqual({
      id: 'churn-forecast', kind: 'metric', expectedUnsupported: true, valid: true, unsupported: ['预测流失概率'], structure: {}, hits: 0, items: 0, hitRate: 1,
    });

    fakeLlm(setLlmFetch, () => json({ spec, items: [], unknowns: [], unsupported: [] }));
    const r = await runCase(PROVIDER, c);
    expect(r).toMatchObject({ valid: false, items: 0, failed: { stage: 'definition', message: '期望做不到，模型却给出了定义' } });
    expect(r.unsupported).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain(PROVIDER.apiKey);
  });

  it('期望做不到的指标样例：模型回空 spec 加 unsupported（含平铺、顶层只有 unsupported）算通过，不再失败于模型调用', async () => {
    const c = caseNamed('churn-forecast');
    for (const reply of [
      { spec: {}, items: [], unknowns: [], unsupported: ['预测流失概率'] },
      { unsupported: ['预测流失概率'] },
    ]) {
      fakeLlm(setLlmFetch, () => json(reply));
      expect(await runCase(PROVIDER, c)).toEqual({
        id: 'churn-forecast', kind: 'metric', expectedUnsupported: true, valid: true, unsupported: ['预测流失概率'], structure: {}, hits: 0, items: 0, hitRate: 1,
      });
    }
  });

  it('普通样例上模型回 unsupported：失败于「模型判断做不到」并带原因，不再报定义校验不过', async () => {
    const tag = caseNamed('spend-tier');
    fakeLlm(setLlmFetch, () => json({ unsupported: ['没有消费金额指标', '分档口径不明'] }));
    const r = await runCase(PROVIDER, tag);
    expect(r).toMatchObject({ valid: false, unsupported: ['没有消费金额指标', '分档口径不明'], hits: 0, items: 3, hitRate: 0, failed: { stage: 'unsupported' } });
    expect(r.failed!.message).toBe('模型判断做不到：没有消费金额指标；分档口径不明');
    expect(r.failed!.message).not.toContain('定义校验不过');

    // 指标：spec 照常按收拢后的定义计结构分
    const metric = caseNamed('paid-revenue-by-city');
    fakeLlm(setLlmFetch, () => json({ spec: metric.expected, items: [], unknowns: [], unsupported: ['按城市不行'] }));
    expect(await runCase(PROVIDER, metric)).toMatchObject({
      valid: false, hits: 6, items: 6, failed: { stage: 'unsupported', message: '模型判断做不到：按城市不行' },
    });

    // 指标 spec 为空对象、只有 unsupported（整条做不到，#1323）：同样记 unsupported 带原因，不再失败于模型调用
    fakeLlm(setLlmFetch, () => json({ spec: {}, items: [], unknowns: [], unsupported: ['目录里没有能算的'] }));
    expect(await runCase(PROVIDER, metric)).toMatchObject({
      valid: false, unsupported: ['目录里没有能算的'], failed: { stage: 'unsupported', message: '模型判断做不到：目录里没有能算的' },
    });
  });

  it('总体：混入期望做不到的样例时，通过率按样例数算，命中率不变', () => {
    const structure = {};
    const ordinary = [
      { id: 'a', kind: 'metric' as const, valid: true, structure, hits: 6, items: 6, hitRate: 1 },
      { id: 'b', kind: 'tag' as const, valid: false, structure, hits: 1, items: 3, hitRate: 1 / 3 },
    ];
    expect(summarize([
      ...ordinary,
      { id: 'c', kind: 'metric', expectedUnsupported: true, valid: true, unsupported: ['x'], structure, hits: 0, items: 0, hitRate: 1 },
    ])).toEqual({ cases: 3, valid: 2, validRate: 2 / 3, hits: 7, items: 9, hitRate: 7 / 9 });
  });

  it('总体：校验通过率按样例数，命中率按结构项加权', () => {
    const structure = {};
    expect(summarize([
      { id: 'a', kind: 'metric', valid: true, structure, hits: 6, items: 6, hitRate: 1 },
      { id: 'b', kind: 'tag', valid: false, structure, hits: 1, items: 3, hitRate: 1 / 3, failed: { stage: 'definition', message: 'x' } },
    ])).toEqual({ cases: 2, valid: 1, validRate: 0.5, hits: 7, items: 9, hitRate: 7 / 9 });
  });
});

describe('计划模式评测', () => {
  /** 合 Schema 的最小计划：模式可换，clarify 要带问题、unsupported 要带 reason */
  const plan = (mode: PlanMode, extra: Record<string, unknown> = {}) =>
    ({ schemaVersion: 1, mode, selected: [], request: { dimensions: [] }, steps: [], assumptions: [], questions: [], ...extra });

  /** 一条 selected 与能过结构校验的 steps（fetch 该条目、再 answer），selectedLine 的口径：版本与语义哈希照当前目录 */
  const pick = (id: string) => {
    const e = expand(RETRIEVAL_CATALOG, id)!;
    const versioned = e.kind === 'metric' || e.kind === 'tag' || e.kind === 'template';
    return {
      selected: [{ id, ...(versioned ? { version: e.version } : {}), semanticHash: semanticHash(e) }],
      steps: [{ id: 's1', action: 'fetch', inputs: [id] }, { id: 's2', action: 'answer', inputs: ['s1'] }],
    };
  };

  it('选模式文字与产品同源（#1464）：planSystem 带产品的 PLAN_MODE_RULE（经 planModeLines）与 validate_plan 的说明，去掉产品这两段后没有评测自己的模式定义行', () => {
    // PLAN_MODE_RULE 在字符串里出现的次数
    const count = (s: string, sub: string) => s.split(sub).length - 1;
    // 分析师（能起草）：systemPrompt 的 planModeLines 带进来，规则出现 2 次——一次自己带、一次在 validate_plan 说明里，与线上分析师一致
    const analyst = planSystem('analyst');
    expect(analyst).toContain(PLAN_MODE_RULE);
    expect(analyst).toContain(VALIDATE_PLAN_DESCRIPTION);
    expect(count(analyst, PLAN_MODE_RULE)).toBe(2);
    for (const line of planModeLines('analyst')) expect(analyst).toContain(line);
    // 查看者：规则只在 validate_plan 说明里出现 1 次（线上查看者的 systemPrompt 不带 planModeLines），评测自己也不再带
    const viewer = planSystem('viewer');
    expect(count(viewer, PLAN_MODE_RULE)).toBe(1);
    expect(planModeLines('viewer')).toEqual([]);
    // 两种角色：去掉产品的这两段文字后，剩下的没有评测自己的「- 模式：含义」定义行——产品改了规则而评测没跟上（或反过来）这里变红
    for (const s of [analyst, viewer]) {
      const rest = s.replaceAll(VALIDATE_PLAN_DESCRIPTION, '').replaceAll(PLAN_MODE_RULE, '');
      expect(rest).not.toMatch(/^- (reuse_result|draft_definition|draft_query|clarify|unsupported)：/m);
    }
  });

  it('带与线上同源的歧义判定（#1464）：选中没有默认指向的歧义组条目时 status 是 needs_clarification，期望 clarify 的按 status 记对（mode 不查）；对照：同一份计划在没判出歧义的 gmv-alias 上 status 不是 needs_clarification', async () => {
    const g = entryNamed('revenue-ambiguous'); // 期望 clarify：检索「营收」判出歧义
    const { ambiguity } = retrieve(g);
    const defaultTerms = new Set(ambiguity.defaults.map(d => d.term));
    const group = ambiguity.groups.find(gr => !defaultTerms.has(gr.term));
    expect(group).toBeDefined();
    const id = group!.candidates[0]!;
    // 模型选的是 reuse_result 而不是 clarify：mode 不是判对依据，validate_plan 判 needs_clarification 就记对（与对话评测同一判法）
    fakeLlm(setLlmFetch, () => json(plan('reuse_result', pick(id))));
    expect(await runPlanCase(PROVIDER, g)).toEqual({
      id: 'revenue-ambiguous', mode: 'reuse_result', expected: 'clarify', status: 'needs_clarification', correct: true, firstPass: true, passed: true, fixes: 0,
    });

    // 对照：同一份计划（fetch 再 answer）选 gmv-alias 的指标，没有歧义组 → status 不是 needs_clarification，mode 与期望一致才记对
    const g2 = entryNamed('gmv-alias');
    fakeLlm(setLlmFetch, () => json(plan('reuse_result', pick('metric:gross_revenue_30d'))));
    const r2 = await runPlanCase(PROVIDER, g2);
    expect(r2.status).not.toBe('needs_clarification');
    expect(r2).toMatchObject({ mode: 'reuse_result', expected: 'reuse_result', status: 'valid', correct: true, firstPass: true, fixes: 0 });
  });

  it('期望不是 clarify 的用例判出要追问记错（与对话评测一致，#1464）；模型调用失败 status 为 null', async () => {
    // gmv-alias 期望 reuse_result，模型选 draft_query：mode 不一致记错；若判出追问同样记错
    fakeLlm(setLlmFetch, () => json(plan('draft_query', pick('metric:gross_revenue_30d'))));
    expect(await runPlanCase(PROVIDER, entryNamed('gmv-alias'))).toMatchObject({ mode: 'draft_query', expected: 'reuse_result', status: 'valid', correct: false });

    fakeLlm(setLlmFetch, () => text('这不是 JSON'));
    expect(await runPlanCase(PROVIDER, entryNamed('gmv-alias'))).toMatchObject({ mode: null, status: null, correct: false, failed: { stage: 'model' } });
  });

  it('模式一致记对：user 消息带前 20 条目、可选中条目的版本与语义哈希、需求原文', async () => {
    const g = entryNamed('gmv-alias'); // 期望 reuse_result：gross_revenue_30d 挂着 GMV 别名
    const { received } = fakeLlm(setLlmFetch, () => json(plan('reuse_result')));
    expect(await runPlanCase(PROVIDER, g)).toEqual({ id: 'gmv-alias', mode: 'reuse_result', expected: 'reuse_result', status: 'valid', correct: true, firstPass: true, passed: true, fixes: 0 });
    const body = JSON.parse(JSON.stringify(received[0]!.body));
    expect(body.messages[0].content).toContain('reuse_result');
    expect(body.messages[0].content).toContain('unsupported');
    // Schema 的三个枚举字段要把可选值告诉模型，否则格式失败会混进模式正确率
    const system = body.messages[0].content as string;
    for (const fn of AGGREGATE_FNS) expect(system).toContain(fn);
    for (const { value } of [...CLAIM_TYPES.unit.values, ...CLAIM_TYPES.time_meaning.values]) expect(system).toContain(value);
    const user = body.messages[1].content as string;
    expect(user.endsWith(`# 需求\n\n${g.request}`)).toBe(true);
    expect(user).toContain('metric:gross_revenue_30d');
    expect(user).toContain(semanticHash(expand(RETRIEVAL_CATALOG, 'metric:gross_revenue_30d')!));
    // 与助手共用 validate_plan 的说明（含 PLAN_EXAMPLE）与完整计划结构（#1226）
    expect(system).toContain(VALIDATE_PLAN_DESCRIPTION);
    expect(system).toContain(JSON.stringify(PLAN_EXAMPLE));
    expect(system).toContain('schemaVersion');
  });

  it('查看者条目用查看者目录：消息里没有数据源与源表', async () => {
    const g = entryNamed('viewer-paid-revenue'); // 期望 reuse_result：revenue_paid_30d 查看者也可见
    const { received } = fakeLlm(setLlmFetch, () => json(plan('reuse_result')));
    expect(await runPlanCase(PROVIDER, g)).toEqual({ id: 'viewer-paid-revenue', mode: 'reuse_result', expected: 'reuse_result', status: 'valid', correct: true, firstPass: true, passed: true, fixes: 0 });
    expect(received[0]!.body.messages[1].content).not.toContain('source:');
    expect(received[0]!.body.messages[1].content).not.toContain('table:');
  });

  it('system 末尾带与助手同源的角色限制：查看者用例含 memberLimits(viewer) 的各句，分析师用例没有数据源那句（#1405）', async () => {
    const g = entryNamed('viewer-source-tables'); // 期望 unsupported：查看者看不到源表与血缘
    const { received } = fakeLlm(setLlmFetch, () => json(plan('unsupported', { reason: '查看者看不到数据源和源表，要由有相应权限的成员来看' })));
    expect(await runPlanCase(PROVIDER, g)).toEqual({ id: 'viewer-source-tables', mode: 'unsupported', expected: 'unsupported', status: 'unsupported', correct: true, firstPass: true, passed: true, fixes: 0 });
    const system = received[0]!.body.messages[0].content as string;
    for (const line of memberLimits('viewer')) expect(system).toContain(line);

    // 分析师与线上一样也带 memberLimits（只有「不能发布」一句），没有查看者的数据源那句
    // （PLAN_MODE_RULE 里也有「看不到数据源和源表」的字样，所以负断言按整句比对，不按短语）
    const { received: received2 } = fakeLlm(setLlmFetch, () => json(plan('reuse_result')));
    expect(await runPlanCase(PROVIDER, entryNamed('gmv-alias'))).toEqual({ id: 'gmv-alias', mode: 'reuse_result', expected: 'reuse_result', status: 'valid', correct: true, firstPass: true, passed: true, fixes: 0 });
    const analystSystem = received2[0]!.body.messages[0].content as string;
    expect(analystSystem).toContain(memberLimits('analyst')[0]);
    expect(analystSystem).not.toContain(memberLimits('viewer')[0]);
  });

  it('模式不一致记错；模型回的不是 JSON 记失败于模型调用；修正 MAX_FIXES 次仍不合格时 mode 为 null 也记错，Key 不出现在结果里', async () => {
    const g = entryNamed('gmv-alias');
    fakeLlm(setLlmFetch, () => json(plan('draft_query')));
    expect(await runPlanCase(PROVIDER, g)).toMatchObject({ mode: 'draft_query', expected: 'reuse_result', correct: false, firstPass: true, passed: true, fixes: 0 });

    fakeLlm(setLlmFetch, () => text('这不是 JSON'));
    const notJson = await runPlanCase(PROVIDER, g);
    expect(notJson).toMatchObject({ mode: null, expected: 'reuse_result', correct: false, firstPass: false, passed: false, fixes: 0, failed: { stage: 'model' } });
    expect(JSON.stringify(notJson)).not.toContain(PROVIDER.apiKey);

    // 缺必填项、不合 PLAN_SCHEMA：交给 validatePlan 报告并进修正回合，一直不改就在 1 + MAX_FIXES 次后停下
    const { received } = fakeLlm(setLlmFetch, () => json({ schemaVersion: 1, mode: 'reuse_result' }));
    const bad = await runPlanCase(PROVIDER, g);
    expect(received).toHaveLength(1 + MAX_FIXES);
    expect(bad).toMatchObject({ mode: null, expected: 'reuse_result', correct: false, firstPass: false, passed: false, fixes: MAX_FIXES, failed: { stage: 'plan' } });
    expect(JSON.stringify(bad)).not.toContain(PROVIDER.apiKey);

    // 合 Schema 但步骤引用不存在的步骤：validatePlan 解析不出计划
    fakeLlm(setLlmFetch, () => json(plan('clarify', { questions: ['按哪个口径？'], steps: [{ id: 's1', action: 'answer', inputs: ['nope'] }] })));
    const broken = await runPlanCase(PROVIDER, g);
    expect(broken).toMatchObject({ mode: null, status: 'invalid', correct: false, passed: false, failed: { stage: 'plan' } });
    expect(broken.failed!.message).toContain('inputs 引用了不存在的步骤或条目');
  });

  it('首次不合格时把 validate_plan 的结果与上一份答复回给模型，修正后合格即停、模式按最后一份计', async () => {
    const g = entryNamed('gmv-alias');
    const { received } = fakeLlm(setLlmFetch, n => json(n === 1 ? {} : plan('reuse_result')));
    expect(await runPlanCase(PROVIDER, g)).toEqual({ id: 'gmv-alias', mode: 'reuse_result', expected: 'reuse_result', status: 'valid', correct: true, firstPass: false, passed: true, fixes: 1 });
    expect(received).toHaveLength(2);
    const messages = received[1]!.body.messages as { role: string; content: string }[];
    expect(messages).toHaveLength(4);
    expect(messages[2]).toEqual({ role: 'assistant', content: '{}' });
    expect(messages[3]!.role).toBe('user');
    expect(messages[3]!.content).toContain('status: invalid');
  });
});
