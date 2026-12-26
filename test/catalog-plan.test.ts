// test/catalog-plan.test.ts —— 分析计划校验 validatePlan()（ADR-0050，#409 / #410）：纯函数，不起库。
// 结构校验（JSON Schema 与步骤业务检查、动作受控枚举）、硬性检查（本次检索、可见目录、版本、语义哈希；excluded 只查本次检索与不与 selected 重复，#539）、
// 口径检查（单位 / 时间含义 / 含税 / 扣退款 / 币种对 reuse_result 与 draft_query 选中的指标，窗口只对 reuse_result，#1184）、可加性与平台能力检查（#410）。
// 复用口径完全吻合（#1471）：reuse_result 选标签比档位（子集）与经依赖指标的窗口、选指标比度量与过滤；校验通过的计划由代码把检索到、
// 口径不吻合的同类条目补进 excluded（#1471 验收 2）。
// 口径用例的固定目录是检索黄金集的 RETRIEVAL_CATALOG（「营收」别名挂在 revenue_30d 等指标上），
// 成员声明与可加性的用例手工构造 CatalogInput（不动黄金集的目录）
import { describe, expect, it } from 'vitest';
import { buildCatalog, type Catalog, type MetricEntry } from '../app/.server/catalog';
import type { Ambiguity, AmbiguityGroup } from '../app/.server/catalog/ambiguity';
import type { MissingTerm } from '../app/.server/catalog/missing-concepts';
import { planRetrievedIds, semanticHash, validatePlan, type AnalysisPlan } from '../app/.server/catalog/plan';
import { planCardView } from '../app/.server/assistant/plan-card';
import type { Concept } from '../app/.server/knowledge/concepts';
import type { Claim } from '../app/.server/knowledge/catalog';
import { RETRIEVAL_CATALOG } from '../scripts/eval-requirements/retrieval-catalog';

const SPACE = '00000000-0000-0000-0000-00000000000a';
const entryOf = (c: Catalog, id: string) => c.entries.find(e => e.id === id)!;

/** 一份选了 id 的合法 reuse_result 计划：id 在检索结果里、版本与语义哈希都对；over 整块覆盖某个字段 */
function planOf(id = 'metric:revenue_30d', over: Partial<AnalysisPlan> = {}): AnalysisPlan {
  const e = entryOf(RETRIEVAL_CATALOG, id) as MetricEntry;
  return {
    schemaVersion: 1,
    mode: 'reuse_result',
    selected: [{ id, version: e.version, semanticHash: semanticHash(e) }],
    request: { dimensions: [] },
    steps: [{ id: 's1', action: 'answer', inputs: [id] }],
    assumptions: [],
    questions: [],
    ...over,
  };
}

const check = (input: unknown, retrieved: ReadonlySet<string> = new Set(['metric:revenue_30d'])) =>
  validatePlan(input, { catalog: RETRIEVAL_CATALOG, retrieved });

/** 挂了成员口径声明的目录：rev 的定义与 RETRIEVAL_CATALOG 里 revenue_30d 相同（窗口 created_at 30 天），版本是 3；口径检查与 #1438 的假设用例共用 */
const claimedCatalog = (claims: Claim[]): Catalog => buildCatalog({
  definitions: [{ kind: 'metric', key: 'rev', version: 3, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n', spaceId: SPACE }],
  knowledge: { byTarget: new Map([['metric:rev', { claims }]]) },
});
const claimedPlan = (c: Catalog, request: AnalysisPlan['request']): AnalysisPlan => ({
  schemaVersion: 1,
  mode: 'reuse_result',
  selected: [{ id: 'metric:rev', version: 3, semanticHash: semanticHash(entryOf(c, 'metric:rev')) }],
  request,
  steps: [],
  assumptions: [],
  questions: [],
});
const checkClaimed = (c: Catalog, plan: AnalysisPlan, ambiguity?: Ambiguity, memberText?: string) =>
  validatePlan(plan, {
    catalog: c,
    retrieved: new Set(['metric:rev']),
    ...(ambiguity && { ambiguity }),
    ...(memberText && { memberText }),
  });

describe('分析计划校验 validatePlan()：结构', () => {
  it('缺字段、未知 mode、unit / timeMeaning 不在登记值里都返回 invalid，问题带 JSON 路径，plan 为 null', () => {
    const { mode: _mode, ...noMode } = planOf();
    const missing = check(noMode);
    expect(missing.status).toBe('invalid');
    expect(missing.plan).toBeNull();
    expect(missing.issues.some(i => i.message === '缺少 mode')).toBe(true);

    const badMode = check(planOf(undefined, { mode: 'run_sql' as AnalysisPlan['mode'] }));
    expect(badMode.status).toBe('invalid');
    expect(badMode.plan).toBeNull();
    expect(badMode.issues.some(i => i.path === 'mode' && i.message.includes('reuse_result'))).toBe(true);

    const badUnit = check(planOf(undefined, { request: { dimensions: [], unit: 'kg' as never } }));
    expect(badUnit.status).toBe('invalid');
    expect(badUnit.issues.some(i => i.path === 'request.unit')).toBe(true);

    const badTime = check(planOf(undefined, { request: { dimensions: [], timeMeaning: 'whenever' as never } }));
    expect(badTime.status).toBe('invalid');
    expect(badTime.issues.some(i => i.path === 'request.timeMeaning')).toBe(true);
  });

  it('clarify 没有问题、unsupported 没有原因返回 invalid', () => {
    const clarify = check(planOf(undefined, { mode: 'clarify', questions: [] }));
    expect(clarify.status).toBe('invalid');
    expect(clarify.plan).toBeNull();
    expect(clarify.issues.some(i => i.path === 'questions' && i.message === '不能为空')).toBe(true);

    const unsupported = check(planOf(undefined, { mode: 'unsupported' }));
    expect(unsupported.status).toBe('invalid');
    expect(unsupported.plan).toBeNull();
    expect(unsupported.issues.some(i => i.message.includes('reason'))).toBe(true);
  });

  it('步骤 id 重复、inputs 引用不存在的步骤或条目、引用自己或后面的步骤（成环）都返回 invalid', () => {
    const dup = check(planOf(undefined, { steps: [
      { id: 's1', action: 'answer', inputs: ['metric:revenue_30d'] }, { id: 's1', action: 'filter', inputs: ['metric:revenue_30d'] },
    ] }));
    expect(dup.status).toBe('invalid');
    expect(dup.plan).toBeNull();
    expect(dup.issues.some(i => i.path === 'steps.1.id' && i.message.includes('重复'))).toBe(true);

    const missing = check(planOf(undefined, { steps: [{ id: 's1', action: 'answer', inputs: ['nope'] }] }));
    expect(missing.status).toBe('invalid');
    expect(missing.issues.some(i => i.path === 'steps.0.inputs.0' && i.message.includes('nope'))).toBe(true);

    const cycle = check(planOf(undefined, { steps: [
      { id: 'a', action: 'filter', inputs: ['b'] }, { id: 'b', action: 'filter', inputs: ['a'] },
    ] }));
    expect(cycle.status).toBe('invalid');
    expect(cycle.issues.some(i => i.path === 'steps.0.inputs.0' && i.message.includes('环'))).toBe(true);

    const self = check(planOf(undefined, { steps: [{ id: 'a', action: 'answer', inputs: ['a'] }] }));
    expect(self.status).toBe('invalid');
    expect(self.issues.some(i => i.path === 'steps.0.inputs.0' && i.message.includes('环'))).toBe(true);
  });

  it('合法的计划原样解析回 plan', () => {
    const plan = planOf();
    const r = check(plan);
    expect(r.status).toBe('valid');
    expect(r.issues).toEqual([]);
    expect(r.plan).toEqual(plan);
  });

  it('带 rationale 的合法计划原样解析回 plan；rationale 不是字符串或是空串返回 invalid，path 是 rationale', () => {
    const plan = planOf(undefined, { rationale: '成员问的是近 30 天的营收，revenue_30d 的窗口与口径正好对上' });
    const r = check(plan);
    expect(r.status).toBe('valid');
    expect(r.issues).toEqual([]);
    expect(r.plan).toEqual(plan);

    const notString = check(planOf(undefined, { rationale: 1 as unknown as string }));
    expect(notString.status).toBe('invalid');
    expect(notString.plan).toBeNull();
    expect(notString.issues.some(i => i.path === 'rationale')).toBe(true);

    const empty = check(planOf(undefined, { rationale: '' }));
    expect(empty.status).toBe('invalid');
    expect(empty.plan).toBeNull();
    expect(empty.issues.some(i => i.path === 'rationale')).toBe(true);
  });
});

describe('分析计划校验 validatePlan()：硬性检查', () => {
  const hashOf = (id: string) => semanticHash(entryOf(RETRIEVAL_CATALOG, id));
  /** 换掉选中条目的某一项，其余保持合法 */
  const select = (s: Partial<AnalysisPlan['selected'][number]>) => ({ ...planOf(), selected: [{ ...planOf().selected[0]!, ...s }] });

  it('选中的 id 不在本次检索结果里、不在可见目录里时返回 invalid，问题带 entryId 与哪一项不符', () => {
    const notRetrieved = validatePlan(planOf(), { catalog: RETRIEVAL_CATALOG, retrieved: new Set() });
    expect(notRetrieved.status).toBe('invalid');
    expect(notRetrieved.issues).toEqual([{ path: 'selected.0.id', entryId: 'metric:revenue_30d', message: '选中的条目不在本次检索结果里' }]);

    const absent = validatePlan({ ...planOf(), selected: [{ id: 'metric:nope', semanticHash: 'x' }], steps: [] },
      { catalog: RETRIEVAL_CATALOG, retrieved: new Set(['metric:nope']) });
    expect(absent.status).toBe('invalid');
    expect(absent.issues).toEqual([{ path: 'selected.0.id', entryId: 'metric:nope', message: '选中的条目不在可见目录里（无权限、未发布或已停用）', kind: 'hidden' }]);
  });

  it('只有「不在可见目录里」的问题带 kind: hidden，别的问题（不在本次检索结果里）不带（#930）', () => {
    const absent = validatePlan({ ...planOf(), selected: [{ id: 'metric:nope', semanticHash: 'x' }], steps: [] },
      { catalog: RETRIEVAL_CATALOG, retrieved: new Set(['metric:nope']) });
    expect(absent.issues.map(i => i.kind)).toEqual(['hidden']);

    const notRetrieved = validatePlan(planOf(), { catalog: RETRIEVAL_CATALOG, retrieved: new Set() });
    expect(notRetrieved.issues).toHaveLength(1);
    expect(notRetrieved.issues[0]).not.toHaveProperty('kind');
  });

  it('excluded 的 id 不在本次检索结果里返回 invalid（path excluded.N.id、带 entryId）；在检索结果里就合法、不查可见目录；与 selected 重复、缺 reason、步骤 inputs 引用 excluded 的条目都 invalid（#539）', () => {
    // 不在检索结果里（默认 retrieved 只有选中的 revenue_30d）
    const notRetrieved = check(planOf(undefined, { excluded: [{ id: 'metric:revenue_paid_30d', reason: '按支付时间统计，与问的下单时间不符' }] }));
    expect(notRetrieved.status).toBe('invalid');
    expect(notRetrieved.issues).toEqual([{ path: 'excluded.0.id', entryId: 'metric:revenue_paid_30d', message: '排除的条目不在本次检索结果里' }]);

    // 在检索结果里就合法：excluded 只是说明，不查可见目录、版本与哈希（metric:ghost 不在目录里也 valid）；
    // planRetrievedIds 给 selected 与 excluded 的 id 并集，读回重新校验（卡片 / 存草稿 / 填工作台）都拿它当检索结果
    const withBoth = validatePlan(planOf(undefined, {
      excluded: [{ id: 'metric:revenue_paid_30d', reason: '按支付时间统计，与问的下单时间不符' }, { id: 'metric:ghost', reason: '口径与提问不符' }],
    }), { catalog: RETRIEVAL_CATALOG, retrieved: new Set(['metric:revenue_30d', 'metric:revenue_paid_30d', 'metric:ghost']) });
    expect(withBoth).toMatchObject({ status: 'valid', issues: [] });
    expect(planRetrievedIds(withBoth.plan!)).toEqual(new Set(['metric:revenue_30d', 'metric:revenue_paid_30d', 'metric:ghost']));

    // 同一条目不能既选中又排除（id 在检索结果里，只报重复这一条）
    const dup = check(planOf(undefined, { excluded: [{ id: 'metric:revenue_30d', reason: '窗口对不上' }] }));
    expect(dup.status).toBe('invalid');
    expect(dup.issues).toEqual([{ path: 'excluded.0.id', entryId: 'metric:revenue_30d', message: '同一条目不能既选中又排除' }]);

    // items 缺 reason：结构不合法，plan 为 null
    const noReason = check(planOf(undefined, { excluded: [{ id: 'metric:revenue_paid_30d' } as { id: string; reason: string }] }));
    expect(noReason.status).toBe('invalid');
    expect(noReason.plan).toBeNull();
    expect(noReason.issues.some(i => i.path === 'excluded.0' && i.message === '缺少 reason')).toBe(true);

    // 步骤 inputs 不能引用被排除的条目（entryIds 只算 selected）
    const referenced = validatePlan({
      ...planOf(), excluded: [{ id: 'metric:revenue_paid_30d', reason: '口径与提问不符' }],
      steps: [{ id: 's1', action: 'answer', inputs: ['metric:revenue_paid_30d'] }],
    }, { catalog: RETRIEVAL_CATALOG, retrieved: new Set(['metric:revenue_30d', 'metric:revenue_paid_30d']) });
    expect(referenced.status).toBe('invalid');
    expect(referenced.plan).toBeNull();
    expect(referenced.issues.some(i => i.path === 'steps.0.inputs.0' && i.message.includes('不存在的步骤或条目'))).toBe(true);
  });

  it('版本不一致、指标没带 version 返回 invalid；字段没有版本，带了也忽略', () => {
    const wrong = check(select({ version: 2 }));
    expect(wrong.status).toBe('invalid');
    expect(wrong.issues.some(i => i.path === 'selected.0.version' && i.entryId === 'metric:revenue_30d'
      && i.message.includes('v2') && i.message.includes('v1'))).toBe(true);

    const none = check(select({ version: undefined }));
    expect(none.status).toBe('invalid');
    expect(none.issues.some(i => i.path === 'selected.0.version' && i.message.includes('必须带 version'))).toBe(true);

    const field = validatePlan({ ...planOf(), selected: [{ id: 'field:order.amount', version: 9, semanticHash: hashOf('field:order.amount') }], steps: [] },
      { catalog: RETRIEVAL_CATALOG, retrieved: new Set(['field:order.amount']) });
    expect(field.status).toBe('valid');
    expect(field.issues).toEqual([]);
  });

  it('语义哈希与当前目录不一致返回 invalid；哈希忽略统计、对业务知识敏感', () => {
    const wrong = check(select({ semanticHash: hashOf('metric:revenue_paid_30d') }));
    expect(wrong.status).toBe('invalid');
    expect(wrong.issues.some(i => i.path === 'selected.0.semanticHash' && i.message.includes('语义哈希'))).toBe(true);

    const yaml = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
    const definition = { kind: 'metric' as const, key: 'rev', version: 1, yaml, spaceId: SPACE };
    const plain = buildCatalog({ definitions: [definition] });
    const withStats = buildCatalog({ definitions: [definition], entityStats: [{ entity: 'order', rows: 32000, at: '2024-12-01T00:00:00.000Z' }] });
    const aliased = buildCatalog({ definitions: [definition], knowledge: { byTarget: new Map([['metric:rev', { aliases: ['营收'] }]]) } });
    expect(semanticHash(entryOf(withStats, 'entity:order'))).toBe(semanticHash(entryOf(plain, 'entity:order')));
    expect(semanticHash(entryOf(aliased, 'metric:rev'))).not.toBe(semanticHash(entryOf(plain, 'metric:rev')));
  });

  it('selected 里的业务概念返回 invalid：message 列出关联的指标 / 标签（名称与 id），没有关联时带 next 提示先起草；概念只在 excluded 或只作为检索结果不报错（#1638）', () => {
    // 黄金集目录没有概念（评测租户也没有），目录手工拼：一条指标、一个标签、两个概念
    const VIP = '00000000-0000-4000-8000-000000000001';
    const BARE = '00000000-0000-4000-8000-000000000002';
    const concept = (over: Partial<Concept & { needsReview: boolean }>): Concept & { needsReview: boolean } => ({
      id: '00000000-0000-4000-8000-00000000000f', tenantId: 'acme', conceptId: VIP, name: '概念', definition: null,
      relatedIds: [], basedOn: [], createdByEmail: 'an@acme.com', createdAt: new Date(0), retiredAt: null, retiredByEmail: null,
      needsReview: false, ...over,
    });
    const c = buildCatalog({
      definitions: [
        { kind: 'metric', key: 'rev', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n', spaceId: SPACE },
        { kind: 'tag', key: 'spender', version: 1, yaml: 'metric: rev\nrules:\n  - { value: high, when: { gte: 1000 } }\ndefault: low\n', spaceId: SPACE },
      ],
      concepts: [
        concept({ conceptId: VIP, name: '高价值客户', definition: '近一年消费最多的客户', relatedIds: ['metric:rev', 'tag:spender'] }),
        concept({ conceptId: BARE, name: '未关联概念', relatedIds: [] }),
      ],
    });
    const conceptPlan = (id: string): AnalysisPlan => {
      const e = entryOf(c, id);
      return {
        schemaVersion: 1, mode: 'reuse_result',
        selected: [{ id, ...('version' in e ? { version: e.version } : {}), semanticHash: semanticHash(e) }],
        request: { dimensions: [] }, steps: [], assumptions: [], questions: [],
      };
    };
    const checkConcept = (plan: AnalysisPlan, retrieved: string[]) =>
      validatePlan(plan, { catalog: c, retrieved: new Set(retrieved) });

    // 有关联的指标与标签：message 列出名称与 id（概念在目录里、语义哈希也对，只报「不能当度量」这一条）
    const related = checkConcept(conceptPlan(`concept:${VIP}`), [`concept:${VIP}`]);
    expect(related.status).toBe('invalid');
    expect(related.issues).toEqual([{
      path: 'selected.0.id',
      entryId: `concept:${VIP}`,
      message: '「高价值客户」是业务概念，不能当作度量计算；请改选它关联的指标 rev（metric:rev）、标签 spender（tag:spender）',
    }]);

    // 没有关联的指标或标签：提示先起草（next 指向 draft_definition）
    const bare = checkConcept(conceptPlan(`concept:${BARE}`), [`concept:${BARE}`]);
    expect(bare.status).toBe('invalid');
    expect(bare.issues).toEqual([{
      path: 'selected.0.id',
      entryId: `concept:${BARE}`,
      message: '「未关联概念」是业务概念，还没有关联的指标或标签，不能计算',
      next: expect.stringContaining('draft_definition'),
    }]);

    // 概念只在 excluded、或只作为检索结果没被选中：不因概念报错
    const onlyExcluded = checkConcept(conceptPlan('metric:rev'), ['metric:rev', `concept:${VIP}`, `concept:${BARE}`]);
    expect(onlyExcluded.status).toBe('valid');
    expect(onlyExcluded.issues).toEqual([]);
    const withExcluded = validatePlan(
      { ...conceptPlan('metric:rev'), excluded: [{ id: `concept:${VIP}`, reason: '按含义追问后再定' }] },
      { catalog: c, retrieved: new Set(['metric:rev', `concept:${VIP}`]) },
    );
    expect(withExcluded.status).toBe('valid');
    expect(withExcluded.issues).toEqual([]);
  });
});

describe('分析计划校验 validatePlan()：口径检查', () => {
  it('reuse_result 选 revenue_30d（下单时间）而要求 pay_time 时返回 invalid，next 提示改选定义或 draft_definition', () => {
    const r = check(planOf(undefined, { request: { dimensions: [], timeMeaning: 'pay_time' } }));
    expect(r.status).toBe('invalid');
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ path: 'request.timeMeaning', entryId: 'metric:revenue_30d' });
    expect(r.issues[0]!.message).toContain('时间含义');
    expect(r.issues[0]!.message).toContain('支付时间');
    expect(r.issues[0]!.message).toContain('下单时间');
    expect(r.issues[0]!.next).toContain('draft_definition');
    expect(r.plan).not.toBeNull();
  });

  it('要求了单位而指标的 unit 是派生的 unknown（knowledge 没声明）时不追问：派生的 unknown 不算「未声明」（#1475）', () => {
    const r = check(planOf(undefined, { request: { dimensions: [], unit: 'currency_major' } }));
    expect(r.status).toBe('valid');
    expect(r.issues).toEqual([]);
    expect(r.clarifyNeeded).toBe(false);
    // 有原话也一样：原话点了单位、knowledge 没声明仍不追问（追问也补不出声明）
    const withText = validatePlan(planOf(undefined, { request: { dimensions: [], unit: 'currency_major' } }),
      { catalog: RETRIEVAL_CATALOG, retrieved: new Set(['metric:revenue_30d']), memberText: '金额单位要元' });
    expect(withText.status).toBe('valid');
    expect(withText.clarifyNeeded).toBe(false);
  });

  it('knowledge 声明 unit unknown、request 要求单位时仍追问（成员声明为未知，#1475 保持现有行为）', () => {
    const c = claimedCatalog([{ type: 'unit', value: 'unknown' }]);
    const r = checkClaimed(c, claimedPlan(c, { dimensions: [], unit: 'currency_major' }));
    expect(r.status).toBe('needs_clarification');
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.path).toBe('request.unit');
    expect(r.issues[0]!.message).toContain('成员声明为未知');
    expect(r.issues[0]!.next).toContain('追问');
    expect(r.clarifyNeeded).toBe(true);
  });

  it('口径声明需复核（原值在 previous）时返回 needs_clarification，message 带原值', () => {
    const c = claimedCatalog([{ type: 'unit', value: 'unknown', previous: 'currency_major', needsReview: true }]);
    const r = checkClaimed(c, claimedPlan(c, { dimensions: [], unit: 'currency_major' }));
    expect(r.status).toBe('needs_clarification');
    expect(r.issues[0]!.message).toContain('需复核');
    expect(r.issues[0]!.message).toContain('主币种单位');
  });

  it('成员写了口径声明且与要求一致时返回 valid；成员声明覆盖系统派生', () => {
    const c = claimedCatalog([{ type: 'unit', value: 'currency_major' }, { type: 'time_meaning', value: 'pay_time' }]);
    const agree = checkClaimed(c, claimedPlan(c, { dimensions: [], unit: 'currency_major', timeMeaning: 'pay_time' }));
    expect(agree.status).toBe('valid');
    expect(agree.issues).toEqual([]);
    // 窗口是 created_at（系统派生下单时间），成员声明了 pay_time：要求 pay_time 合、要求 order_time 不合
    expect(checkClaimed(c, claimedPlan(c, { dimensions: [], timeMeaning: 'order_time' })).status).toBe('invalid');
  });

  it('要求的窗口天数与定义的窗口不同时返回 invalid；相同或没提则无事', () => {
    const seven = check(planOf(undefined, { request: { dimensions: [], windowDays: 7 } }));
    expect(seven.status).toBe('invalid');
    expect(seven.issues[0]!.message).toContain('7');
    expect(seven.issues[0]!.message).toContain('30');
    expect(check(planOf(undefined, { request: { dimensions: [], windowDays: 30 } })).status).toBe('valid');
  });

  it('要求不含税而选中的指标声明含税时，reuse_result 与 draft_query 都返回 invalid，next 提示 draft_definition（#1184）', () => {
    const c = claimedCatalog([{ type: 'tax_included', value: 'yes' }]);
    for (const mode of ['reuse_result', 'draft_query'] as const) {
      const r = checkClaimed(c, { ...claimedPlan(c, { dimensions: [], taxIncluded: 'no' }), mode });
      expect(r.status, mode).toBe('invalid');
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]).toMatchObject({ path: 'request.taxIncluded', entryId: 'metric:rev' });
      expect(r.issues[0]!.message).toContain('含税');
      expect(r.issues[0]!.next).toContain('改为 draft_definition 起草新定义');
    }
  });

  it('不提含税 / 扣退款 / 币种要求时结果不变：声明含税的指标在 reuse_result 与 draft_query 下都 valid（#1184）', () => {
    const c = claimedCatalog([{ type: 'tax_included', value: 'yes' }, { type: 'refund_deducted', value: 'no' }, { type: 'currency', value: 'USD' }]);
    for (const mode of ['reuse_result', 'draft_query'] as const) {
      const r = checkClaimed(c, { ...claimedPlan(c, { dimensions: [] }), mode });
      expect(r.status, mode).toBe('valid');
      expect(r.issues).toEqual([]);
    }
  });

  it('draft_query 选中扣退款声明需复核的指标、要求不扣退款时返回 needs_clarification（#1184）', () => {
    const c = claimedCatalog([{ type: 'refund_deducted', value: 'unknown', previous: 'yes', needsReview: true }]);
    const r = checkClaimed(c, { ...claimedPlan(c, { dimensions: [], refundDeducted: 'no' }), mode: 'draft_query' });
    expect(r.status).toBe('needs_clarification');
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]!.path).toBe('request.refundDeducted');
    expect(r.issues[0]!.message).toContain('需复核');
    expect(r.issues[0]!.next).toContain('追问');
  });

  it('币种要求与声明不同返回 invalid；声明「不适用」的含税 / 扣退款 / 币种视为相容（#1184）', () => {
    const usd = claimedCatalog([{ type: 'currency', value: 'USD' }]);
    const r = checkClaimed(usd, { ...claimedPlan(usd, { dimensions: [], currency: 'CNY' }), mode: 'draft_query' });
    expect(r.status).toBe('invalid');
    expect(r.issues[0]!.path).toBe('request.currency');

    const na = claimedCatalog([
      { type: 'tax_included', value: 'not_applicable' },
      { type: 'refund_deducted', value: 'not_applicable' },
      { type: 'currency', value: 'not_applicable' },
    ]);
    for (const mode of ['reuse_result', 'draft_query'] as const) {
      const ok = checkClaimed(na, { ...claimedPlan(na, { dimensions: [], taxIncluded: 'no', refundDeducted: 'yes', currency: 'CNY' }), mode });
      expect(ok.status, mode).toBe('valid');
    }
  });

  it('draft_query 也比较单位 / 时间含义，但不比较窗口天数（#1184）', () => {
    const c = claimedCatalog([]);
    const seven = checkClaimed(c, { ...claimedPlan(c, { dimensions: [], windowDays: 7 }), mode: 'draft_query' });
    expect(seven.status).toBe('valid');
    const pay = checkClaimed(c, { ...claimedPlan(c, { dimensions: [], timeMeaning: 'pay_time' }), mode: 'draft_query' });
    expect(pay.status).toBe('invalid');
    expect(pay.issues[0]!.path).toBe('request.timeMeaning');
  });

  it('draft_definition 模式不做口径检查；clarify / unsupported 的合法计划分别是 needs_clarification / unsupported', () => {
    const draft = check(planOf(undefined, { mode: 'draft_definition', request: { dimensions: [], timeMeaning: 'pay_time' } }));
    expect(draft.status).toBe('valid');
    expect(draft.issues).toEqual([]);

    const clarify = check(planOf(undefined, { mode: 'clarify', questions: ['按哪个时间算？'] }));
    expect(clarify.status).toBe('needs_clarification');
    expect(clarify.issues).toEqual([]);

    const unsupported = check(planOf(undefined, { mode: 'unsupported', reason: 'DSL 只能算到统一消费者粒度', selected: [], steps: [] }));
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.issues).toEqual([]);
  });
});

describe('分析计划校验 validatePlan()：复用口径完全吻合（#1471）', () => {
  it('reuse_result 选标签：要求的档位是标签已有档位的子集时 valid；缺档返回 invalid、path 是 request.tiers、message 写差在哪', () => {
    const hit = check(planOf('tag:high_spender', { request: { dimensions: [], tiers: ['high'] } }), new Set(['tag:high_spender']));
    expect(hit.status).toBe('valid');
    expect(hit.issues).toEqual([]);
    const miss = check(planOf('tag:high_spender', { request: { dimensions: [], tiers: ['high', 'mid', 'low'] } }), new Set(['tag:high_spender']));
    expect(miss.status).toBe('invalid');
    expect(miss.issues[0]).toMatchObject({ path: 'request.tiers', entryId: 'tag:high_spender', next: '改选口径匹配的定义，或改为 draft_definition 起草新定义' });
    expect(miss.issues[0]!.message).toContain('3 档');
    expect(miss.issues[0]!.message).toContain('mid');
    expect(miss.issues[0]!.message).toContain('low');
  });

  it('reuse_result 选标签：窗口天数经标签依赖的指标去比，不同 invalid、相同或没提无事', () => {
    const mismatch = check(planOf('tag:high_spender', { request: { dimensions: [], windowDays: 90 } }), new Set(['tag:high_spender']));
    expect(mismatch.status).toBe('invalid');
    expect(mismatch.issues[0]).toMatchObject({ path: 'request.windowDays', entryId: 'tag:high_spender' });
    expect(mismatch.issues[0]!.message).toContain('90');
    expect(mismatch.issues[0]!.message).toContain('30');
    expect(check(planOf('tag:high_spender', { request: { dimensions: [], windowDays: 30 } }), new Set(['tag:high_spender'])).status).toBe('valid');
    expect(check(planOf('tag:high_spender'), new Set(['tag:high_spender'])).status).toBe('valid');
  });

  it('reuse_result 选指标：度量与定义不同返回 invalid（path request.measure），相同或没提无事', () => {
    expect(check(planOf(undefined, { request: { dimensions: [], measure: 'sum(amount)' } })).status).toBe('valid');
    const miss = check(planOf(undefined, { request: { dimensions: [], measure: 'count()' } }));
    expect(miss.status).toBe('invalid');
    expect(miss.issues[0]).toMatchObject({ path: 'request.measure', entryId: 'metric:revenue_30d' });
    expect(miss.issues[0]!.message).toContain('count()');
    expect(miss.issues[0]!.message).toContain('sum(amount)');
  });

  it('reuse_result 选指标：过滤与定义不同（含定义没有过滤）返回 invalid（path request.filter），相同无事', () => {
    // revenue_30d 的过滤：status in [paid, shipped, completed]
    const same = check(planOf(undefined, { request: { dimensions: [], filter: [{ field: 'status', op: 'in', value: ['paid', 'shipped', 'completed'] }] } }));
    expect(same.status).toBe('valid');
    const diff = check(planOf(undefined, { request: { dimensions: [], filter: [{ field: 'status', op: 'in', value: ['paid'] }] } }));
    expect(diff.status).toBe('invalid');
    expect(diff.issues[0]).toMatchObject({ path: 'request.filter', entryId: 'metric:revenue_30d' });
    // item_revenue_30d 没有过滤，要求了过滤就是不吻合
    const none = check(planOf('metric:item_revenue_30d', { request: { dimensions: [], measure: 'sum(amount)', filter: [{ field: 'status', op: 'in', value: ['paid'] }] } }), new Set(['metric:item_revenue_30d']));
    expect(none.status).toBe('invalid');
    expect(none.issues[0]).toMatchObject({ path: 'request.filter', entryId: 'metric:item_revenue_30d' });
  });

  it('draft_query 只查五类声明，不比档位、度量、过滤与窗口（自己写 SQL，#1184 口径）', () => {
    const r = check(planOf(undefined, {
      mode: 'draft_query',
      request: { dimensions: [], tiers: ['high', 'mid', 'low'], measure: 'count()', filter: [{ field: 'status', op: 'in', value: ['paid'] }], windowDays: 7 },
    }));
    expect(r.status).toBe('valid');
    expect(r.issues).toEqual([]);
  });
});

describe('分析计划校验 validatePlan()：代码补排除列表（#1471 验收 2）', () => {
  /** 一份手工拼的目录：m1 与需求完全吻合（选中），m2 / m3 / m4 / m6 各有口径不吻合处，m5 完全吻合；
   *  t1 档位含 high（吻合）、t2 不含（不吻合），标签依赖的指标窗口分别 30 / 365 天 */
  const fitCatalog = (): Catalog => buildCatalog({
    definitions: [
      { kind: 'metric', key: 'm1', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n', spaceId: SPACE },
      { kind: 'metric', key: 'm2', version: 1, yaml: 'base: order\nmeasure: { agg: count }\nwindow: { field: created_at, days: 30 }\n', spaceId: SPACE },
      { kind: 'metric', key: 'm3', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 365 }\n', spaceId: SPACE },
      { kind: 'metric', key: 'm4', version: 1, yaml: 'base: order\nmeasure: { agg: avg, field: amount }\nwindow: { field: created_at, days: 30 }\n', spaceId: SPACE },
      { kind: 'metric', key: 'm5', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n', spaceId: SPACE },
      { kind: 'metric', key: 'm6', version: 1, yaml: 'base: order\nmeasure: { agg: count }\nwindow: { field: created_at, days: 365 }\n', spaceId: SPACE },
      { kind: 'tag', key: 't1', version: 1, yaml: 'metric: m1\nrules:\n  - value: high\n    when: { gte: 1000 }\ndefault: normal\n', spaceId: SPACE },
      { kind: 'tag', key: 't2', version: 1, yaml: 'metric: m3\nrules:\n  - value: vip\n    when: { gte: 5000 }\ndefault: normal\n', spaceId: SPACE },
    ],
  });
  const fitPlan = (c: Catalog, id: string, request: AnalysisPlan['request'], excluded?: AnalysisPlan['excluded']): AnalysisPlan => {
    const e = entryOf(c, id) as MetricEntry;
    return {
      schemaVersion: 1,
      mode: 'reuse_result',
      selected: [{ id, version: e.version, semanticHash: semanticHash(e) }],
      request,
      steps: [{ id: 's1', action: 'answer', inputs: [id] }],
      assumptions: [],
      questions: [],
      ...(excluded && { excluded }),
    };
  };
  /** 检索排名：m2、m5、m3、t1、m4、m6、t2（m1 选中不在候选里） */
  const RANKED = ['metric:m2', 'metric:m5', 'metric:m3', 'tag:t1', 'metric:m4', 'metric:m6', 'tag:t2'];
  const NO_GROUPS: Ambiguity = { ambiguous: false, groups: [], defaults: [] };
  const FIT_REQUEST = { dimensions: [] as string[], windowDays: 30, measure: 'sum(amount)' };

  it('校验通过的 reuse_result 计划：检索到、口径不吻合的同类条目按检索排名补进 excluded，最多 3 条，吻合的与不同种类的不补', () => {
    const c = fitCatalog();
    const plan = fitPlan(c, 'metric:m1', FIT_REQUEST);
    const r = validatePlan(plan, { catalog: c, retrieved: new Set(['metric:m1', ...RANKED]), ambiguity: NO_GROUPS });
    expect(r.status).toBe('valid');
    expect(r.plan!.excluded?.map(x => x.id)).toEqual(['metric:m2', 'metric:m3', 'metric:m4']);
    expect(r.plan!.excluded![0]!.reason).toContain('count()');
    // 补在拷贝上，传入的 plan 对象不动
    expect(plan.excluded).toBeUndefined();
  });

  it('校验没通过（口径不吻合）不补；已在 excluded 的条目不重复补、保留模型写的 reason', () => {
    const c = fitCatalog();
    // 选中的 m2 度量是 count，与要求的 sum(amount) 不吻合 → invalid，不补排除列表
    const bad = validatePlan(fitPlan(c, 'metric:m2', FIT_REQUEST), { catalog: c, retrieved: new Set(['metric:m2', ...RANKED]), ambiguity: NO_GROUPS });
    expect(bad.status).toBe('invalid');
    expect(bad.plan!.excluded).toBeUndefined();
    // 模型已排除 m2：不重复补（新补的仍是最多 3 条），reason 保留模型写的
    const plan = fitPlan(c, 'metric:m1', FIT_REQUEST, [{ id: 'metric:m2', reason: '模型自己排除的' }]);
    const r = validatePlan(plan, { catalog: c, retrieved: new Set(['metric:m1', ...RANKED]), ambiguity: NO_GROUPS });
    expect(r.status).toBe('valid');
    expect(r.plan!.excluded?.map(x => x.id)).toEqual(['metric:m2', 'metric:m3', 'metric:m4', 'metric:m6']);
    expect(r.plan!.excluded![0]).toMatchObject({ id: 'metric:m2', reason: '模型自己排除的' });
  });

  it('不传 ambiguity 的重校验（存草稿、填工作台、计划卡）不补，带 excluded 的计划原样返回也照样合法', () => {
    const c = fitCatalog();
    const plan = fitPlan(c, 'metric:m1', FIT_REQUEST);
    const once = validatePlan(plan, { catalog: c, retrieved: new Set(['metric:m1', ...RANKED]), ambiguity: NO_GROUPS });
    const again = validatePlan(once.plan!, { catalog: c, retrieved: planRetrievedIds(once.plan!) });
    expect(again.status).toBe('valid');
    expect(again.plan!.excluded?.map(x => x.id)).toEqual(['metric:m2', 'metric:m3', 'metric:m4']);
  });

  it('draft_definition：填了 tiers 或原话含「标签」按标签补排除，口径吻合的标签与不同种类的条目不补', () => {
    const c = fitCatalog();
    const plan: AnalysisPlan = {
      schemaVersion: 1, mode: 'draft_definition', selected: [],
      request: { dimensions: [], tiers: ['high'] }, steps: [], assumptions: [], questions: [],
    };
    const r = validatePlan(plan, { catalog: c, retrieved: new Set(RANKED), ambiguity: NO_GROUPS, memberText: '帮我做一个分层标签' });
    expect(r.status).toBe('valid');
    expect(r.plan!.excluded?.map(x => x.id)).toEqual(['tag:t2']);
    expect(r.plan!.excluded![0]!.reason).toContain('vip');
    // 原话没说标签、request 没填 tiers 时按指标补
    const metricPlan = { ...plan, request: { dimensions: [] as string[], windowDays: 30, measure: 'sum(amount)' } };
    const m = validatePlan(metricPlan, { catalog: c, retrieved: new Set(RANKED), ambiguity: NO_GROUPS });
    expect(m.plan!.excluded?.map(x => x.id)).toEqual(['metric:m2', 'metric:m3', 'metric:m4']);
  });
});

describe('分析计划校验 validatePlan()：可加性与平台能力', () => {
  /** 度量各异的五个指标：比率、去重计数、最新值、平均值不可加，求和是对照（YAML 写法参考能力说明的示例，不进黄金集目录） */
  const ADD = buildCatalog({
    definitions: [
      { kind: 'metric', key: 'paid_rate', version: 1, spaceId: SPACE, yaml:
        'base: order\nmeasure:\n  agg: ratio\n  numerator:\n    agg: count\n    filter:\n      - { field: status, op: eq, value: paid }\n  denominator: { agg: count }\n' },
      { kind: 'metric', key: 'buyer_count', version: 1, spaceId: SPACE, yaml: 'base: order\nmeasure: { agg: count_distinct, field: customer_id }\n' },
      { kind: 'metric', key: 'last_amount', version: 1, spaceId: SPACE, yaml: 'base: order\nmeasure: { agg: latest, field: amount, by: created_at }\n' },
      { kind: 'metric', key: 'aov', version: 1, spaceId: SPACE, yaml: 'base: order\nmeasure: { agg: avg, field: amount }\n' },
      { kind: 'metric', key: 'revenue', version: 1, spaceId: SPACE, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\n' },
    ],
  });
  const ADD_IDS = new Set(['metric:paid_rate', 'metric:buyer_count', 'metric:last_amount', 'metric:aov', 'metric:revenue']);
  /** 选 id 并对它做一次汇总的计划；over 整块覆盖 steps / request / mode */
  const aggPlan = (id: string, agg: 'sum' | 'avg' | 'count' | 'max' = 'sum', over: Partial<AnalysisPlan> = {}): AnalysisPlan => ({
    schemaVersion: 1,
    mode: 'reuse_result',
    selected: [{ id, version: 1, semanticHash: semanticHash(entryOf(ADD, id)) }],
    request: { dimensions: [] },
    steps: [{ id: 'a1', action: 'aggregate', agg, inputs: [id] }],
    assumptions: [],
    questions: [],
    ...over,
  });
  const checkAdd = (plan: AnalysisPlan) => validatePlan(plan, { catalog: ADD, retrieved: ADD_IDS });

  it('比率 / 去重计数 / 最新值做 sum 或 avg 返回 invalid，path 是 steps.N.agg，message 说明原因与可行做法', () => {
    const ratio = checkAdd(aggPlan('metric:paid_rate'));
    expect(ratio.status).toBe('invalid');
    expect(ratio.issues).toHaveLength(1);
    expect(ratio.issues[0]).toMatchObject({ path: 'steps.0.agg', entryId: 'metric:paid_rate' });
    expect(ratio.issues[0]!.message).toContain('比率');
    expect(ratio.issues[0]!.message).toContain('分子');
    expect(ratio.issues[0]!.message).toContain('draft_query');

    const distinct = checkAdd(aggPlan('metric:buyer_count'));
    expect(distinct.status).toBe('invalid');
    expect(distinct.issues[0]).toMatchObject({ path: 'steps.0.agg', entryId: 'metric:buyer_count' });
    expect(distinct.issues[0]!.message).toContain('去重');

    const latest = checkAdd(aggPlan('metric:last_amount', 'avg'));
    expect(latest.status).toBe('invalid');
    expect(latest.issues[0]).toMatchObject({ path: 'steps.0.agg', entryId: 'metric:last_amount' });
    expect(latest.issues[0]!.message).toContain('min / max');
  });

  it('平均值（avg 度量）做 sum 或 avg 同样 invalid（#1503）：message 说明要分别汇总分子与分母', () => {
    const summed = checkAdd(aggPlan('metric:aov'));
    expect(summed.status).toBe('invalid');
    expect(summed.issues).toHaveLength(1);
    expect(summed.issues[0]).toMatchObject({ path: 'steps.0.agg', entryId: 'metric:aov' });
    expect(summed.issues[0]!.message).toContain('平均值不能直接求和 / 再平均');
    expect(summed.issues[0]!.message).toContain('分子（总额）');
    expect(summed.issues[0]!.message).toContain('分母（笔数）');

    const reAveraged = checkAdd(aggPlan('metric:aov', 'avg'));
    expect(reAveraged.status).toBe('invalid');
    expect(reAveraged.issues[0]).toMatchObject({ path: 'steps.0.agg', entryId: 'metric:aov' });
    expect(reAveraged.issues[0]!.message).toContain('直接求和 / 再平均');
  });

  it('对平均值指标不误报（#1503）：count / max 通过，计划里只有 fetch / filter / answer（不做汇总）也通过', () => {
    expect(checkAdd(aggPlan('metric:aov', 'count')).status).toBe('valid');
    expect(checkAdd(aggPlan('metric:aov', 'max')).status).toBe('valid');
    // 检查只看 aggregate 的 sum / avg：fetch / filter / answer 不触发（对 avg 指标直接取值、按条件收窄都合法）
    const noAggregate = checkAdd(aggPlan('metric:aov', 'sum', {
      steps: [
        { id: 'f1', action: 'fetch', inputs: ['metric:aov'] },
        { id: 'x1', action: 'filter', inputs: ['f1'] },
        { id: 'a1', action: 'answer', inputs: ['x1'] },
      ],
    }));
    expect(noAggregate.status).toBe('valid');
  });

  it('可加的度量做 sum、不可加的做 count / max 时通过；dimensions 带分组同样拦、为全体汇总（dimensions 为空）也拦', () => {
    expect(checkAdd(aggPlan('metric:revenue')).status).toBe('valid');
    expect(checkAdd(aggPlan('metric:paid_rate', 'count')).status).toBe('valid');
    expect(checkAdd(aggPlan('metric:last_amount', 'max')).status).toBe('valid');

    const grouped = checkAdd(aggPlan('metric:buyer_count', 'sum', { request: { dimensions: ['consumer.city'] } }));
    expect(grouped.status).toBe('invalid');
    expect(grouped.issues[0]!.path).toBe('steps.0.agg');
  });

  it('经 fetch 步骤间接引用不可加指标也能查出来；检查对所有 mode 生效', () => {
    const viaFetch = checkAdd(aggPlan('metric:paid_rate', 'sum', {
      steps: [
        { id: 'f1', action: 'fetch', inputs: ['metric:paid_rate'] },
        { id: 'a1', action: 'aggregate', agg: 'sum', inputs: ['f1'] },
      ],
    }));
    expect(viaFetch.status).toBe('invalid');
    expect(viaFetch.issues[0]).toMatchObject({ path: 'steps.1.agg', entryId: 'metric:paid_rate' });

    expect(checkAdd(aggPlan('metric:paid_rate', 'sum', { mode: 'draft_query' })).status).toBe('invalid');
    expect(checkAdd(aggPlan('metric:paid_rate', 'sum', { mode: 'clarify', questions: ['按哪个口径算？'] })).status).toBe('invalid');
  });

  it('reuse_result / draft_definition 要求消费者以外的粒度返回 unsupported，next 提示改用 draft_query；draft_query 同样的请求通过', () => {
    const reuse = check(planOf(undefined, { request: { dimensions: [], grain: 'city' } }));
    expect(reuse.status).toBe('unsupported');
    expect(reuse.issues).toHaveLength(1);
    expect(reuse.issues[0]).toMatchObject({ path: 'request.grain' });
    expect(reuse.issues[0]!.message).toContain('消费者');
    expect(reuse.issues[0]!.next).toContain('draft_query');

    const draft = check(planOf(undefined, { mode: 'draft_definition', request: { dimensions: [], grain: 'city' } }));
    expect(draft.status).toBe('unsupported');
    expect(draft.issues[0]!.path).toBe('request.grain');

    const sql = check(planOf(undefined, { mode: 'draft_query', request: { dimensions: [], grain: 'city' } }));
    expect(sql.status).toBe('valid');
    expect(sql.issues).toEqual([]);
  });

  it('grain 省略或等于 consumer、dimensions 用消费者属性维度不触发；clarify / unsupported 模式不查粒度', () => {
    expect(check(planOf(undefined, { request: { dimensions: [] } })).status).toBe('valid');
    expect(check(planOf(undefined, { request: { dimensions: [], grain: 'consumer' } })).status).toBe('valid');
    expect(check(planOf(undefined, { request: { dimensions: ['consumer.city'] } })).status).toBe('valid');

    const clarify = check(planOf(undefined, { mode: 'clarify', questions: ['按哪个粒度算？'], request: { dimensions: [], grain: 'city' } }));
    expect(clarify.status).toBe('needs_clarification');
    expect(clarify.issues).toEqual([]);

    const unsupported = check(planOf(undefined, { mode: 'unsupported', reason: '数据里没有城市粒度的结果', request: { dimensions: [], grain: 'city' } }));
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.issues).toEqual([]);
  });

  it('未知 action 返回 invalid、plan 为 null，问题指到 steps.N.action 并列出可选动作', () => {
    const r = check(planOf(undefined, { steps: [{ id: 's1', action: 'run' as never, inputs: ['metric:revenue_30d'] }] }));
    expect(r.status).toBe('invalid');
    expect(r.plan).toBeNull();
    expect(r.issues.some(i => i.path === 'steps.0.action' && i.message.includes('fetch') && i.message.includes('answer'))).toBe(true);
  });

  it('aggregate 缺 agg、inputs 不是恰好 1 个，非 aggregate 带 agg、compare 不足 2 个输入都返回 invalid', () => {
    const noAgg = check(planOf(undefined, { steps: [{ id: 'a1', action: 'aggregate', inputs: ['metric:revenue_30d'] }] }));
    expect(noAgg.status).toBe('invalid');
    expect(noAgg.plan).toBeNull();
    expect(noAgg.issues.some(i => i.message === '缺少 agg')).toBe(true);

    const twoInputs = check(planOf(undefined, { steps: [{ id: 'a1', action: 'aggregate', agg: 'sum', inputs: ['metric:revenue_30d', 'field:order.amount'] }] }));
    expect(twoInputs.status).toBe('invalid');
    expect(twoInputs.plan).toBeNull();

    const extraAgg = check(planOf(undefined, { steps: [{ id: 's1', action: 'answer', inputs: ['metric:revenue_30d'], agg: 'sum' }] }));
    expect(extraAgg.status).toBe('invalid');
    expect(extraAgg.plan).toBeNull();

    const lonelyCompare = check(planOf(undefined, { steps: [{ id: 'c1', action: 'compare', inputs: ['metric:revenue_30d'] }] }));
    expect(lonelyCompare.status).toBe('invalid');
    expect(lonelyCompare.plan).toBeNull();
  });

  it('fetch 只能引用 selected 里的条目，引用步骤返回 invalid', () => {
    const r = check(planOf(undefined, { steps: [
      { id: 'f1', action: 'fetch', inputs: ['metric:revenue_30d'] },
      { id: 'f2', action: 'fetch', inputs: ['f1'] },
    ] }));
    expect(r.status).toBe('invalid');
    expect(r.plan).toBeNull();
    expect(r.issues.some(i => i.path === 'steps.1.inputs.0' && i.message.includes('fetch'))).toBe(true);
  });
});

describe('分析计划校验 validatePlan()：代码判定的追问与假设（#1438，决议 #1430）', () => {
  /** 「营收」在检索里挂在两个指标上的歧义组（构造照 test/catalog-ambiguity.test.ts 的判法；validatePlan 是纯函数，只吃判好的 Ambiguity） */
  const revenueGroup = (over: Partial<AmbiguityGroup> = {}): AmbiguityGroup => ({
    term: '营收',
    candidates: ['metric:revenue_30d', 'metric:revenue_paid_30d'],
    diffs: [{ dimension: 'filter', label: '过滤', values: { 'metric:revenue_30d': '无', 'metric:revenue_paid_30d': '订单状态：已支付' } }],
    questions: ['营收的过滤条件是订单状态：已支付还是无？'],
    ...over,
  });
  const checkAmbiguous = (plan: AnalysisPlan, ambiguity: Ambiguity) => validatePlan(plan, {
    catalog: RETRIEVAL_CATALOG,
    retrieved: new Set(['metric:revenue_30d', 'metric:revenue_paid_30d']),
    ambiguity,
  });
  /** 没有歧义的检索：validate_plan 带上本轮检索的歧义判定，代码才补问题与假设（不带的重新校验原样返回，#1438） */
  const plain: Ambiguity = { ambiguous: false, groups: [], defaults: [] };

  it('选中条目落在没有默认指向的歧义组里时返回 needs_clarification，问题换成检索给出的候选对比，clarifyNeeded 为 true', () => {
    const plan = planOf(undefined, { questions: ['模型自己写的问题'] });
    const r = checkAmbiguous(plan, { ambiguous: true, groups: [revenueGroup()], defaults: [] });
    expect(r.status).toBe('needs_clarification');
    expect(r.plan!.questions).toEqual(['营收的过滤条件是订单状态：已支付还是无？']);
    expect(r.issues).toEqual([]);
    expect(r.clarifyNeeded).toBe(true);
    expect(plan.questions).toEqual(['模型自己写的问题']); // 传入的计划对象不动，改动都在拷贝上

    // 模型自己选了 clarify 也一样：问题仍由检索给出
    const clarify = checkAmbiguous(
      planOf(undefined, { mode: 'clarify', questions: ['模型自己写的问题'] }),
      { ambiguous: true, groups: [revenueGroup()], defaults: [] },
    );
    expect(clarify.status).toBe('needs_clarification');
    expect(clarify.plan!.questions).toEqual(['营收的过滤条件是订单状态：已支付还是无？']);
    // 没有代码判定的追问时（模型自己选 clarify、本轮没有歧义），clarifyNeeded 是 false（#1441 靠它区分两种 needs_clarification）
    expect(check(planOf(undefined, { mode: 'clarify', questions: ['模型自己写的问题'] })).clarifyNeeded).toBe(false);
  });

  it('歧义词没被计划用到时不改问题、clarifyNeeded 为 false；计划带着模型自己写的问题时 status 收成 needs_clarification（#1501）', () => {
    const plan = planOf(undefined, { questions: ['模型自己写的问题'] });
    const r = checkAmbiguous(plan, {
      ambiguous: true,
      groups: [revenueGroup({ candidates: ['metric:gross_revenue_30d', 'metric:item_revenue_30d'] })],
      defaults: [],
    });
    expect(r.status).toBe('needs_clarification');
    expect(r.plan!.questions).toEqual(['模型自己写的问题']);
    expect(r.clarifyNeeded).toBe(false);
    expect(r.plan!.assumptions).toEqual([]);
  });

  it('歧义词有生效的默认指向、计划按默认条目作答时不改状态，补一条未确认的假设', () => {
    const name = entryOf(RETRIEVAL_CATALOG, 'metric:revenue_30d').name;
    const r = checkAmbiguous(planOf(), { ambiguous: false, groups: [], defaults: [{ term: '营收', entryId: 'metric:revenue_30d' }] });
    expect(r.status).toBe('valid');
    expect(r.plan!.assumptions).toEqual([{ text: `按默认口径 ${name} 理解『营收』`, confirmed: false }]);
    expect(r.clarifyNeeded).toBe(false);
    // 默认条目没被选中时不补
    const unused = checkAmbiguous(planOf(), { ambiguous: false, groups: [], defaults: [{ term: '营收', entryId: 'metric:gross_revenue_30d' }] });
    expect(unused.plan!.assumptions).toEqual([]);
  });

  it('成员没点名的口径在定义上待复核时不追问，补一条未确认的假设（原值在 previous）', () => {
    const c = claimedCatalog([{ type: 'refund_deducted', value: 'unknown', previous: 'no', needsReview: true }]);
    const r = checkClaimed(c, claimedPlan(c, { dimensions: [] }), plain);
    expect(r.status).toBe('valid');
    expect(r.issues).toEqual([]);
    expect(r.plan!.assumptions).toEqual([{ text: '是否扣除退款待复核，原为『否』', confirmed: false }]);
    expect(r.clarifyNeeded).toBe(false);

    // 原值不在（依据已变）时不写原值
    const changed = claimedCatalog([{ type: 'refund_deducted', value: 'unknown', needsReview: true }]);
    expect(checkClaimed(changed, claimedPlan(changed, { dimensions: [] }), plain).plan!.assumptions)
      .toEqual([{ text: '是否扣除退款待复核，依据已变', confirmed: false }]);
  });

  it('点名的待复核口径仍是 needs_clarification（现有行为）且 clarifyNeeded 为 true；声明没有待复核就不补假设', () => {
    const c = claimedCatalog([{ type: 'refund_deducted', value: 'unknown', previous: 'yes', needsReview: true }]);
    const named = checkClaimed(c, claimedPlan(c, { dimensions: [], refundDeducted: 'no' }), plain);
    expect(named.status).toBe('needs_clarification');
    expect(named.issues[0]!.path).toBe('request.refundDeducted');
    expect(named.clarifyNeeded).toBe(true);
    expect(named.plan!.assumptions).toEqual([]);

    const ordinary = claimedCatalog([{ type: 'refund_deducted', value: 'no' }]);
    expect(checkClaimed(ordinary, claimedPlan(ordinary, { dimensions: [] }), plain).plan!.assumptions).toEqual([]);
  });

  it('有原话时按原话点名判追问（#1475）：原话点了的待复核口径仍追问，原话没点名、request 却填了的不追问', () => {
    const c = claimedCatalog([{ type: 'refund_deducted', value: 'unknown', previous: 'yes', needsReview: true }]);
    // 原话说「不扣退款」→ 点了 refund_deducted：待复核仍判追问
    const named = checkClaimed(c, claimedPlan(c, { dimensions: [], refundDeducted: 'no' }), plain, '要看不扣退款的 GMV');
    expect(named.status).toBe('needs_clarification');
    expect(named.issues[0]!.path).toBe('request.refundDeducted');
    expect(named.clarifyNeeded).toBe(true);

    // 原话没点（说的是单位的事）、request 却填了 refundDeducted：不追问，照常复用
    const unnamed = checkClaimed(c, claimedPlan(c, { dimensions: [], refundDeducted: 'no' }), plain, '金额单位要元');
    expect(unnamed.status).toBe('valid');
    expect(unnamed.issues).toEqual([]);
    expect(unnamed.clarifyNeeded).toBe(false);
    // 拿不到原话的调用方（计划卡、存草稿）沿用 request 字段判点名：仍追问（现有行为）
    expect(checkClaimed(c, claimedPlan(c, { dimensions: [], refundDeducted: 'no' }), plain).status).toBe('needs_clarification');
  });

  it('有原话时点名不看 request 字段（#1475）：原话点了、request 没填仍追问；原话没点、request 填了的待复核声明补未确认假设', () => {
    const c = claimedCatalog([{ type: 'refund_deducted', value: 'unknown', previous: 'yes', needsReview: true }]);
    // 原话说「不扣退款」、模型没填 refundDeducted：按原话判点名，仍追问
    const named = checkClaimed(c, claimedPlan(c, { dimensions: [] }), plain, '要看不扣退款的 GMV');
    expect(named.status).toBe('needs_clarification');
    expect(named.clarifyNeeded).toBe(true);
    expect(named.issues[0]!.path).toBe('request.refundDeducted');
    expect(named.plan!.assumptions).toEqual([]);

    // 原话没点、request 却填了 refundDeducted：不追问，走 #1438 的补假设
    const unnamed = checkClaimed(c, claimedPlan(c, { dimensions: [], refundDeducted: 'no' }), plain, '金额单位要元');
    expect(unnamed.status).toBe('valid');
    expect(unnamed.clarifyNeeded).toBe(false);
    expect(unnamed.plan!.assumptions).toEqual([{ text: '是否扣除退款待复核，原为『是』', confirmed: false }]);
  });

  it('unsupported 计划选中歧义组条目也不判追问（#1475）：clarifyNeeded 保持 false，status 仍是 unsupported；clarify 模式照旧', () => {
    const unsupported = planOf(undefined, { mode: 'unsupported', reason: '目录里的口径都含税，给不了不含税的' });
    const r = checkAmbiguous(unsupported, { ambiguous: true, groups: [revenueGroup()], defaults: [] });
    expect(r.status).toBe('unsupported');
    expect(r.clarifyNeeded).toBe(false);

    const clarify = checkAmbiguous(
      planOf(undefined, { mode: 'clarify', questions: ['模型自己写的问题'] }),
      { ambiguous: true, groups: [revenueGroup()], defaults: [] },
    );
    expect(clarify.status).toBe('needs_clarification');
    expect(clarify.clarifyNeeded).toBe(true);
  });

  describe('字段组豁免（#1499，ADR-0047 修订）：四个条件缺一不可', () => {
    /** 「渠道」挂在三个只差粒度的字段上的歧义组（评测租户：order / consent 名称「渠道」，touch 挂了别名「渠道」） */
    const CHANNELS = ['field:order.channel', 'field:consent.channel', 'field:touch.channel'];
    const channelGroup: AmbiguityGroup = {
      term: '渠道',
      candidates: CHANNELS,
      diffs: [{ dimension: 'grain', label: '粒度', values: { 'field:order.channel': 'order', 'field:consent.channel': 'consent', 'field:touch.channel': 'touch' } }],
      questions: ['渠道指订单、授权还是触达的渠道？'],
    };
    const channelAmbiguity: Ambiguity = { ambiguous: true, groups: [channelGroup], defaults: [] };
    const ref = (id: string) => {
      const e = entryOf(RETRIEVAL_CATALOG, id);
      return { id, ...(e.kind === 'metric' || e.kind === 'tag' ? { version: e.version } : {}), semanticHash: semanticHash(e) };
    };
    /** 按字段起草新定义的计划：selected 选这几个 id，excluded 排除那几个 */
    const fieldPlan = (selected: string[], excluded: string[], mode: AnalysisPlan['mode'] = 'draft_definition'): AnalysisPlan => ({
      schemaVersion: 1,
      mode,
      selected: selected.map(ref),
      request: { dimensions: [] },
      steps: [],
      assumptions: [],
      questions: [],
      excluded: excluded.map(id => ({ id, reason: '口径不吻合' })),
    });
    const run = (plan: AnalysisPlan, ambiguity: Ambiguity, retrieved: string[]) =>
      validatePlan(plan, { catalog: RETRIEVAL_CATALOG, retrieved: new Set(retrieved), ambiguity });
    const understood = (r: ReturnType<typeof run>) => r.plan!.assumptions.filter(a => a.text.includes('理解『'));

    it('① 正例：draft_definition 选组内一个字段、其余全排除时不追问，补「按 <字段名> 理解『渠道』」的未确认假设', () => {
      const r = run(fieldPlan(['field:order.channel'], ['field:consent.channel', 'field:touch.channel']), channelAmbiguity, CHANNELS);
      expect(r.status).not.toBe('needs_clarification');
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      const name = entryOf(RETRIEVAL_CATALOG, 'field:order.channel').name;
      expect(r.plan!.assumptions).toContainEqual({ text: `按 ${name} 理解『渠道』`, confirmed: false });
    });

    it('② 组内有候选没进 excluded 时仍追问', () => {
      const r = run(fieldPlan(['field:order.channel'], ['field:consent.channel']), channelAmbiguity, CHANNELS);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(understood(r)).toEqual([]);
    });

    it('③ 同样的计划 mode 改成 draft_query 时仍追问', () => {
      const r = run(fieldPlan(['field:order.channel'], ['field:consent.channel', 'field:touch.channel'], 'draft_query'), channelAmbiguity, CHANNELS);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(understood(r)).toEqual([]);
    });

    it('选中组内不止一个字段（其余排除）时仍追问', () => {
      const r = run(fieldPlan(['field:order.channel', 'field:consent.channel'], ['field:touch.channel']), channelAmbiguity, CHANNELS);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(understood(r)).toEqual([]);
    });

    it('④ 指标组：draft_definition 选一个、其余全排除仍追问，不补「理解『…』」的假设（决议否掉的选项 B）', () => {
      const r = run(
        fieldPlan(['metric:revenue_30d'], ['metric:revenue_paid_30d']),
        { ambiguous: true, groups: [revenueGroup()], defaults: [] },
        ['metric:revenue_30d', 'metric:revenue_paid_30d'],
      );
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(understood(r)).toEqual([]);
    });
  });

  describe('字段组豁免的度量限定（#1675）：选中字段与度量同实体、没选没排除的候选都在其他实体上时也放行', () => {
    /** 与上面 #1499 同一个「渠道」组：order / consent / touch 三个实体各有一个渠道字段（pl2「天猫渠道」成组的形状） */
    const CHANNELS = ['field:order.channel', 'field:consent.channel', 'field:touch.channel'];
    const channelGroup: AmbiguityGroup = {
      term: '渠道',
      candidates: CHANNELS,
      diffs: [{ dimension: 'grain', label: '粒度', values: { 'field:order.channel': 'order', 'field:consent.channel': 'consent', 'field:touch.channel': 'touch' } }],
      questions: ['渠道指订单、授权还是触达的渠道？'],
    };
    const channelAmbiguity: Ambiguity = { ambiguous: true, groups: [channelGroup], defaults: [] };
    const ref = (id: string) => {
      const e = entryOf(RETRIEVAL_CATALOG, id);
      return { id, ...(e.kind === 'metric' || e.kind === 'tag' ? { version: e.version } : {}), semanticHash: semanticHash(e) };
    };
    /** 只选不排：剩下的组内候选交给度量限定的判定；mode 缺省 draft_definition，draft_query 用例传 'draft_query' */
    const fieldPlan = (selected: string[], mode: AnalysisPlan['mode'] = 'draft_definition'): AnalysisPlan => ({
      schemaVersion: 1,
      mode,
      selected: selected.map(ref),
      request: { dimensions: [] },
      steps: [],
      assumptions: [],
      questions: [],
      excluded: [],
    });
    const run = (selected: string[], mode: AnalysisPlan['mode'] = 'draft_definition') =>
      validatePlan(fieldPlan(selected, mode), { catalog: RETRIEVAL_CATALOG, retrieved: new Set([...CHANNELS, 'field:order.amount', 'field:touch.sent_at', 'entity:order', 'entity:touch', 'entity:consent']), ambiguity: channelAmbiguity });

    it('正例（pl2）：选 order.channel 与同实体的度量 order.amount，不排除另外两个 → 不追问，补一条未确认假设，excluded 自动补 touch / consent 的渠道', () => {
      const r = run(['field:order.channel', 'field:order.amount']);
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.plan!.questions).toEqual([]);
      expect(r.plan!.assumptions).toContainEqual({ text: '按 订单 的 渠道 理解『渠道』', confirmed: false });
      expect(r.plan!.excluded?.map(x => x.id)).toEqual(['field:consent.channel', 'field:touch.channel']);
      for (const x of r.plan!.excluded ?? []) expect(x.reason).toBe('度量在 订单 上，按 订单 的 渠道 理解');
    });

    it('反例 1：只选 order.channel，计划里没有同实体的其他字段 → 照旧追问', () => {
      const r = run(['field:order.channel']);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.questions).toEqual(['渠道指订单、授权还是触达的渠道？']);
      expect(r.plan!.assumptions.filter(a => a.text.includes('理解『'))).toEqual([]);
    });

    it('反例 2：另外还选了一条 touch 实体上的字段 → 照旧追问', () => {
      const r = run(['field:order.channel', 'field:order.amount', 'field:touch.sent_at']);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.assumptions.filter(a => a.text.includes('理解『'))).toEqual([]);
    });

    it('反例 3：另外还选了 touch 的实体条目 entity:touch → 照旧追问（实体条目按自己的 id 算所在实体）', () => {
      const r = run(['field:order.channel', 'field:order.amount', 'entity:touch']);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.assumptions.filter(a => a.text.includes('理解『'))).toEqual([]);
    });

    it('正例（pl2 真实 selected）：带上 entity:order 仍不追问，excluded 自动补 touch / consent 的渠道', () => {
      const r = run(['entity:order', 'field:order.channel', 'field:order.amount']);
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.plan!.excluded?.map(x => x.id)).toEqual(['field:consent.channel', 'field:touch.channel']);
    });

    // #1685：度量限定放行扩到 draft_query——「各渠道的大单金额」题面没点实体，金额本身就在订单上，渠道显然指订单渠道
    it('正例（draft_query）：选 order.channel 与同实体的度量 order.amount → 不追问，补带实体的假设，excluded 自动补 consent / touch 的渠道', () => {
      const r = run(['field:order.channel', 'field:order.amount'], 'draft_query');
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.plan!.assumptions).toContainEqual({ text: '按 订单 的 渠道 理解『渠道』', confirmed: false });
      expect(r.plan!.excluded?.map(x => x.id)).toEqual(['field:consent.channel', 'field:touch.channel']);
    });

    it('反例（draft_query）：只选 order.channel，计划里没有同实体的其他字段 → 照旧追问（#1499 全排除那支才不放宽）', () => {
      const r = run(['field:order.channel'], 'draft_query');
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.assumptions.filter(a => a.text.includes('理解『'))).toEqual([]);
    });

    it('反例（draft_query）：另外还选了 consent 的实体条目 entity:consent → 照旧追问（候选所在实体上有已选条目）', () => {
      const r = run(['field:order.channel', 'field:order.amount', 'entity:consent'], 'draft_query');
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.assumptions.filter(a => a.text.includes('理解『'))).toEqual([]);
    });

    it('放行后的输出计划照 prefill_workbench 的参数（不传 ambiguity、retrieved 用 planRetrievedIds）重新校验仍 valid（#1685）', () => {
      const r = run(['field:order.channel', 'field:order.amount'], 'draft_query');
      expect(r.status).toBe('valid');
      const r2 = validatePlan(r.plan!, { catalog: RETRIEVAL_CATALOG, retrieved: planRetrievedIds(r.plan!) });
      expect(r2.status).toBe('valid');
      expect(r2.clarifyNeeded).toBe(false);
    });
  });

  describe('#1501 valid 带问题收口：计划带着没答的问题就不是可执行的', () => {
    /** 租户 A 的形状：两条指标都挂「营收」别名（手拼目录加知识，gmv_365d 不在检索黄金集里）、gmv 的一条声明待复核 */
    const tenantA = (): Catalog => buildCatalog({
      definitions: [
        { kind: 'metric', key: 'revenue_365d', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nfilter:\n  - { field: status, op: in, value: [paid, shipped, completed] }\nwindow: { field: created_at, days: 365 }\n', spaceId: SPACE },
        { kind: 'metric', key: 'gmv_365d', version: 2, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 365 }\n', spaceId: SPACE },
      ],
      knowledge: { byTarget: new Map([
        ['metric:revenue_365d', { aliases: ['营收'] }],
        ['metric:gmv_365d', { aliases: ['营收'], claims: [{ type: 'refund_deducted', value: 'unknown', previous: 'no', needsReview: true }] }],
      ]) },
    });
    const ref = (c: Catalog, id: string) => {
      const e = entryOf(c, id);
      if (e.kind !== 'metric') throw new Error(`${id} 不是指标`);
      return { id, version: e.version, semanticHash: semanticHash(e) };
    };
    /** draft_query 选 revenue、排除 gmv：PL4 首轮的计划形状 */
    const pl4Plan = (c: Catalog): AnalysisPlan => ({
      schemaVersion: 1,
      mode: 'draft_query',
      selected: [ref(c, 'metric:revenue_365d')],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer', inputs: ['metric:revenue_365d'] }],
      assumptions: [],
      questions: [],
      excluded: [{ id: 'metric:gmv_365d', reason: 'GMV 含退款单，口径不吻合' }],
    });
    const run = (plan: AnalysisPlan, c: Catalog, ambiguity?: Ambiguity, memberText?: string) =>
      validatePlan(plan, {
        catalog: c,
        retrieved: new Set([...plan.selected.map(s => s.id), ...(plan.excluded ?? []).map(x => x.id)]),
        ...(ambiguity && { ambiguity }),
        ...(memberText && { memberText }),
      });

    it('① 不传 ambiguity、draft_query 合法计划带着模型自己写的问题时收成 needs_clarification，clarifyNeeded 仍是 false（不是代码判的追问）', () => {
      const r = run(planOf(undefined, { mode: 'draft_query', questions: ['模型自己写的问题'] }), RETRIEVAL_CATALOG);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.plan!.questions).toEqual(['模型自己写的问题']); // 存下的问题原样带回，卡片才有内容可问
      // 同一份计划 questions 为空时照旧 valid
      const empty = run(planOf(undefined, { mode: 'draft_query' }), RETRIEVAL_CATALOG);
      expect(empty.status).toBe('valid');
      expect(empty.clarifyNeeded).toBe(false);
    });

    it('② 租户 A 的形状（验收 1）：两条指标挂「营收」别名、gmv 的声明待复核，带原话判 needs_clarification；check.plan 再经 planCardView 重算（不带歧义）也是 needs_clarification', () => {
      const c = tenantA();
      const plan = pl4Plan(c);
      // 歧义组照 judgeAmbiguity 的产物手拼：组内有候选（待复核声明读成 unknown，口径声明不同 → claims 维度也进 diffs）
      const revenueGroup: AmbiguityGroup = {
        term: '营收',
        candidates: ['metric:revenue_365d', 'metric:gmv_365d'],
        diffs: [
          { dimension: 'timeField', label: '时间字段', values: { 'metric:revenue_365d': 'created_at', 'metric:gmv_365d': 'paid_at' } },
          { dimension: 'claims', label: '口径声明', values: { 'metric:revenue_365d': '是否扣除退款：是', 'metric:gmv_365d': '是否扣除退款：需复核（原为「否」，依据已变）' } },
        ],
        questions: ['营收按 created_at 还是 paid_at 算？', '营收的口径声明是 是 还是 需复核（原为「否」，依据已变）？'],
      };
      const r = run(plan, c, { ambiguous: true, groups: [revenueGroup], defaults: [] }, '近一年营收最高的 100 个人');
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.questions).toEqual(revenueGroup.questions); // 问题由检索给出的候选对比换上
      // 页面读时的重算（plan-card.ts 的路径）：不传 ambiguity / memberText，靠存下的问题保持追问
      const card = planCardView(c, r.plan!);
      expect(card.status).toBe('needs_clarification');
    });
  });

  it('模型自己写的假设一律改成未确认；不传 ambiguity 的调用（存草稿、填工作台、评测）行为不变', () => {
    const plan = planOf(undefined, { assumptions: [{ text: '按统一消费者计人数', confirmed: true }] });
    expect(checkAmbiguous(plan, { ambiguous: false, groups: [], defaults: [] }).plan!.assumptions)
      .toEqual([{ text: '按统一消费者计人数', confirmed: false }]);
    expect(check(plan).plan!.assumptions).toEqual([{ text: '按统一消费者计人数', confirmed: true }]);
  });

  describe('问过的组放行（#1513，ADR-0047 修订）：上一轮问过的组选一排余不再追问', () => {
    /** 「营收」挂在两条指标上的歧义组（照上面 revenueGroup 的判法）：指标组 #1499 不豁免，问过（answered）才放行 */
    const group: AmbiguityGroup = {
      term: '营收',
      candidates: ['metric:revenue_30d', 'metric:revenue_paid_30d'],
      diffs: [{ dimension: 'filter', label: '过滤', values: { 'metric:revenue_30d': '无', 'metric:revenue_paid_30d': '订单状态：已支付' } }],
      questions: ['营收的过滤条件是订单状态：已支付还是无？'],
    };
    const ambiguity: Ambiguity = { ambiguous: true, groups: [group], defaults: [] };
    const ref = (id: string) => {
      const e = entryOf(RETRIEVAL_CATALOG, id) as MetricEntry;
      return { id, version: e.version, semanticHash: semanticHash(e) };
    };
    /** 选一个指标、排除另一个的计划（模型照成员的回答选一排余），questions 默认空 */
    const pickedPlan = (questions: string[] = []): AnalysisPlan => ({
      schemaVersion: 1,
      mode: 'reuse_result',
      selected: [ref('metric:revenue_30d')],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer' as const, inputs: ['metric:revenue_30d'] }],
      assumptions: [],
      questions,
      excluded: [{ id: 'metric:revenue_paid_30d', reason: '成员回答的是含已支付订单的口径' }],
    });
    const run = (plan: AnalysisPlan, answered?: string[]) => validatePlan(plan, {
      catalog: RETRIEVAL_CATALOG,
      retrieved: new Set(['metric:revenue_30d', 'metric:revenue_paid_30d']),
      ambiguity,
      ...(answered && { answered }),
    });
    const understood = (r: ReturnType<typeof run>) => r.plan!.assumptions.filter(a => a.text.includes('理解『'));

    it('① 指标组问过后选一排余：valid、clarifyNeeded false，补「按成员回答的 <名称> 理解『营收』」的未确认假设', () => {
      const r = run(pickedPlan(), group.candidates);
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      const name = entryOf(RETRIEVAL_CATALOG, 'metric:revenue_30d').name;
      expect(r.plan!.assumptions).toContainEqual({ text: `按成员回答的 ${name} 理解『营收』`, confirmed: false });
    });

    it('② 不带 answered、或 answered 与组候选无交集时仍追问', () => {
      for (const r of [run(pickedPlan()), run(pickedPlan(), ['field:order.channel'])]) {
        expect(r.status).toBe('needs_clarification');
        expect(r.clarifyNeeded).toBe(true);
        expect(understood(r)).toEqual([]);
      }
    });

    it('③ 问过的组内选了两条时仍追问', () => {
      const both: AnalysisPlan = { ...pickedPlan(), selected: [ref('metric:revenue_30d'), ref('metric:revenue_paid_30d')], excluded: [] };
      const r = run(both, group.candidates);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(understood(r)).toEqual([]);
    });

    it('④ 模型照抄上一轮的组问题时放行后 questions 为空、status valid；自己写的别的问题保留、照旧被收口（#1501）', () => {
      const r = run(pickedPlan(group.questions), group.candidates);
      expect(r.status).toBe('valid');
      expect(r.plan!.questions).toEqual([]);
      const own = run(pickedPlan(['模型自己写的问题']), group.candidates);
      expect(own.status).toBe('needs_clarification');
      expect(own.plan!.questions).toEqual(['模型自己写的问题']);
    });
  });

  /** 字段的引用不带 version（字段没有版本，照上面 #1499 的 ref 写法）；#1566 与 #1579 的 describe 共用 */
  const fieldRef = (id: string) => ({ id, semanticHash: semanticHash(entryOf(RETRIEVAL_CATALOG, id)) });
  /** 只用 order.* 原始字段自己拼的计划（eval 里漏追问那几次的形状），不选任何指标；#1566 与 #1579 共用 */
  const rawFieldPlan = (selected: string[]): AnalysisPlan => ({
    schemaVersion: 1,
    mode: 'draft_query',
    selected: selected.map(fieldRef),
    request: { dimensions: [] },
    steps: [{ id: 's1', action: 'answer' as const, inputs: selected }],
    assumptions: [],
    questions: [],
  });
  const FIELDS = ['field:order.amount', 'field:order.created_at', 'field:order.status'];
  /** 带成员原话跑 validatePlan（#1566 与 #1579 共用）：retrieved 只放计划选中的条目，answered 模拟上一轮问过 */
  const runRaw = (plan: AnalysisPlan, ambiguity: Ambiguity, memberText: string, answered?: string[]) => validatePlan(plan, {
    catalog: RETRIEVAL_CATALOG,
    retrieved: new Set(plan.selected.map(s => s.id)),
    ambiguity,
    memberText,
    ...(answered && { answered }),
  });

  describe('#1566 原始字段拼指标不绕过追问：指标组的词出现在原话里、计划没选组内候选也判追问', () => {
    const run = runRaw;

    it('① 原话「看下近 30 天营收同比」、计划只用原始字段（没选组内任何候选）时判追问，问题用检索给的候选对比；问过的组不因本规则再追问', () => {
      const group = revenueGroup();
      const r = run(rawFieldPlan(FIELDS), { ambiguous: true, groups: [group], defaults: [] }, '看下近 30 天营收同比');
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.questions).toEqual(group.questions);
      // 成员答过这个组后模型仍用原始字段拼：answered 与组候选有交集就算问过，不再因本规则追问
      const answered = run(rawFieldPlan(FIELDS), { ambiguous: true, groups: [group], defaults: [] }, '看下近 30 天营收同比', ['metric:revenue_30d']);
      expect(answered.status).toBe('valid');
      expect(answered.clarifyNeeded).toBe(false);
      expect(answered.plan!.questions).toEqual([]);
    });

    it('② 原话没点到的指标组（仅检索命中、合并进 ambiguity）不影响：原话不含组词时照旧只看选中的候选', () => {
      const r = run(rawFieldPlan(FIELDS), { ambiguous: true, groups: [revenueGroup()], defaults: [] }, '看下订单金额');
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
    });

    it('③ 字段组不适用本规则：原话含「渠道」、计划只用组外原始字段时不追问', () => {
      const channelGroup: AmbiguityGroup = {
        term: '渠道',
        candidates: ['field:order.channel', 'field:consent.channel', 'field:touch.channel'],
        diffs: [{ dimension: 'grain', label: '粒度', values: { 'field:order.channel': 'order', 'field:consent.channel': 'consent', 'field:touch.channel': 'touch' } }],
        questions: ['渠道指订单、授权还是触达的渠道？'],
      };
      const r = run(
        rawFieldPlan(['field:order.amount', 'field:order.created_at']),
        { ambiguous: true, groups: [channelGroup], defaults: [] },
        '按渠道看下近 30 天的下单金额',
      );
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
    });
  });

  describe('#1579 原话点名单候选指标：GMV 只挂一条指标、组判不成，计划只用原始字段时也追问', () => {
    /** 手拼 judgeAmbiguity 对 pl7 原话的产物：「GMV」只挂 gross_revenue_30d 一条指标，单成员组进不了 groups、落在 named */
    const namedAmbiguity: Ambiguity = {
      ambiguous: false,
      groups: [],
      defaults: [],
      named: [{ term: 'GMV', candidates: ['metric:gross_revenue_30d'] }],
    };
    /** 选一个指标的计划（reuse_result）：指标引用要带 version */
    const metricRef = (id: string) => {
      const e = entryOf(RETRIEVAL_CATALOG, id) as MetricEntry;
      return { id, version: e.version, semanticHash: semanticHash(e) };
    };
    const metricPlan = (id: string): AnalysisPlan => ({
      schemaVersion: 1,
      mode: 'reuse_result',
      selected: [metricRef(id)],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer' as const, inputs: [id] }],
      assumptions: [],
      questions: [],
    });

    it('① 原话「近一年不扣退款的 GMV 前 10 名」点了口径声明、计划只用原始字段时判追问，问题由模板生成、askedNamed 带出词与候选', () => {
      const r = runRaw(rawFieldPlan(FIELDS), namedAmbiguity, '近一年不扣退款的 GMV 前 10 名');
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.questions).toEqual(['按GMV（gross_revenue_30d）算，还是按原始字段另算？']);
      expect(r.askedNamed).toEqual([{ term: 'GMV', candidates: ['metric:gross_revenue_30d'] }]);
    });

    it('② 原话没点口径声明类型（「近一年 GMV 前 10」）时不追问', () => {
      const r = runRaw(rawFieldPlan(FIELDS), namedAmbiguity, '近一年 GMV 前 10');
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.askedNamed).toBeUndefined();
    });

    it('③ 上一轮问过（answered 非空）、成员答「按原始字段」后计划仍只有字段时不追问，否则会无限追问', () => {
      const r = runRaw(rawFieldPlan(FIELDS), namedAmbiguity, '近一年不扣退款的 GMV 前 10 名', ['metric:gross_revenue_30d']);
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
    });

    it('④ 计划选了指标（哪怕不是这个词的候选）时本规则不触发：口径疑问交给规则 b，两条规则不同时追问', () => {
      const r = runRaw(metricPlan('metric:aov_365d'), namedAmbiguity, '近一年不扣退款的 GMV 前 10 名');
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
    });

    it('⑤ mode unsupported 的计划在说明做不到，不因本规则追问', () => {
      const unsupported: AnalysisPlan = {
        schemaVersion: 1, mode: 'unsupported', selected: [], request: { dimensions: [] }, steps: [], assumptions: [], questions: [],
        reason: '目录里没有不扣退款的 GMV 口径，给不了，要起草新定义',
      };
      const r = runRaw(unsupported, namedAmbiguity, '近一年不扣退款的 GMV 前 10 名');
      expect(r.status).toBe('unsupported');
      expect(r.clarifyNeeded).toBe(false);
    });
  });

  describe('#1615 缺必备口径先问：ctx.missing 非空（validate_plan 从知识上下文传）时判追问，问题由代码出、固定文字', () => {
    /** 带缺失项跑 validatePlan：missing 只有 validate_plan 工具传（存草稿、填工作台、计划卡重算都不传），这里模拟工具的传法 */
    const runMissing = (plan: AnalysisPlan, missing: MissingTerm[], memberText = '忠诚会员的订单金额') => validatePlan(plan, {
      catalog: RETRIEVAL_CATALOG,
      retrieved: new Set(plan.selected.map(s => s.id)),
      ambiguity: { ambiguous: false, groups: [], defaults: [] },
      memberText,
      missing,
    });

    it('① 原话里有没定义的词（missing 带 undefined）时判追问：status needs_clarification、clarifyNeeded 为 true、问题等于固定文字、askedMissing 带出词', () => {
      const r = runMissing(rawFieldPlan(FIELDS), [{ term: '忠诚', reason: 'undefined' }]);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.questions).toEqual(['『忠诚』在目录里还没有定义，你说的 忠诚 是指什么？可以直接给数字条件']);
      expect(r.askedMissing).toEqual(['忠诚']);
    });

    it('② budget（定义它的条目在多跳里因预算整条舍弃）同样追问：缺的口径由代码判，不看缺失的原因', () => {
      const r = runMissing(rawFieldPlan(FIELDS), [{ term: '忠诚', reason: 'budget' }]);
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.askedMissing).toEqual(['忠诚']);
    });

    it('③ mode unsupported 的计划在说明做不到，不因缺失追问：status 照旧 unsupported、askedMissing 不出现', () => {
      const unsupported: AnalysisPlan = {
        schemaVersion: 1, mode: 'unsupported', selected: [], request: { dimensions: [] }, steps: [], assumptions: [], questions: [],
        reason: '预测、推荐这类平台做不到',
      };
      const r = runMissing(unsupported, [{ term: '忠诚', reason: 'undefined' }]);
      expect(r.status).toBe('unsupported');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.askedMissing).toBeUndefined();
    });

    it('④ 不传 missing（存草稿、填工作台、计划卡重算、评测脚本）时与改前一致：同样的计划照旧 valid', () => {
      const r = runRaw(rawFieldPlan(FIELDS), { ambiguous: false, groups: [], defaults: [] }, '忠诚会员的订单金额');
      expect(r.status).toBe('valid');
      expect(r.clarifyNeeded).toBe(false);
      expect(r.askedMissing).toBeUndefined();
    });

    it('⑤ 缺失与歧义组同时要问时问题合在一起：缺失的固定问题在前、组问题在后，模型自己写的被替换掉', () => {
      const r = validatePlan(rawFieldPlan(FIELDS), {
        catalog: RETRIEVAL_CATALOG,
        retrieved: new Set(rawFieldPlan(FIELDS).selected.map(s => s.id)),
        ambiguity: { ambiguous: true, groups: [revenueGroup()], defaults: [] },
        memberText: '忠诚会员的近 30 天营收同比',
        missing: [{ term: '忠诚', reason: 'undefined' }],
      });
      expect(r.status).toBe('needs_clarification');
      expect(r.clarifyNeeded).toBe(true);
      expect(r.plan!.questions).toEqual([
        '『忠诚』在目录里还没有定义，你说的 忠诚 是指什么？可以直接给数字条件',
        ...revenueGroup().questions,
      ]);
      expect(r.askedMissing).toEqual(['忠诚']);
    });
  });
});
