// test/pipeline/assistant-tools.test.ts —— AI 助手的工具注册表（ADR-0042）：toolsFor 按角色列出可用工具，runTool 按登记的权限检查（403）、
// 没有的工具与不合 Schema 的输入 400；目录工具按角色过滤（catalogFor：查看者看不到 source: / table: 条目与字段来源，ADR-0005）；
// 校验工具（定义、映射）把问题转成给模型的文本；validate_plan 校验分析计划（ADR-0050）：只认本轮 catalog_search / catalog_expand 检索到的条目，
// search / expand 的输出给每个条目带按角色裁剪的目录上算出的语义哈希；
// 分层总览（#854）：catalog_overview 只给第一层分组（查看者没有 group:sources 汇总行），catalog_expand 认 group: 分组标识，组内条目记进本轮检索；
// validate_plan 发给模型的参数 Schema 是剥掉条件关键字的 PLAN_SCHEMA、说明附最小示例，结构错误仍以逐条问题返回而不是 400（#1178）；
// validate_plan 判歧义以成员原话为准（#1484）：有 memberText 时按原话检索一次目录做 judgeAmbiguity，与最后一次 catalog_search 的判定合并（mergeAmbiguity；
// 原话点名到唯一候选的词 narrowed #1580，检索判出的组与默认指向都不合并回来）
import { Ajv } from 'ajv';
import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { knowledgeAliases } from '../../app/.server/db/schema';
import { catalogFor, invokeTool, mergeAmbiguity, PLAN_EXAMPLE, PLAN_MODE_RULE, planPromptVersion, runTool, TOOLS, toolsFor, VALIDATE_PLAN_DESCRIPTION, type ToolCtx } from '../../app/.server/assistant/tools';
import type { Ambiguity } from '../../app/.server/catalog/ambiguity';
import { PLAN_SCHEMA, semanticHash, validatePlan } from '../../app/.server/catalog/plan';
import { createDefinition, publishDefinition, saveDslDraft } from '../../app/.server/dsl-definitions';
import { saveClaim } from '../../app/.server/knowledge/claims';
import { GOLDEN_ALL } from '../../scripts/eval-requirements/golden';
import { resetDb } from '../http/harness';
import { memberOf } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const names = (tools: { name: string }[]) => tools.map(t => t.name).sort();

describe('AI 助手的工具注册表', () => {
  it('按角色列出工具、调用时按登记权限检查；查看者经目录工具看不到数据源、源表与字段来源', async () => {
    const { acme, author } = await publishedIdentitySources();
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const viewer = await memberOf(acme, 'viewer@acme.com', 'viewer');

    const catalogTools = ['catalog_expand', 'catalog_overview', 'catalog_search', 'validate_plan'];
    expect(names(toolsFor(author))).toEqual([...catalogTools, 'prefill_workbench', 'save_definition_draft', 'save_mapping_draft', 'validate_definition', 'validate_mapping'].sort());
    expect(names(toolsFor(analyst))).toEqual([...catalogTools, 'prefill_workbench', 'save_definition_draft', 'validate_definition'].sort());
    expect(names(toolsFor(viewer))).toEqual(catalogTools);
    // prefill_workbench 要 sandbox 权限（查看者没有）、不对外开放：外部经 MCP 调用没有本轮 / 对话里的计划上下文（#436）
    expect(TOOLS.find(t => t.name === 'prefill_workbench')).toMatchObject({ permission: 'sandbox', external: false });

    await expect(runTool(viewer, 'validate_definition', { kind: 'metric', yaml: 'base: customer' })).rejects.toMatchObject({ init: { status: 403 } });
    await expect(runTool(analyst, 'validate_mapping', { source: 'CRM', yaml: 'x: 1' })).rejects.toMatchObject({ init: { status: 403 } });
    await expect(runTool(author, 'no_such_tool', {})).rejects.toMatchObject({ init: { status: 400 } });
    await expect(runTool(author, 'catalog_expand', {})).rejects.toMatchObject({ init: { status: 400 } });

    // 有 sources:read 的成员看得到数据源条目与字段来源
    expect(await runTool(analyst, 'catalog_search', { query: 'CRM' })).toMatch(/## (source|table):/);
    const mapped = (await catalogFor(analyst)).entries.find(e => e.kind === 'field' && e.lineage.length)!;
    expect(await runTool(analyst, 'catalog_expand', { id: mapped.id })).toMatch(/- 来源：\n {2}- \S+\//);

    const searched = await runTool(viewer, 'catalog_search', { query: 'CRM' });
    expect(searched).not.toMatch(/(source|table):/);
    // 第一层只有分组：查看者没有数据源汇总行（也不泄露源表数），没有 source / table 条目行
    const overview = await runTool(viewer, 'catalog_overview', {});
    expect(overview).toContain('- group:entity:customer ');
    expect(overview).not.toContain('group:sources');
    expect(overview).not.toMatch(/(source|table):/);
    const field = await runTool(viewer, 'catalog_expand', { id: mapped.id });
    expect(field).toContain(`## ${mapped.id}`);
    // 来源被隐藏时写中性文字，不说「未映射」（#1188）
    expect(field).toContain('- 来源：按你的角色不显示');
    expect(field).not.toContain('未映射');
    const entity = await runTool(viewer, 'catalog_expand', { id: 'entity:customer' });
    expect(entity).not.toMatch(/(source|table):/);
    expect(entity).toContain('- 映射来源：按你的角色不显示');
    expect(entity).not.toContain('未映射');
    const viewerSearch = await runTool(viewer, 'catalog_search', { query: 'customer' });
    expect(viewerSearch).toContain('## entity:customer');
    expect(viewerSearch).toContain('- 映射来源：按你的角色不显示');
    expect(viewerSearch).not.toContain('未映射');
    // 分析师的实体仍列出映射来源
    const analystEntity = await runTool(analyst, 'catalog_expand', { id: 'entity:customer' });
    expect(analystEntity).toMatch(/- 映射来源：\S*\//);
    expect(analystEntity).not.toContain('按你的角色不显示');
    // 组内列表也没有数据源、源表与字段来源
    const grouped = await runTool(viewer, 'catalog_expand', { id: 'group:entity:customer' });
    expect(grouped).toContain('- entity:customer ');
    expect(grouped).not.toMatch(/(source|table):/);
    expect(grouped).not.toContain('来源：');
    // 数据源与源表在 group:sources 组里（每行带语义哈希）；查看者的目录里没有这个组
    const sources = await runTool(analyst, 'catalog_expand', { id: 'group:sources' });
    const source = sources.match(/^- (source:\S+)/m)![1]!;
    expect(sources).toMatch(/· semanticHash: [0-9a-f]{64}/m);
    expect(await runTool(viewer, 'catalog_expand', { id: 'group:sources' })).toBe('没有这个条目');
    expect(await runTool(viewer, 'catalog_expand', { id: source })).toBe('没有这个条目');
  });

  it('校验工具：错的指标列出问题，对的通过；映射校验按数据源名找数据源', async () => {
    const { author } = await publishedIdentitySources();

    const bad = await runTool(author, 'validate_definition', { kind: 'metric', yaml: 'base: nope\nmeasure: { agg: count }\n' });
    expect(bad).toMatch(/^有 \d+ 个问题：\n- base/);
    expect(await runTool(author, 'validate_definition', { kind: 'metric', yaml: 'base: customer\nmeasure: { agg: count }\n' })).toBe('校验通过');

    expect(await runTool(author, 'validate_mapping', { source: '不存在', yaml: 'x: 1' })).toBe('没有叫「不存在」的数据源');
    const mapping = await runTool(author, 'validate_mapping', { source: 'CRM', yaml: 'table: customers\n' });
    expect(mapping).toMatch(/^映射有 2 处问题/);
    expect(mapping).toContain('- （文档）（第 1 行第 1 列）：缺少 entity');
  });

  it('validate_plan：引用本轮检索到的条目通过、没检索到的被拒；search / expand 的输出带按角色裁剪的语义哈希', async () => {
    const { acme, author } = await publishedIdentitySources();
    const viewer = await memberOf(acme, 'viewer@acme.com', 'viewer');
    const hashOf = async (member: typeof author, id: string) =>
      semanticHash((await catalogFor(member)).entries.find(e => e.id === id)!);

    // expand / search 的输出带语义哈希，条目记进本轮检索到的候选集合（validate_plan 只认这些）
    const retrieved = new Set<string>();
    const expanded = await invokeTool(author, 'catalog_expand', { id: 'entity:customer' }, {}, { retrieved });
    expect(expanded.text).toContain(`semanticHash: ${await hashOf(author, 'entity:customer')}`);
    expect(retrieved.has('entity:customer')).toBe(true);
    const searched = await invokeTool(author, 'catalog_search', { query: 'coupon' }, {}, { retrieved });
    expect(searched.text).toContain(`semanticHash: ${await hashOf(author, 'entity:coupon')}`);
    expect(retrieved.has('entity:coupon')).toBe(true);

    // 哈希在成员自己那份按角色裁剪的目录上算：查看者看不到映射到实体的源表，同一实体的哈希不同
    const asViewer = await invokeTool(viewer, 'catalog_expand', { id: 'entity:customer' }, {});
    expect(asViewer.text).toContain(`semanticHash: ${await hashOf(viewer, 'entity:customer')}`);
    expect(await hashOf(viewer, 'entity:customer')).not.toBe(await hashOf(author, 'entity:customer'));

    /** 一份选了 id 的合法 reuse_result 计划（实体没有版本，不带 version） */
    const plan = (id: string, hash: string) => ({
      schemaVersion: 1,
      mode: 'reuse_result',
      selected: [{ id, semanticHash: hash }],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer', inputs: [id] }],
      assumptions: [],
      questions: [],
    });

    // 刚检索到的 entity:coupon 通过；在目录里但本轮没检索到的 entity:order 被拒，问题带 path 与 entryId
    const valid = await invokeTool(author, 'validate_plan', { plan: plan('entity:coupon', await hashOf(author, 'entity:coupon')) }, {}, { retrieved });
    expect(valid.text).toBe('status: valid');
    expect(valid.rejected).toBeUndefined();
    const invalid = await invokeTool(author, 'validate_plan', { plan: plan('entity:order', await hashOf(author, 'entity:order')) }, {}, { retrieved });
    expect(invalid.text).toContain('status: invalid');
    expect(invalid.text).toContain('- selected.0.id（entity:order）：选中的条目不在本次检索结果里');
    expect(invalid.rejected).toBeUndefined(); // 不用 rejected：计划的校验结果不算修正次数
  });

  it('validate_plan 带本轮检索的歧义判定（#1438）：选中条目落在没有默认指向的歧义组里时以 needs_clarification 返回，问题换成检索的候选对比，假设的 confirmed 以代码判定为准', async () => {
    const { author } = await publishedIdentitySources();
    const hashOf = async (id: string) => semanticHash((await catalogFor(author)).entries.find(e => e.id === id)!);
    const plan = {
      schemaVersion: 1,
      mode: 'reuse_result' as const,
      selected: [{ id: 'entity:coupon', semanticHash: await hashOf('entity:coupon') }],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer' as const, inputs: ['entity:coupon'] }],
      assumptions: [{ text: '模型写的假设', confirmed: true }],
      questions: ['模型自己写的问题'],
    };
    // 没有歧义：模型填的 confirmed 不再采用（一律未确认）、问题原样带回；计划带着模型自己写的问题时
    // status 收成 needs_clarification（#1501：带着没答的问题就不是可执行的）
    const noAsk = await invokeTool(author, 'validate_plan', { plan }, {}, {
      retrieved: new Set(['entity:coupon']),
      ambiguity: { ambiguous: false, groups: [], defaults: [] },
    });
    expect(noAsk.text).toBe('status: needs_clarification');

    // 选中条目落在没有默认指向的歧义组里：needs_clarification，计划的问题换成检索给出的候选对比（计划卡读 plan）
    const ctx: ToolCtx = {
      retrieved: new Set(['entity:coupon']),
      ambiguity: {
        ambiguous: true,
        groups: [{ term: '优惠券', candidates: ['entity:coupon', 'entity:order'], diffs: [], questions: ['优惠券算发放张数还是使用张数？'] }],
        defaults: [],
      },
    };
    const asked = await invokeTool(author, 'validate_plan', { plan }, {}, ctx);
    expect(asked.text).toBe('status: needs_clarification');
    expect(ctx.plan!.questions).toEqual(['优惠券算发放张数还是使用张数？']);
    expect(ctx.plan!.assumptions).toEqual([{ text: '模型写的假设', confirmed: false }]);

    // 同一轮不歧义也不带默认指向时（最后一次搜索说了算）：问题原样带回，status 同样收成 needs_clarification（#1501）
    const laterCtx: ToolCtx = {
      retrieved: new Set(['entity:coupon']),
      ambiguity: { ambiguous: false, groups: [], defaults: [] },
    };
    const later = await invokeTool(author, 'validate_plan', { plan }, {}, laterCtx);
    expect(later.text).toBe('status: needs_clarification');
    expect(laterCtx.plan!.questions).toEqual(['模型自己写的问题']);
  });

  it('catalog_search 把完整的歧义判定记进 ctx.ambiguity（#1438）：歧义时 groups 与 ctx.choices 一致，再搜不歧义的词时 groups 清空', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    // 两个营收指标同挂别名「营收」（数据取自 assistant-conversations 的 choices 歧义用例）
    const BY_CREATED = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
    const BY_PAID = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';
    for (const [key, yaml] of [['revenue_created', BY_CREATED], ['revenue_paid', BY_PAID]] as const) {
      await createDefinition(author, 'metric', key, yaml);
      await publishDefinition(reviewer, 'metric', key, 1);
    }
    await getDb().insert(knowledgeAliases).values([
      { tenantId: acme, targetId: 'metric:revenue_created', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
      { tenantId: acme, targetId: 'metric:revenue_paid', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
    ]);

    const ctx: ToolCtx = { retrieved: new Set() };
    await invokeTool(analyst, 'catalog_search', { query: '营收' }, {}, ctx);
    expect(ctx.ambiguity!.ambiguous).toBe(true);
    expect(ctx.ambiguity!.groups.map(g => ({ term: g.term, candidates: g.candidates }))).toEqual(ctx.choices);
    expect([...ctx.ambiguity!.groups[0].candidates].sort()).toEqual(['metric:revenue_created', 'metric:revenue_paid']);
    expect(ctx.ambiguity!.groups[0].questions.length).toBeGreaterThan(0);
    expect(ctx.ambiguity!.defaults).toEqual([]);

    // 同一轮再搜不歧义的词（按名称命中实体）：只认最后一次搜索，歧义组清空
    await invokeTool(analyst, 'catalog_search', { query: '消费者' }, {}, ctx);
    expect(ctx.ambiguity!.ambiguous).toBe(false);
    expect(ctx.ambiguity!.groups).toEqual([]);
  });

  it('validate_plan 本轮没搜索（只有预先填好的 retrieved、ctx 没有 ambiguity）时也补未点名的待复核假设，模型的假设改为未确认（#1438 验收标准 2）', async () => {
    const { acme, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'an@acme.com', 'analyst');
    // 发布 v1 后加币种声明，再发布改了 yaml 的 v2：声明待复核，原值 CNY 留在 previous（ADR-0046）
    await createDefinition(analyst, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    await saveClaim(analyst, { targetId: 'metric:paid_revenue', type: 'currency', value: 'CNY' });
    await saveDslDraft(analyst, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 新口径\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 2);
    const entry = (await catalogFor(analyst)).entries.find(e => e.id === 'metric:paid_revenue')!;
    const plan = {
      schemaVersion: 1,
      mode: 'reuse_result' as const,
      selected: [{ id: 'metric:paid_revenue', version: 2, semanticHash: semanticHash(entry) }],
      request: { dimensions: [] },
      steps: [],
      assumptions: [{ text: '模型写的假设', confirmed: true }],
      questions: [],
    };
    // 后续轮：retrieved 由 priorPlan 预先填好，本轮没调 catalog_search，ctx 里没有 ambiguity
    const ctx: ToolCtx = { retrieved: new Set(['metric:paid_revenue']) };
    const r = await invokeTool(analyst, 'validate_plan', { plan }, {}, ctx);
    expect(r.text).toBe('status: valid');
    expect(ctx.plan!.assumptions).toContainEqual({ text: expect.stringContaining('待复核'), confirmed: false });
    expect(ctx.plan!.assumptions).toContainEqual({ text: '模型写的假设', confirmed: false });
  });

  it('validate_plan 把 ctx.memberText 传给 validatePlan（#1476）：成员原话没点名单位时 request 填了 unit 不判追问，不带原话仍按 request 字段判', async () => {
    const { acme, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'an@acme.com', 'analyst');
    await createDefinition(analyst, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    // 成员声明单位未知：request 要单位时按 request 字段判点名 → 追问（catalog-plan.test.ts 的现有行为）
    await saveClaim(analyst, { targetId: 'metric:paid_revenue', type: 'unit', value: 'unknown' });
    const entry = (await catalogFor(analyst)).entries.find(e => e.id === 'metric:paid_revenue')!;
    if (entry.kind !== 'metric') throw new Error('paid_revenue 发布后不在目录里');
    const plan = {
      schemaVersion: 1 as const,
      mode: 'reuse_result' as const,
      selected: [{ id: 'metric:paid_revenue', version: entry.version, semanticHash: semanticHash(entry) }],
      request: { dimensions: [], unit: 'currency_major' as const },
      steps: [],
      assumptions: [],
      questions: [],
    };
    // 对话里成员原话没提单位（只看原话点名）：不追问
    const withText = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set(['metric:paid_revenue']), memberText: '近 30 天营收' });
    expect(withText.text).toBe('status: valid');
    // 不带原话（外部 / 存草稿等拿不到原话的调用方）：沿用 request 字段判点名 → 追问，行为不变
    const withoutText = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set(['metric:paid_revenue']) });
    expect(withoutText.text).toContain('status: needs_clarification');
    expect(withoutText.text).toContain('request.unit');
    // 下一轮沿用对话里的旧计划存草稿（priorPlan，本轮没校验）：本轮原话「就这样存吧」不配旧计划，按 request 字段判 → 不保存
    const yaml = 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 近 30 天营收\n';
    const stale = await invokeTool(analyst, 'save_definition_draft', { kind: 'metric', key: 'revenue_30d_draft', yaml }, {}, { retrieved: new Set(), priorPlan: plan, memberText: '就这样存吧' });
    expect(stale.text).toContain('needs_clarification');
  });

  it('validate_plan 按成员原话判歧义（#1484 验收标准 1）：本轮没调 catalog_search、原话含「营收」并选了组内条目时 needs_clarification，问题换成候选对比、ctx.choices 是这一组；原话没有歧义词时与不带原话一致', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    // 两个营收指标同挂别名「营收」（与 catalog_search 的歧义用例同一套数据）
    const BY_CREATED = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
    const BY_PAID = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';
    for (const [key, yaml] of [['revenue_created', BY_CREATED], ['revenue_paid', BY_PAID]] as const) {
      await createDefinition(author, 'metric', key, yaml);
      await publishDefinition(reviewer, 'metric', key, 1);
    }
    await getDb().insert(knowledgeAliases).values([
      { tenantId: acme, targetId: 'metric:revenue_created', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
      { tenantId: acme, targetId: 'metric:revenue_paid', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
    ]);
    const catalog = await catalogFor(analyst);
    const created = catalog.entries.find(e => e.id === 'metric:revenue_created')!;
    if (created.kind !== 'metric') throw new Error('revenue_created 发布后不在目录里');
    const plan = {
      schemaVersion: 1 as const,
      mode: 'reuse_result' as const,
      selected: [{ id: 'metric:revenue_created', version: created.version, semanticHash: semanticHash(created) }],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer' as const, inputs: ['metric:revenue_created'] }],
      assumptions: [],
      questions: [],
    };
    // 本轮没调 catalog_search（retrieved 由 priorPlan 预填的后续轮形态），成员原话含「营收」→ 按原话判出歧义组，选中组内条目必须追问
    const ctx: ToolCtx = { retrieved: new Set(['metric:revenue_created']), memberText: '近一年营收最高的 100 个人' };
    const asked = await invokeTool(analyst, 'validate_plan', { plan }, {}, ctx);
    expect(asked.text).toBe('status: needs_clarification');
    // 问题是这一组的候选对比（口径对比的追问），choices 给前端可点的候选
    expect(ctx.plan!.questions.length).toBeGreaterThan(0);
    expect(ctx.plan!.questions.join('\n')).toContain('营收');
    expect(ctx.choices).toEqual([{ term: '营收', candidates: ['metric:revenue_created', 'metric:revenue_paid'] }]);
    // 原话检索到的条目不算本轮检索到：没选过的组内另一个条目进不了候选集合
    expect(ctx.retrieved.has('metric:revenue_paid')).toBe(false);
    // 原话没有歧义词：结果与不带原话一致（valid）
    const plain = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set(['metric:revenue_created']), memberText: '近 30 天消费者人数' });
    expect(plain.text).toBe('status: valid');
  });

  it('validate_plan 按成员原话判歧义（#1484 验收标准 2）：本轮调了 catalog_search 但检索词不含歧义词、原话含「营收」时同样 needs_clarification；两次搜索、最后一次不歧义时也一样', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const BY_CREATED = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
    const BY_PAID = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';
    for (const [key, yaml] of [['revenue_created', BY_CREATED], ['revenue_paid', BY_PAID]] as const) {
      await createDefinition(author, 'metric', key, yaml);
      await publishDefinition(reviewer, 'metric', key, 1);
    }
    await getDb().insert(knowledgeAliases).values([
      { tenantId: acme, targetId: 'metric:revenue_created', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
      { tenantId: acme, targetId: 'metric:revenue_paid', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
    ]);
    const created = (await catalogFor(analyst)).entries.find(e => e.id === 'metric:revenue_created')!;
    if (created.kind !== 'metric') throw new Error('revenue_created 发布后不在目录里');
    const plan = {
      schemaVersion: 1 as const,
      mode: 'reuse_result' as const,
      selected: [{ id: 'metric:revenue_created', version: created.version, semanticHash: semanticHash(created) }],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer' as const, inputs: ['metric:revenue_created'] }],
      assumptions: [],
      questions: [],
    };
    // 检索词不含歧义词（模型绕开了「营收」）：最后一次 catalog_search 判「没有歧义」，原话判出的组照样进校验
    const ctx: ToolCtx = { retrieved: new Set(['metric:revenue_created']), memberText: '近一年营收最高的 100 个人' };
    await invokeTool(analyst, 'catalog_search', { query: '最高 100 人 排名' }, {}, ctx);
    expect(ctx.ambiguity!.ambiguous).toBe(false);
    const asked = await invokeTool(analyst, 'validate_plan', { plan }, {}, ctx);
    expect(asked.text).toBe('status: needs_clarification');
    expect(ctx.choices).toEqual([{ term: '营收', candidates: ['metric:revenue_created', 'metric:revenue_paid'] }]);
    // revenue-ambiguous 的失败形态：先搜出歧义、再搜一次不歧义的词（最后一次搜索说了算，ctx.ambiguity 被清空）→ 仍 needs_clarification
    const twice: ToolCtx = { retrieved: new Set(['metric:revenue_created']), memberText: '近一年营收最高的 100 个人' };
    await invokeTool(analyst, 'catalog_search', { query: '营收' }, {}, twice);
    expect(twice.ambiguity!.ambiguous).toBe(true);
    await invokeTool(analyst, 'catalog_search', { query: '消费者' }, {}, twice);
    expect(twice.ambiguity!.ambiguous).toBe(false);
    const askedAgain = await invokeTool(analyst, 'validate_plan', { plan }, {}, twice);
    expect(askedAgain.text).toBe('status: needs_clarification');
    expect(twice.choices).toEqual([{ term: '营收', candidates: ['metric:revenue_created', 'metric:revenue_paid'] }]);
  });

  it('validate_plan 按成员原话判歧义（#1484 验收标准 3）：追问后的下一轮成员回答不含歧义词时不重复追问（valid）；不带 memberText 时行为与现在一致', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'an@acme.com', 'analyst');
    const BY_CREATED = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
    const BY_PAID = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';
    for (const [key, yaml] of [['revenue_created', BY_CREATED], ['revenue_paid', BY_PAID]] as const) {
      await createDefinition(author, 'metric', key, yaml);
      await publishDefinition(reviewer, 'metric', key, 1);
    }
    await getDb().insert(knowledgeAliases).values([
      { tenantId: acme, targetId: 'metric:revenue_created', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
      { tenantId: acme, targetId: 'metric:revenue_paid', alias: '营收', basedOn: [], createdByEmail: 'de@acme.com' },
    ]);
    // 追问后成员选了按支付时间的口径：下一轮回答「按支付时间算」不含歧义词，计划选中组里的一个候选 → valid，不重复追问
    const paid = (await catalogFor(analyst)).entries.find(e => e.id === 'metric:revenue_paid')!;
    if (paid.kind !== 'metric') throw new Error('revenue_paid 发布后不在目录里');
    const plan = {
      schemaVersion: 1 as const,
      mode: 'reuse_result' as const,
      selected: [{ id: 'metric:revenue_paid', version: paid.version, semanticHash: semanticHash(paid) }],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer' as const, inputs: ['metric:revenue_paid'] }],
      assumptions: [],
      questions: [],
    };
    const answered = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set(['metric:revenue_paid']), memberText: '按支付时间算' });
    expect(answered.text).toBe('status: valid');
    // 不带 memberText（外部调用）：与现在一致，本轮没搜索、没有歧义 → valid
    const external = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set(['metric:revenue_paid']) });
    expect(external.text).toBe('status: valid');
  });

  it('mergeAmbiguity：同一个词两边都判过时以原话的结果为准（大小写不敏感），检索判定里其余词的组与默认指向追加进来（#1484）', () => {
    // 原话判「营收」歧义：检索给它的默认指向不算，其余词的默认指向保留
    const member: Ambiguity = { ambiguous: true, groups: [{ term: '营收', candidates: ['metric:a', 'metric:b'], diffs: [], questions: ['营收按哪个时间算？'] }], defaults: [] };
    const searched: Ambiguity = { ambiguous: true, groups: [], defaults: [{ term: '营收', entryId: 'metric:a' }, { term: '人数', entryId: 'metric:c' }] };
    expect(mergeAmbiguity(member, searched)).toEqual({
      ambiguous: true,
      groups: [{ term: '营收', candidates: ['metric:a', 'metric:b'], diffs: [], questions: ['营收按哪个时间算？'] }],
      defaults: [{ term: '人数', entryId: 'metric:c' }],
    });
    // 反过来：原话按默认指向处理的词（GMV），检索判了歧义（gmv，大小写不同也算同一个词）也按原话不追问；检索里其余词的组追加
    const byDefault = mergeAmbiguity(
      { ambiguous: false, groups: [], defaults: [{ term: 'GMV', entryId: 'metric:a' }] },
      { ambiguous: true, groups: [{ term: 'gmv', candidates: ['metric:a', 'metric:b'], diffs: [], questions: [] }], defaults: [] },
    );
    expect(byDefault.ambiguous).toBe(false);
    expect(byDefault.groups).toEqual([]);
    expect(byDefault.defaults).toEqual([{ term: 'GMV', entryId: 'metric:a' }]);
    // 两边都没有组时不歧义
    const none: Ambiguity = { ambiguous: false, groups: [], defaults: [] };
    expect(mergeAmbiguity(none, none)).toEqual({ ambiguous: false, groups: [], defaults: [] });
    // 原话点名到唯一候选的词（narrowed，#1580）：检索判出这个词的歧义组也不追加（模型调了 catalog_search 也不加回），
    // 其余词的组照常追加；合并结果不带 narrowed
    const memberNarrowed = mergeAmbiguity(
      { ambiguous: false, groups: [], defaults: [], narrowed: [{ term: '营收', entryId: 'metric:a' }] },
      {
        ambiguous: true,
        groups: [
          { term: '营收', candidates: ['metric:a', 'metric:b'], diffs: [], questions: ['营收按哪个时间算？'] },
          { term: '人数', candidates: ['metric:c', 'metric:d'], diffs: [], questions: [] },
        ],
        defaults: [{ term: '营收', entryId: 'metric:b' }],
      },
    );
    expect(memberNarrowed).toEqual({
      ambiguous: true,
      groups: [{ term: '人数', candidates: ['metric:c', 'metric:d'], diffs: [], questions: [] }],
      defaults: [],
    });
  });

  it('catalog_expand 展开分组：组内条目每行带语义哈希并记进本轮检索，计划只经分组引用它们也通过', async () => {
    const { author, reviewer } = await publishedIdentitySources();
    await createDefinition(author, 'metric', 'customer_count', 'base: customer\nmeasure: { agg: count }\ndescription: 客户数\n');
    await publishDefinition(reviewer, 'metric', 'customer_count', 1);

    // 只经分组拿到条目：展开实体组，从行里取条目标识与语义哈希
    const retrieved = new Set<string>();
    const group = await invokeTool(author, 'catalog_expand', { id: 'group:entity:customer' }, {}, { retrieved });
    const line = group.text.split('\n').find(l => l.startsWith('- entity:customer '))!;
    const hash = line.match(/semanticHash: ([0-9a-f]{64})/)![1];
    expect(hash).toBe(semanticHash((await catalogFor(author)).entries.find(e => e.id === 'entity:customer')!));
    expect(group.text).toMatch(/^# 分组 group:entity:customer$/m);
    expect(retrieved.has('entity:customer')).toBe(true);
    expect(retrieved.has('group:entity:customer')).toBe(false); // 组标识不是条目，不进候选集合
    expect(group.text.split('\n').filter(l => l.startsWith('- field:')).length).toBeGreaterThan(0);

    const plan = {
      schemaVersion: 1,
      mode: 'reuse_result',
      selected: [{ id: 'entity:customer', semanticHash: hash }],
      request: { dimensions: [] },
      steps: [{ id: 's1', action: 'answer', inputs: ['entity:customer'] }],
      assumptions: [],
      questions: [],
    };
    const checked = await invokeTool(author, 'validate_plan', { plan }, {}, { retrieved });
    expect(checked.text).toBe('status: valid');

    // 只经分组拿到的指标：组内行带 semanticHash 与 version，计划带上两者通过
    const metricLine = group.text.split('\n').find(l => l.startsWith('- metric:customer_count '))!;
    const [, metricHash, version] = metricLine.match(/semanticHash: ([0-9a-f]{64}) · version: (\d+)/)!;
    expect(retrieved.has('metric:customer_count')).toBe(true);
    const metricPlan = {
      ...plan,
      selected: [{ id: 'metric:customer_count', semanticHash: metricHash, version: Number(version) }],
      steps: [{ id: 's1', action: 'answer', inputs: ['metric:customer_count'] }],
    };
    const metricChecked = await invokeTool(author, 'validate_plan', { plan: metricPlan }, {}, { retrieved });
    expect(metricChecked.text).toBe('status: valid');
  });

  it('validate_plan 发给模型的参数 Schema 是 PLAN_SCHEMA（剥掉 if / not 等条件关键字），说明末尾附最小示例（#1178）', async () => {
    const { acme } = await publishedIdentitySources();
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const tool = toolsFor(analyst).find(t => t.name === 'validate_plan')!;
    const schema = tool.inputSchema as { required: string[]; properties: { plan: { required: string[] } } };
    expect(schema.required).toEqual(['plan']);
    expect(schema.properties.plan.required).toEqual(expect.arrayContaining(['schemaVersion', 'mode', 'selected', 'request', 'steps', 'assumptions', 'questions']));
    const sent = JSON.stringify(tool.inputSchema);
    for (const k of ['"if"', '"then"', '"not"', '"allOf"']) expect(sent).not.toContain(k);
    expect(tool.description).toContain(`最小合法示例（draft_query）：${JSON.stringify(PLAN_EXAMPLE)}`);
  });

  it('validate_plan 说明在最小示例之前写明怎么选模式：判定表按 unsupported、reuse_result（目录已发布条目或上一轮结果四项完全一致）、draft_query（每组一行的汇总、看源表血缘、一次性查询）、draft_definition（每消费者一行）、clarify（只在平台要求时）从上到下取第一个命中的分支（#1227、#1394、#1405、#1442、#1468、#1469）；口径没说清按默认口径出计划、写进 assumptions，不再有「口径有歧义就用 clarify」；非 clarify 模式 questions 给空数组、拿不准的口径写成假设（#1675）', async () => {
    const { acme } = await publishedIdentitySources();
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const { description } = toolsFor(analyst).find(t => t.name === 'validate_plan')!;
    for (const k of ['draft_definition', 'draft_query', '每组一行', '每个消费者一行', '消费者粒度', '一次性', 'dimensions', 'unsupported', '小时', 'clarify', 'reuse_result', '完全一致', '能看源表', '血缘（仅限能看源表的成员', '按默认口径出计划', 'assumptions', '平台会在 validate_plan 的结果里告诉你', '已发布', '上一轮结果', '度量、窗口、过滤、维度', '只有 clarify 模式在计划里写 questions', '其他模式 questions 给空数组', '不要写成问题']) expect(PLAN_MODE_RULE).toContain(k);
    expect(PLAN_MODE_RULE).not.toContain('口径有歧义');
    // 按结果形状分（#1469）：第 4 行不再有「即使带『各渠道 / 每个城市』也用 draft_definition」
    expect(PLAN_MODE_RULE).not.toContain('即使带');
    // 复用的定义不再是「只有上一轮结果」（#1468）：旧措辞去掉
    for (const k of ['只有上一轮结果', '刚才那份']) expect(PLAN_MODE_RULE).not.toContain(k);
    // 判定表的 5 行按顺序取第一个命中的分支（#1442）：五个模式在说明里第一次出现的位置依次递增。
    // clarify 用第 5 行的行首探顺序（#1675）：判定表前面讲 questions 的一句话也提到 clarify，裸词不再指向第 5 行
    const positions = ['unsupported', 'reuse_result', 'draft_query', 'draft_definition', '5. clarify'].map(m => PLAN_MODE_RULE.indexOf(m));
    expect(positions.every(p => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(description).toContain(PLAN_MODE_RULE);
    expect(description.indexOf(PLAN_MODE_RULE)).toBeLessThan(description.indexOf('最小合法示例'));
  });

  it('planPromptVersion 取完整 validate_plan 说明 sha256 的前 8 位（#1442）', () => {
    expect(planPromptVersion).toBe(createHash('sha256').update(VALIDATE_PLAN_DESCRIPTION).digest('hex').slice(0, 8));
    expect(planPromptVersion).toMatch(/^[0-9a-f]{8}$/);
  });

  it('validate_plan 说明不带黄金集题面：每个黄金用例的 request 原文都不出现在说明里，也没有 scan_active、京东、GMV 这几个词（#1442）', () => {
    for (const g of GOLDEN_ALL) expect(VALIDATE_PLAN_DESCRIPTION).not.toContain(g.request);
    for (const w of ['scan_active', '京东', 'GMV']) expect(VALIDATE_PLAN_DESCRIPTION).not.toContain(w);
  });

  it('validate_definition / save_definition_draft 的说明列出指标与标签 DSL 的顶层键（必填键标出），并说明口径声明与别名不在 YAML 里（#1185）', async () => {
    const { acme } = await publishedIdentitySources();
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    for (const name of ['validate_definition', 'save_definition_draft']) {
      const { description } = toolsFor(analyst).find(t => t.name === name)!;
      for (const k of ['base', 'measure', 'filter', 'window', 'rules', 'default', 'missing']) expect(description).toContain(k);
      expect(description).toContain('必填 base、measure');
      expect(description).toContain('必填 rules、default');
      expect(description).toMatch(/口径声明.*别名不在 YAML 里.*业务知识/);
    }
  });

  it('validate_plan 的最小示例能通过 PLAN_SCHEMA 的结构校验（#1178）', () => {
    expect(new Ajv({ strict: false }).compile(PLAN_SCHEMA)(PLAN_EXAMPLE)).toBe(true);
    // 空目录下条目没检索到，status 是 invalid；只断言结构与步骤检查通过（plan 不为 null）
    expect(validatePlan(PLAN_EXAMPLE, { catalog: { entries: [] }, retrieved: new Set() }).plan).not.toBeNull();
  });

  it('validate_plan 结构错误的计划不抛 400，以 status: invalid 和中文的逐条问题返回（#1178）', async () => {
    const { acme } = await publishedIdentitySources();
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const plan = { ...PLAN_EXAMPLE, steps: [PLAN_EXAMPLE.steps[0], { id: 's2', action: 'aggregate', agg: 'count', inputs: ['s1', 's1'] }] };
    const result = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set() });
    expect(result.text).toContain('status: invalid');
    expect(result.text).toContain('最多 1 项');
    // 非 aggregate 步骤带 agg：报中文原因而不是 must NOT be valid
    const fetchWithAgg = { ...PLAN_EXAMPLE, steps: [{ id: 's1', action: 'fetch', agg: 'count', inputs: [PLAN_EXAMPLE.selected[0].id] }] };
    const rejected = await invokeTool(analyst, 'validate_plan', { plan: fetchWithAgg }, {}, { retrieved: new Set() });
    expect(rejected.text).toContain('只有 aggregate 步骤能写 agg');
    expect(rejected.text).not.toContain('must NOT');
  });

  it('validate_plan 根路径的报错（缺 schemaVersion）显示「（计划）」，没有空白路径的行（#1225）', async () => {
    const { acme } = await publishedIdentitySources();
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const { schemaVersion: _omit, ...plan } = PLAN_EXAMPLE;
    const result = await invokeTool(analyst, 'validate_plan', { plan }, {}, { retrieved: new Set() });
    expect(result.text).toContain('status: invalid');
    expect(result.text).toContain('- （计划）：');
    expect(result.text).not.toMatch(/^- ：/m);
  });
});
