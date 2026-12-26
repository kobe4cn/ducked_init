// test/pipeline/dsl-model-draft.test.ts —— 用模型按需求生成指标 / 标签定义草稿的流水线接缝（ADR-0035）：modelDraftForDefinition → 注入的假 fetch（setLlmFetch）
// → 转出的 YAML 过该种类的校验后返回（指标沿用一句话解析的输出形状，另带逐项说明 explanation，标签为 null）、不写 dsl_versions；
// platform.llm_calls 的调用日志（purpose = metric_draft / tag_draft）与失败时的审计 definition.model_draft_failed；生成的草稿保存后照常双人发布
import { and, eq } from 'drizzle-orm';
import { parse } from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, dslVersions, llmCalls, tenants } from '../../app/.server/db/schema';
import { buildCatalog, estimateTokens, OVERVIEW_TOKENS, type CatalogInput } from '../../app/.server/catalog';
import { deriveProjection } from '../../app/.server/catalog/projection';
import { rank } from '../../app/.server/catalog/rank';
import * as rankModule from '../../app/.server/catalog/rank';
import { knowledgeKey } from '../../app/.server/knowledge/catalog';
import { saveBusinessNote } from '../../app/.server/business-notes';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { createDefinition, DslError, modelDraftForDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { definitionDraftMessages, SEARCH_LIMIT } from '../../app/.server/pipeline/dsl/model-draft';
import { checkMetric, type DslContext } from '../../app/.server/pipeline/dsl/metric-spec';
import { setLlmFetch, type LlmMessage } from '../../app/.server/llm';
import { resetDb } from '../http/harness';
import { memberOf, newTenant } from './fixtures';
import { fakeLlm, json, platformDefault } from './llm-fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(() => { setLlmFetch(undefined); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

/** 答复带的 token 数，记进 llm_calls */
const USAGE = { prompt_tokens: 600, completion_tokens: 100 };

const REQUEST = '近 30 天每个城市已支付订单的金额合计';

/** 模型对 REQUEST 的回答（#1162 起沿用一句话解析的输出形状：spec 加逐项说明、认不出的词与不支持的说法） */
const MODEL_REVENUE = {
  spec: {
    base: 'order',
    measure: { agg: 'sum', field: 'amount' },
    filter: [{ field: 'status', op: 'in', value: ['paid'] }],
    window: { field: 'created_at', days: 30 },
    dimensions: [{ name: 'city', path: 'order.customer_id -> customer.city' }],
    description: '近 30 天已支付订单金额',
  },
  items: [
    { path: 'measure.field', reason: '金额合计用 order.amount' },
    { path: 'filter.0', reason: '已支付订单是 status 在 paid 里' },
    { path: 'window', reason: '近 30 天按下单时间 created_at' },
    { path: 'dimensions.0', reason: '每个城市按客户所在城市分组' },
  ],
  unknowns: [],
  unsupported: [],
};

const calls = (tenantId: string) => getDb().select().from(llmCalls).where(eq(llmCalls.tenantId, tenantId));
const failures = (tenantId: string) => getDb().select().from(auditLogs)
  .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, 'definition.model_draft_failed')));

/** 调用应当失败：返回抛出的错误 */
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('应当失败'); }, (e: unknown) => e as DslError);

/** 起草并取成功分支（#1636 起返回值是联合类型）：这些用例的租户没有歧义词，歧义 / 过期分支由本文件末尾的「一词多义」用例覆盖 */
async function drafted(actor: Parameters<typeof modelDraftForDefinition>[0], kind: string, request: string) {
  const r = await modelDraftForDefinition(actor, kind, request);
  if (!('yaml' in r)) throw new Error('意外被判歧义，用例假设没有歧义');
  return r;
}

describe('用模型生成指标定义草稿', () => {
  it('分析师按需求生成：YAML 过校验、带核对注释、不写 dsl_versions；上下文不含敏感字段；保存后由另一位数据工程师发布', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    const { yaml, explanation } = await drafted(analyst, 'metric', REQUEST);
    expect(yaml.startsWith('# 模型根据需求生成，请核对\n')).toBe(true);
    expect(parse(yaml)).toEqual(MODEL_REVENUE.spec);
    // 返回逐项说明（#1162）：等于模型给的三项；purpose 仍是 metric_draft（reasoning 档）
    expect(explanation).toEqual({ items: MODEL_REVENUE.items, unknowns: [], unsupported: [] });
    expect(await getDb().select().from(dslVersions)).toHaveLength(0);

    const [call] = await calls(acme);
    expect(call).toMatchObject({ purpose: 'metric_draft', schemaValid: true });
    const [system, user] = received[0]!.body.messages;
    expect(system).toMatchObject({ role: 'system', content: expect.stringContaining('## capability:metric-dsl 指标 DSL') });
    // DSL 没有时间分桶：提示词写明时间字段不能做维度、按小时 / 天 / 月分组或取峰值做不到（#1166）
    expect(system!.content).toMatch(/时间（timestamp）字段不能做维度.*按小时 \/ 天 \/ 月分组或取峰值时，说明做不到/);
    expect(user!.role).toBe('user');
    // 依次是目录分层上下文（第一层分组 + 相关分组的组内列表）、按需求搜出的条目与需求原文
    const [overviewPart, searchPart] = user!.content.split('# 与需求相关的条目');
    expect(overviewPart).toContain('# 语义目录');
    expect(overviewPart).toContain('# 相关分组');
    for (const id of ['entity:customer', 'entity:order', 'relation:order.customer_id']) expect(overviewPart).toContain(`- ${id} `);
    expect(searchPart).toContain('## field:order.amount');
    expect(user!.content.endsWith(`# 需求\n\n${REQUEST}`)).toBe(true);
    // 敏感字段、哈希列不进上下文：customer 组的组内列表有 city 的条目行，没有敏感字段的行
    const sent = received[0]!.body.messages.map(m => m.content).join('\n');
    expect(overviewPart).toMatch(/^- field:customer\.city /m);
    for (const pii of ['name', 'phone', 'email', 'external_id']) expect(overviewPart).not.toMatch(new RegExp(`^- field:customer\\.${pii} `, 'm'));
    for (const pii of ['`phone`', '`email`', '`external_id`', 'customer.phone', 'customer.email', 'customer.name', '_hash']) expect(sent).not.toContain(pii);

    await createDefinition(author, 'metric', 'paid_revenue_30d', yaml);
    await expect(publishDefinition(author, 'metric', 'paid_revenue_30d', 1)).rejects.toThrow(/最后改了这一版草稿/);
    expect(await publishDefinition(reviewer, 'metric', 'paid_revenue_30d', 1)).toMatchObject({ kind: 'gold.dsl', status: 'queued' });
  });

  it('需求提到的字段的业务说明出现在搜出的条目里', async () => {
    const { acme, author } = await publishedIdentitySources({ orders: true });
    await saveBusinessNote(author, { entity: 'order', field: 'status', note: '退款单也算一笔订单，状态记为 refunded' });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json({ base: 'order', measure: { agg: 'count' }, filter: [{ field: 'status', op: 'eq', value: 'refunded' }] }, USAGE));

    await modelDraftForDefinition(analyst, 'metric', '统计退款单');
    const searchPart = received[0]!.body.messages[1]!.content.split('# 与需求相关的条目')[1]!.split('# 需求')[0]!;
    expect(searchPart).toContain('## field:order.status');
    expect(searchPart).toContain('业务说明：退款单也算一笔订单，状态记为 refunded');
  });

  it('需求里的别名能检索到指向的字段条目：别名与业务说明都进起草上下文（近 7 天的 PV）', async () => {
    const { acme, author } = await publishedIdentitySources({ orders: true });
    await saveBusinessNote(author, { entity: 'event', field: 'event_type', note: '浏览是 view，加购是 add_to_cart' });
    await addAlias(author, { targetId: 'field:event.event_type', alias: 'PV' });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json({ base: 'event', measure: { agg: 'count' }, filter: [{ field: 'event_type', op: 'eq', value: 'view' }], window: { field: 'occurred_at', days: 7 } }, USAGE));

    await modelDraftForDefinition(analyst, 'metric', '近 7 天的 PV');
    const searchPart = received[0]!.body.messages[1]!.content.split('# 与需求相关的条目')[1]!.split('# 需求')[0]!;
    expect(searchPart).toContain('## field:event.event_type');
    expect(searchPart).toContain('- 别名：PV');
    expect(searchPart).toContain('业务说明：浏览是 view');
  });

  it('带 -> 路径的品类过滤与时间窗口原样保留在 YAML 里并过指标校验（奶粉消费金额 近 90 天）', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const REPLY = {
      spec: {
        base: 'order_item',
        measure: { agg: 'sum', field: 'amount' },
        filter: [{ field: 'order_item.product_id -> product.category', op: 'eq', value: '奶粉' }],
        window: { field: 'order_item.order_id -> order.created_at', days: 90 },
      },
      items: [{ path: 'filter.0', reason: '奶粉是商品的品类' }],
      unknowns: [],
      unsupported: [],
    };
    fakeLlm(setLlmFetch, () => json(REPLY, USAGE));

    const { yaml, explanation } = await drafted(analyst, 'metric', '奶粉消费金额 近 90 天');
    expect(yaml).toContain('order_item.product_id -> product.category');
    expect(yaml).toContain('order_item.order_id -> order.created_at');
    // 路径原样保留：过指标校验（order_item / product / order 都是标准实体、关系是内置的，空上下文即可）
    const ctx: DslContext = { published: new Map(), plans: [], metrics: new Map() };
    expect(checkMetric(yaml, ctx)).toMatchObject({ ok: true });
    expect(explanation).toEqual({ items: REPLY.items, unknowns: [], unsupported: [] });
  });

  it('模型返回不合 Schema 时拒绝：调用日志 schema_valid = false，记一条失败审计，不含需求原文与说明', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    fakeLlm(setLlmFetch, () => json({ spec: { base: 'order', measure: { agg: 'median', field: 'amount' } }, items: [{ path: 'measure', reason: '金额取中位数' }], unknowns: [], unsupported: [] }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', REQUEST));
    expect(e).toBeInstanceOf(DslError);
    expect(e.status).toBe(422);
    expect((await calls(acme))[0]).toMatchObject({ purpose: 'metric_draft', schemaValid: false });
    const [audit] = await failures(acme);
    expect(audit).toMatchObject({ actorEmail: analyst.email, targetType: 'definition', detail: { kind: 'metric', stage: 'model' } });
    expect(String(audit!.detail.error)).toContain('不符合 Schema');
    expect(JSON.stringify(audit!.detail)).not.toContain(REQUEST);
    expect(JSON.stringify(audit!.detail)).not.toContain('金额取中位数');
  });

  it('模型把定义平铺在顶层、收拢后不合严格 Schema 时拒绝：schema_valid 仍是宽松结果，审计带 normalized 且不含需求原文与说明', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    fakeLlm(setLlmFetch, () => json({ base: 'order', measure: { agg: 'median', field: 'amount' }, items: [{ path: 'measure', reason: '金额取中位数' }] }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', REQUEST));
    expect(e).toBeInstanceOf(DslError);
    expect(e.status).toBe(422);
    // 宽松 Schema 放行了平铺输出（#959），schema_valid 记的是宽松校验的结果
    expect((await calls(acme))[0]).toMatchObject({ purpose: 'metric_draft', schemaValid: true });
    const [audit] = await failures(acme);
    expect(audit).toMatchObject({ detail: { kind: 'metric', stage: 'model', normalized: true } });
    expect(String(audit!.detail.error)).toContain('不符合 Schema');
    expect(JSON.stringify(audit!.detail)).not.toContain(REQUEST);
    expect(JSON.stringify(audit!.detail)).not.toContain('金额取中位数');
  });

  it('模型判断整条做不到（spec 为空对象、unsupported 有原因）时 422 显示它给的原因、不带 Schema 报错；审计阶段 unsupported 只记条数', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const reason = '预测下个月会流失的消费者';
    const { received } = fakeLlm(setLlmFetch, () => json({ spec: {}, items: [], unknowns: [], unsupported: [reason] }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', '预测下个月哪些消费者不再下单'));
    expect(e).toBeInstanceOf(DslError);
    expect(e.status).toBe(422);
    expect(e.message).toBe(`模型判断做不到：${reason}`);
    expect(e.message).not.toContain('Schema');
    expect(e.issues).toEqual([]);
    // 提示词写出整条做不到时怎么办（#1323）：spec 给空对象、原因进 unsupported
    expect(received[0]!.body.messages[0]!.content).toContain('整条需求都做不到时 spec 给空对象 {}，原因写进 unsupported');
    // 宽松 Schema 的「整体做不到」支放行（#1323），schema_valid 仍是宽松校验的结果
    expect((await calls(acme))[0]).toMatchObject({ purpose: 'metric_draft', schemaValid: true });
    const [audit] = await failures(acme);
    expect(audit!.detail).toEqual({ kind: 'metric', stage: 'unsupported', reasons: 1 });
    expect(JSON.stringify(audit!.detail)).not.toContain('不再下单');
  });

  it('整条做不到的 unsupported 按提示词约定每条写「原话：原因」：422 报错含原因；提示词写明写法，审计仍只记条数、不含原因与需求原文', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json({
      spec: {},
      items: [],
      unknowns: [],
      unsupported: ['按小时的峰值：DSL 只能算到消费者粒度，不支持按小时分组取峰值'],
    }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', '按小时的峰值'));
    expect(e).toBeInstanceOf(DslError);
    expect(e.status).toBe(422);
    expect(e.message).toContain('不支持按小时分组取峰值');
    // 提示词要求 unsupported 每条写成「原话：做不到的原因和需要补充什么」，时间分桶那条给出要写的原因
    expect(received[0]!.body.messages[0]!.content).toContain('每条写成「原话：做不到的原因和需要补充什么」');
    expect(received[0]!.body.messages[0]!.content).toContain('没有时间分桶，不支持按小时 / 天 / 月分组或取峰值');
    const [audit] = await failures(acme);
    expect(audit!.detail).toEqual({ kind: 'metric', stage: 'unsupported', reasons: 1 });
    expect(JSON.stringify(audit!.detail)).not.toContain('峰值');
    expect(JSON.stringify(audit!.detail)).not.toContain('小时');
  });

  it('模型把「整体做不到」平铺在顶层（没有 spec、顶层没有 base / measure）时同样 422 带原因', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    const reason = '按小时的峰值需要按小时分桶的指标，目录里没有';
    fakeLlm(setLlmFetch, () => json({ unsupported: [reason] }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', '按小时的订单峰值'));
    expect(e.status).toBe(422);
    expect(e.message).toBe(`模型判断做不到：${reason}`);
    expect((await calls(acme))[0]).toMatchObject({ schemaValid: true });
    expect((await failures(acme)).map(f => f.detail)).toEqual([expect.objectContaining({ kind: 'metric', stage: 'unsupported', reasons: 1 })]);
  });

  it('spec 有内容时 unsupported 只作说明：照常生成、逐项说明带回，不进「做不到」出口', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    fakeLlm(setLlmFetch, () => json({ ...MODEL_REVENUE, unsupported: ['还想要按小时的峰值，做不到'] }, USAGE));

    const { yaml, explanation } = await drafted(analyst, 'metric', REQUEST);
    expect(parse(yaml)).toEqual(MODEL_REVENUE.spec);
    expect(explanation).toMatchObject({ unsupported: ['还想要按小时的峰值，做不到'] });
    expect(await failures(acme)).toHaveLength(0);
  });

  it('转出的 YAML 不过指标校验时拒绝：带问题列表，审计只记问题数与位置，不含取值', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    fakeLlm(setLlmFetch, () => json({ spec: { base: 'order', measure: { agg: 'count' }, filter: [{ field: 'channel_code', op: 'eq', value: 'vip-secret-42' }] }, items: [], unknowns: [], unsupported: [] }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', REQUEST));
    expect(e.status).toBe(422);
    expect(e.issues.map(i => i.path)).toEqual(['filter.0.field']);
    expect((await calls(acme))[0]).toMatchObject({ schemaValid: true });
    const [audit] = await failures(acme);
    expect(audit!.detail).toEqual({ kind: 'metric', stage: 'definition', issues: 1, paths: ['filter.0.field'] });
    expect(await getDb().select().from(dslVersions)).toHaveLength(0);
  });

  it('模型服务 HTTP 500 时 422，审计的错误摘要不含 Key', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    fakeLlm(setLlmFetch, () => new Response('upstream sk-platform-secret exploded', { status: 500 }));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', REQUEST));
    expect(e.status).toBe(422);
    const [audit] = await failures(acme);
    expect(audit!.detail).toMatchObject({ stage: 'model', error: expect.stringContaining('500') });
    expect(JSON.stringify(audit!.detail)).not.toContain('sk-platform-secret');
  });

  it('未配置模型服务时 400、不发请求；查看者 403', async () => {
    const acme = await newTenant('acme');
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    const viewer = await memberOf(acme, 'viewer@acme.com', 'viewer');
    vi.stubEnv('LLM_BASE_URL', '');
    vi.stubEnv('LLM_MODEL', '');
    vi.stubEnv('LLM_API_KEY', '');
    const { f } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'metric', REQUEST));
    expect(e).toMatchObject({ status: 400, message: expect.stringContaining('未配置模型服务') });
    expect(f).not.toHaveBeenCalled();
    expect(await calls(acme)).toHaveLength(0);
    await expect(modelDraftForDefinition(viewer, 'metric', REQUEST)).rejects.toMatchObject({ init: { status: 403 } });
  });

  it('llm_calls 记发起人与轮次（#1257）：连做两次，两行的 actor_email 都是操作人、turn_id 各不相同', async () => {
    const { acme } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    platformDefault();
    fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    await modelDraftForDefinition(analyst, 'metric', REQUEST);
    await modelDraftForDefinition(analyst, 'metric', REQUEST);

    const logged = await calls(acme);
    expect(logged).toHaveLength(2);
    expect(logged.map(row => row.actorEmail)).toEqual([analyst.email, analyst.email]);
    expect(logged[0]!.turnId).not.toBe(logged[1]!.turnId);
  });
});

/** 手写目录输入里定义所属的空间：目录只记录它，不按它过滤（ADR-0048） */
const SPACE = '00000000-0000-0000-0000-000000000000';

const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\ndescription: 近 30 天订单金额\n';
const REVENUE_BY_CITY = 'base: order\nmeasure: { agg: sum, field: amount }\ndimensions:\n  - { name: city, path: order.customer_id -> customer.city }\n';
const ORDER_COUNT_30D = 'base: order\nmeasure: { agg: count }\nwindow: { field: created_at, days: 30 }\n';
// 「消费满 1000 元」带数字条件（金额）：整句不判缺失（missing-concepts 的 hasNumericCondition），「高价值」不会被拦下
const TAG_REQUEST = '近 30 天消费满 1000 元的是高价值客户，其余为普通';

/** 模型对 TAG_REQUEST 的回答 */
const MODEL_TIER = { metric: 'revenue_30d', rules: [{ value: 'high', when: { gte: 1000 } }], default: 'normal', description: '按近 30 天消费分层' };

describe('用模型生成标签定义草稿', () => {
  it('上下文是目录与标签能力说明（只有已发布指标）；YAML 过标签校验、不写 dsl_versions；保存后由另一位数据工程师发布', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    await createDefinition(author, 'metric', 'revenue_30d', REVENUE);
    await publishDefinition(reviewer, 'metric', 'revenue_30d', 1);
    await createDefinition(author, 'metric', 'revenue_by_city', REVENUE_BY_CITY);
    await publishDefinition(reviewer, 'metric', 'revenue_by_city', 1);
    await createDefinition(author, 'metric', 'draft_only', REVENUE);
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_TIER, USAGE));

    const { yaml, explanation } = await drafted(analyst, 'tag', TAG_REQUEST);
    expect(yaml.startsWith('# 模型根据需求生成，请核对\n')).toBe(true);
    expect(parse(yaml)).toEqual(MODEL_TIER);
    // 标签不走一句话解析的输出形状（#1162）：没有逐项说明
    expect(explanation).toBeNull();
    expect(await getDb().select().from(dslVersions)).toHaveLength(3);

    expect((await calls(acme))[0]).toMatchObject({ purpose: 'tag_draft', schemaValid: true });
    const [system, user] = received[0]!.body.messages;
    expect(system!.content).toContain('## capability:tag-dsl 标签 DSL');
    expect(system!.content).not.toContain('capability:metric-dsl');
    // 目录里只有已发布的指标，草稿不出现
    expect(user!.content).toContain('- metric:revenue_30d ');
    expect(user!.content).not.toContain('draft_only');
    expect(user!.content.endsWith(`# 需求\n\n${TAG_REQUEST}`)).toBe(true);

    await createDefinition(author, 'tag', 'value_tier', yaml);
    await expect(publishDefinition(author, 'tag', 'value_tier', 1)).rejects.toThrow(/最后改了这一版草稿/);
    expect(await publishDefinition(reviewer, 'tag', 'value_tier', 1)).toMatchObject({ status: 'queued' });
  });

  it('模型引用带维度或只有草稿的指标时 422，审计种类为标签', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    await createDefinition(author, 'metric', 'revenue_30d', REVENUE);
    await publishDefinition(reviewer, 'metric', 'revenue_30d', 1);
    await createDefinition(author, 'metric', 'revenue_by_city', REVENUE_BY_CITY);
    await publishDefinition(reviewer, 'metric', 'revenue_by_city', 1);
    await createDefinition(author, 'metric', 'draft_only', REVENUE);
    platformDefault();

    for (const metric of ['revenue_by_city', 'draft_only']) {
      fakeLlm(setLlmFetch, () => json({ ...MODEL_TIER, metric }, USAGE));
      const e = await failure(modelDraftForDefinition(analyst, 'tag', TAG_REQUEST));
      expect(e.status).toBe(422);
      expect(e.issues.map(i => i.path)).toEqual(['metric']);
    }
    expect(await failures(acme)).toEqual([
      expect.objectContaining({ detail: { kind: 'tag', stage: 'definition', issues: 1, paths: ['metric'] } }),
      expect.objectContaining({ detail: { kind: 'tag', stage: 'definition', issues: 1, paths: ['metric'] } }),
    ]);
    expect((await calls(acme)).map(c => c.purpose)).toEqual(['tag_draft', 'tag_draft']);
  });

  it('模型输出不合标签草稿 Schema（比较写 between、unsupported 与 rules 混在一个对象里）时 422，记审计', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    await createDefinition(author, 'metric', 'revenue_30d', REVENUE);
    await publishDefinition(reviewer, 'metric', 'revenue_30d', 1);
    platformDefault();

    for (const output of [
      { metric: 'revenue_30d', rules: [{ value: 'high', when: { between: [1, 2] } }], default: 'normal' },
      { ...MODEL_TIER, unsupported: ['做不到'] },
    ]) {
      fakeLlm(setLlmFetch, () => json(output, USAGE));
      const e = await failure(modelDraftForDefinition(analyst, 'tag', TAG_REQUEST));
      expect(e.status).toBe(422);
    }
    expect((await calls(acme)).map(c => c.schemaValid)).toEqual([false, false]);
    expect((await failures(acme)).map(f => f.detail)).toEqual([
      expect.objectContaining({ kind: 'tag', stage: 'model' }),
      expect.objectContaining({ kind: 'tag', stage: 'model' }),
    ]);
  });

  it('需求涉及多个指标时生成多指标写法（all），过标签校验，保存后能发布', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    await createDefinition(author, 'metric', 'order_count_30d', ORDER_COUNT_30D);
    await publishDefinition(reviewer, 'metric', 'order_count_30d', 1);
    await createDefinition(author, 'metric', 'revenue_30d', REVENUE);
    await publishDefinition(reviewer, 'metric', 'revenue_30d', 1);
    platformDefault();
    const multi = {
      rules: [{ value: 'frequent_free', when: { all: [{ metric: 'order_count_30d', gte: 3 }, { metric: 'revenue_30d', eq: 0 }] } }],
      default: 'other',
    };
    const { received } = fakeLlm(setLlmFetch, () => json(multi, USAGE));

    const { yaml } = await drafted(analyst, 'tag', '近 30 天下单 3 次以上但消费为 0 的人');
    expect(parse(yaml)).toEqual(multi);
    expect((await calls(acme))[0]).toMatchObject({ purpose: 'tag_draft', schemaValid: true });
    // 提示词写出单指标、多指标、做不到三种骨架
    const system = received[0]!.body.messages[0]!.content;
    expect(system).toContain('"all"');
    expect(system).toContain('"unsupported"');
    expect(system).not.toContain('只用单指标写法');

    await createDefinition(author, 'tag', 'frequent_free', yaml);
    expect(await publishDefinition(reviewer, 'tag', 'frequent_free', 1)).toMatchObject({ status: 'queued' });
  });

  it('模型判断做不到时 422 显示它给的原因、不带 Schema 报错；审计阶段 unsupported 只记条数', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    await createDefinition(author, 'metric', 'revenue_30d', REVENUE);
    await publishDefinition(reviewer, 'metric', 'revenue_30d', 1);
    platformDefault();
    const reason = '按小时的峰值需要按小时分桶的指标，目录里没有';
    fakeLlm(setLlmFetch, () => json({ unsupported: [reason] }, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'tag', '按小时的峰值'));
    expect(e.status).toBe(422);
    expect(e.message).toContain(reason);
    expect(e.message).not.toContain('must NOT');
    expect(e.issues).toEqual([]);
    expect((await calls(acme))[0]).toMatchObject({ purpose: 'tag_draft', schemaValid: true });
    const [audit] = await failures(acme);
    expect(audit!.detail).toEqual({ kind: 'tag', stage: 'unsupported', reasons: 1 });
    expect(JSON.stringify(audit!.detail)).not.toContain('峰值');
  });

  it('没有可引用的已发布指标时 400、不发请求', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
    await createDefinition(author, 'metric', 'revenue_by_city', REVENUE_BY_CITY);
    await publishDefinition(reviewer, 'metric', 'revenue_by_city', 1);
    await createDefinition(author, 'metric', 'draft_only', REVENUE);
    platformDefault();
    const { f } = fakeLlm(setLlmFetch, () => json(MODEL_TIER, USAGE));

    const e = await failure(modelDraftForDefinition(analyst, 'tag', TAG_REQUEST));
    expect(e).toMatchObject({ status: 400, message: expect.stringContaining('先发布一个数值型指标') });
    expect(f).not.toHaveBeenCalled();
    expect(await calls(acme)).toHaveLength(0);
  });
});

describe('大目录下的起草上下文（#855：第一层分组 + 相关分组组内列表）', () => {
  it('按只命中一个实体的需求起草时，相关分组段只有命中实体组的组内列表，不相关实体只在第一层', () => {
    // 五百个自定义实体（第一层放不下，实体组按标识分桶成合并组）与 1200 个指标、带主题，照 test/catalog.test.ts 千指标目录的造法；
    // 只有 e_7 的字段说明带「灯塔」，需求只命中它
    const c = buildCatalog({
      customEntities: Array.from({ length: 500 }, (_, i) => ({
        name: `e_${i}`, label: `实体${i}`, kind: 'dimension' as const, primaryKey: ['id'],
        fields: [
          { name: 'id', type: 'string' as const, description: i === 7 ? '灯塔实体标识' : `第 ${i} 个实体的标识`, sensitive: false },
          { name: `f_${i}`, type: 'string' as const, description: '', sensitive: false },
        ],
        relations: [],
      })),
      definitions: [
        ...Array.from({ length: 1200 }, (_, i): { kind: 'metric'; key: string; version: number; yaml: string; spaceId: string } => ({
          kind: 'metric', key: `m_${i}`, version: 1, spaceId: SPACE,
          yaml: `base: order\nmeasure: { agg: count }\ndescription: 第 ${i} 个测试指标\n`,
        })),
      ],
      knowledge: {
        byTarget: new Map([
          ...Array.from({ length: 50 }, (_, i): [string, { subjects: string[] }] => [knowledgeKey(`metric:m_${i}`), { subjects: ['复购'] }]),
        ]),
      },
    });

    const REQUEST = '按灯塔统计';
    // 排好的条目由调用方传入（#827 起检索在 catalog/draft-search.ts，读库）：这里在内存里按同一式子排序（评测脚本 score.ts 自用的那份）
    const ranked = rank(deriveProjection(c, 'full').filter(r => !r.entryId.startsWith('capability:')), c, REQUEST, {}, SEARCH_LIMIT).map(r => r.entry);
    const content = (definitionDraftMessages('metric', REQUEST, c, ranked) as LlmMessage[])[1]!.content;
    const [layered] = content.split('# 与需求相关的条目');
    // 第一层分组完整给出（合并组行），相关分组段里有命中实体组的组内列表
    expect(layered).toContain('# 相关分组');
    expect(layered).toMatch(/^- group:entities@1 /m);
    expect(layered).toContain('# 分组 group:entity:e_7');
    expect(layered).toMatch(/^- entity:e_7 /m);
    expect(layered).toMatch(/^- field:e_7\.id /m);
    // 不相关实体不出组内列表，条目行只在第一层的合并组行里（或没有）
    expect(layered).not.toMatch(/^- (entity|field):e_8\S* /m);
    expect(layered).not.toMatch(/^- metric:m_\d+ /m);
    // 检索段只搜出命中的字段
    expect(content).toContain('## field:e_7.id ');
    // 总量不超过分层上下文与检索段各自的预算加需求本身
    expect(estimateTokens(content)).toBeLessThanOrEqual(OVERVIEW_TOKENS + 6000 + estimateTokens(REQUEST) + 40);
  });
});

describe('一词多义先点选（#1636：先停下、选择由服务端核对）', () => {
  /** 种两个窗口字段不同的已发布指标、别名都是同一个词（检索判成歧义）；每个用例换一个词，避免互相影响、单独跑也能过 */
  const seedAmbiguity = async (anEmail: string, deEmail: string, alias: string, keys: [string, string][]) => {
    const { acme } = await publishedIdentitySources({ orders: true });
    const me = await memberOf(acme, anEmail, 'analyst');
    const reviewer = await memberOf(acme, deEmail, 'data_engineer');
    const windowed = (field: string) => `base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: ${field}, days: 30 }\n`;
    for (const [key, field] of keys) {
      await createDefinition(me, 'metric', key, windowed(field));
      await publishDefinition(reviewer, 'metric', key, 1);
      await addAlias(me, { targetId: `metric:${key}`, alias });
    }
    return acme;
  };

  it('没传 chosen 先停下返回待选组；伪造、词不在组里、同词选两次都按 stale 返回：不调模型、不写审计（照工作台 #1627 的核对）', async () => {
    const acme = await seedAmbiguity('an-amb@acme.com', 'de-amb@acme.com', '营收', [['revenue_paid', 'created_at'], ['revenue_created', 'paid_at']]);
    const analyst = await memberOf(acme, 'an-amb@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));
    const before = (await failures(acme)).length;

    const stopped = await modelDraftForDefinition(analyst, 'metric', '营收');
    if ('yaml' in stopped || stopped.ambiguity === undefined) throw new Error('应当先停下');
    const amb = stopped.ambiguity;
    expect(amb.groups.map(g => g.term)).toEqual(['营收']);
    expect(amb.groups[0]!.candidates.map(c => c.id).sort()).toEqual(['metric:revenue_created', 'metric:revenue_paid']);

    expect(await modelDraftForDefinition(analyst, 'metric', '营收', [{ term: '营收', entryId: 'metric:nope' }])).toEqual({ ambiguity: amb, stale: true });
    expect(await modelDraftForDefinition(analyst, 'metric', '营收', [{ term: '别的话', entryId: 'metric:revenue_paid' }])).toEqual({ ambiguity: amb, stale: true });
    expect(await modelDraftForDefinition(analyst, 'metric', '营收', [
      { term: '营收', entryId: 'metric:revenue_paid' }, { term: '营收', entryId: 'metric:revenue_created' },
    ])).toEqual({ ambiguity: amb, stale: true });
    // 重新检索后核对：都不调模型、不写审计
    expect(received).toEqual([]);
    expect((await failures(acme)).length).toBe(before);
  });

  it('核对通过后按所选口径起草（照 :901）：提示带「成员已选」行、没被选的候选条目不进条目，返回值走成功分支', async () => {
    const acme = await seedAmbiguity('an-picked@acme.com', 'de-picked@acme.com', '流水', [['revenue_flow', 'created_at'], ['gmv_flow', 'paid_at']]);
    const analyst = await memberOf(acme, 'an-picked@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    const ok = await modelDraftForDefinition(analyst, 'metric', '流水', [{ term: '流水', entryId: 'metric:revenue_flow' }]);
    if (!('yaml' in ok)) throw new Error('核对通过应当起草');
    expect(ok.ambiguity).toBe(null);
    expect(ok.yaml).toContain('# 模型根据需求生成，请核对');
    expect(received).toHaveLength(1);
    const prompt = received[0]!.body.messages[1]!.content;
    expect(prompt).toContain('成员已选：按 revenue_flow（metric:revenue_flow）理解『流水』');
    const entries = prompt.split('# 与需求相关的条目')[1]!.split('# 需求')[0]!;
    expect(entries).not.toContain('gmv_flow');
    expect(entries).toContain('metric:revenue_flow');
  });

  it('点选后 user 消息照样带 chain: 段（#1666）：段里有选中指标的 paid_at，没有从落选候选出发的那支（段里没有它的 id 与 created_at）', async () => {
    const acme = await seedAmbiguity('an-picked-chain@acme.com', 'de-picked-chain@acme.com', '货款', [['flow_sum', 'created_at'], ['paid_sum', 'paid_at']]);
    const analyst = await memberOf(acme, 'an-picked-chain@acme.com', 'analyst');
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    const ok = await modelDraftForDefinition(analyst, 'metric', '按月看货款', [{ term: '货款', entryId: 'metric:paid_sum' }]);
    if (!('yaml' in ok)) throw new Error('核对通过应当起草');
    expect(ok.ambiguity).toBe(null);
    const user = received[0]!.body.messages[1]!.content;
    // 多跳段照常在（#1613 的位置）：夹在「与需求相关的条目」与 # 需求 之间，选中那支的窗口字段在段里
    const atChain = user.indexOf('chain:');
    const atRequest = user.indexOf('# 需求');
    expect(atChain).toBeGreaterThan(user.indexOf('# 与需求相关的条目'));
    expect(atChain).toBeLessThan(atRequest);
    // 从没被选中的候选（metric:flow_sum）出发的那支不进段：段里只有选中那支的 paid_at，它的 id 与 created_at 都不在
    // （# 语义目录的分组列表仍会列全部已发布条目，那是 #855 的分层上下文，与多跳无关，所以只在段里断言不在）
    const chain = user.slice(atChain, atRequest);
    expect(chain).toContain('id: field:order.paid_at');
    expect(chain).not.toContain('metric:flow_sum');
    expect(chain).not.toContain('field:order.created_at');
  });

  it('检索回退（排序抛错、得分全 0）时不打断：不带选择也照常起草（#1636，照工作台 #1626 的回退用例）', async () => {
    const acme = await seedAmbiguity('an-fb@acme.com', 'de-fb@acme.com', '营业额', [['revenue_fb', 'created_at'], ['gmv_fb', 'paid_at']]);
    const analyst = await memberOf(acme, 'an-fb@acme.com', 'analyst');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(rankModule, 'rank').mockImplementation(() => { throw new Error('boom'); });
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    const ok = await modelDraftForDefinition(analyst, 'metric', '营业额');
    if (!('yaml' in ok)) throw new Error('回退时不应当停下');
    expect(ok.yaml).toContain('# 模型根据需求生成，请核对');
    expect(received).toHaveLength(1);
  });

  it('重新检索后已经没有歧义时忽略所选口径照常起草（#1636，AC2 最后一句）：提示不带「成员已选」，旧选项外的候选不被去掉', async () => {
    const acme = await seedAmbiguity('an-gone@acme.com', 'de-gone@acme.com', '营业款', [['revenue_gone', 'created_at'], ['gmv_gone', 'paid_at']]);
    const analyst = await memberOf(acme, 'an-gone@acme.com', 'analyst');
    // 排序抛错走回退，检索结果不判歧义（ambiguity 为 null），模拟歧义消失前就选好的口径
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(rankModule, 'rank').mockImplementation(() => { throw new Error('boom'); });
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(MODEL_REVENUE, USAGE));

    const ok = await modelDraftForDefinition(analyst, 'metric', '营业款', [{ term: '营业款', entryId: 'metric:revenue_gone' }]);
    if (!('yaml' in ok)) throw new Error('已无歧义时不应当停下');
    expect(ok.ambiguity).toBe(null);
    expect(ok.yaml).toContain('# 模型根据需求生成，请核对');
    expect(received).toHaveLength(1);
    const prompt = received[0]!.body.messages[1]!.content;
    expect(prompt).not.toContain('成员已选');
    expect(prompt.split('# 与需求相关的条目')[1]!.split('# 需求')[0]!).toContain('metric:gmv_gone');
  });
});

// 缺必备口径先停下（#1673，ADR-0063，照 workbench-ai.test.ts 的 #1672 用例写）：原话里的业务概念词没有定义（missing 里 reason: 'undefined'）
// 时不调模型、不写 definition.model_draft_failed，返回 { missing }；带 supplies（成员补的口径，每条最多 MAX_SUPPLY 字）后照常起草，
// 补充内容只拼进发给模型的 user 消息（原话之后逐行「成员补充的口径：<词>：<内容>」），不进检索的 query、不写审计。
// 歧义与缺定义同时存在时一次列全、一次提交，漏选或漏补任一项都不调模型；停下时本次缺定义的词全部列出（已补的也在，供页面回显）
describe('缺必备口径先停下（#1673）', () => {
  /** 成员补充的口径（用例里的固定一句） */
  const SUPPLY = '近一年下单 ≥ 5 次';
  /** 含缺定义词的原话（无数字条件，不整句豁免） */
  const REQUEST_WITH_TERMS = '看忠诚客户近 30 天的下单金额';
  /** 模型对补充后的标签需求的回答（引用种子里的已发布指标） */
  const MODEL_TIER = { metric: 'revenue_30d', rules: [{ value: 'high', when: { gte: 1000 } }], default: 'normal' };
  const replyOf = (kind: string) => (kind === 'metric' ? MODEL_REVENUE : MODEL_TIER);

  /** 种子：已发布的数值指标 revenue_30d（标签起草要引用）；「忠诚」「流失」在种子里没有定义。
   *  指标与标签用 it.each 分开跑（resetDb 在每个用例前跑，一个用例里只建一个租户） */
  const seedMissing = async (kind: 'metric' | 'tag') => {
    const { acme } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, `an-miss@acme.com`, 'analyst');
    const reviewer = await memberOf(acme, `de-miss@acme.com`, 'data_engineer');
    await createDefinition(analyst, 'metric', 'revenue_30d', 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n');
    await publishDefinition(reviewer, 'metric', 'revenue_30d', 1);
    return { acme, analyst, kind };
  };

  /** 种子另加一对别名「复购」的已发布指标（检索判成歧义；「复购」不在词表里、不判缺失） */
  const seedAmbiguous = async (kind: 'metric' | 'tag') => {
    const seeded = await seedMissing(kind);
    const reviewer = await memberOf(seeded.acme, `de-miss@acme.com`, 'data_engineer');
    const windowed = (field: string) => `base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: ${field}, days: 30 }\n`;
    for (const [key, field] of [['repurchase_created', 'created_at'], ['repurchase_paid', 'paid_at']] as const) {
      await createDefinition(seeded.analyst, 'metric', key, windowed(field));
      await publishDefinition(reviewer, 'metric', key, 1);
      await addAlias(seeded.analyst, { targetId: `metric:${key}`, alias: '复购' });
    }
    return seeded;
  };

  it.each(['metric', 'tag'] as const)('原话里的业务概念词（%s）没有定义时返回 missing、不调模型、不写 definition.model_draft_failed', async (kind) => {
    const { acme, analyst } = await seedMissing(kind);
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(replyOf(kind), USAGE));
    const before = (await failures(acme)).length;

    const held = await modelDraftForDefinition(analyst, kind, REQUEST_WITH_TERMS);
    if ('yaml' in held) throw new Error('应当先停下');
    expect(held.missing).toEqual([{ term: '忠诚', reason: 'undefined' }]);

    expect(received).toEqual([]); // 没有调模型
    expect((await failures(acme)).length).toBe(before); // 没有起草，不写审计
  });

  it.each(['metric', 'tag'] as const)('带补充的口径（supplies，%s）后照常起草：user 消息原话之后带「成员补充的口径：<词>：<内容>」，不在缺词里的补充不进消息', async (kind) => {
    const { analyst } = await seedMissing(kind);
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(replyOf(kind), USAGE));

    const ok = await modelDraftForDefinition(analyst, kind, REQUEST_WITH_TERMS, undefined,
      [{ term: '忠诚', text: SUPPLY }, { term: '无关词', text: 'x' }]);
    if (!('yaml' in ok)) throw new Error('补齐后应当起草');
    expect(ok.ambiguity).toBe(null);
    expect(received).toHaveLength(1);
    const user = received[0]!.body.messages.find(m => m.role === 'user')!.content;
    expect(user).toContain(`# 需求\n\n${REQUEST_WITH_TERMS}\n成员补充的口径：忠诚：${SUPPLY}`);
    // 表单里其他 supply: 词不受信：不在本次缺定义词里的补充忽略，不进 user 消息
    expect(user).not.toContain('无关词');
    if (kind === 'tag') expect(ok.explanation).toBeNull();
  });

  it.each(['metric', 'tag'] as const)('空白或空串的补充不算补上（%s）：仍返回 missing、不调模型；补充超过 200 字抛 400', async (kind) => {
    const { analyst } = await seedMissing(kind);
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(replyOf(kind), USAGE));

    const held = await modelDraftForDefinition(analyst, kind, REQUEST_WITH_TERMS, undefined, [{ term: '忠诚', text: '   ' }]);
    if ('yaml' in held) throw new Error('空白补充不算补上');
    expect(held.missing).toEqual([{ term: '忠诚', reason: 'undefined' }]);
    expect(received).toEqual([]); // 没有调模型

    const e = await failure(modelDraftForDefinition(analyst, kind, REQUEST_WITH_TERMS, undefined, [{ term: '忠诚', text: '长'.repeat(201) }]));
    expect(e).toBeInstanceOf(DslError);
    expect(e.status).toBe(400);
    expect(e.message).toBe('补充的口径最多 200 字');
    expect(received).toEqual([]);
  });

  it.each(['metric', 'tag'] as const)('歧义与缺定义同时存在时一次列全（%s）：漏选或漏补任一项都不调模型；核对不过（stale）时缺的词也一起带回', async (kind) => {
    const { acme, analyst } = await seedAmbiguous(kind);
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(replyOf(kind), USAGE));
    const before = (await failures(acme)).length;
    const query = '按月看复购，看忠诚客户';
    const amb = { groups: [{ term: '复购', candidates: [
      { id: 'metric:repurchase_created', name: 'repurchase_created' }, { id: 'metric:repurchase_paid', name: 'repurchase_paid' },
    ] }] };
    const missing = [{ term: '忠诚', reason: 'undefined' }];

    expect(await modelDraftForDefinition(analyst, kind, query)).toEqual({ ambiguity: amb, missing });
    // 漏补：选了歧义、没补缺定义，两项一起再列出来
    expect(await modelDraftForDefinition(analyst, kind, query, [{ term: '复购', entryId: 'metric:repurchase_paid' }])).toEqual({ ambiguity: amb, missing });
    // 漏选：补了缺定义、没点歧义，歧义组和已补的词一起再列出来（页面靠它保留补充框、回显已填内容）
    expect(await modelDraftForDefinition(analyst, kind, query, undefined, [{ term: '忠诚', text: SUPPLY }])).toEqual({ ambiguity: amb, missing });
    // 点选核对不过：缺的词照常带回（页面重新列出候选与补充框）
    expect(await modelDraftForDefinition(analyst, kind, query, [{ term: '复购', entryId: 'metric:nope' }], [{ term: '忠诚', text: SUPPLY }]))
      .toEqual({ ambiguity: amb, missing, stale: true });
    expect(received).toEqual([]); // 都没有调模型
    expect((await failures(acme)).length).toBe(before); // 都没有写审计
  });

  it.each(['metric', 'tag'] as const)('两个缺定义的词只补了一个时两个都列出来（%s，已补的不消失）、不调模型；两个都补了才起草', async (kind) => {
    const query = '看忠诚客户近 30 天的流失情况';
    const both = [{ term: '忠诚', reason: 'undefined' }, { term: '流失', reason: 'undefined' }];
    const { analyst } = await seedMissing(kind);
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(replyOf(kind), USAGE));

    const held = await modelDraftForDefinition(analyst, kind, query, undefined, [{ term: '忠诚', text: SUPPLY }]);
    if ('yaml' in held) throw new Error('只补了一个应当先停下');
    expect(held.missing).toEqual(both);
    expect(received).toEqual([]); // 没有调模型

    const ok = await modelDraftForDefinition(analyst, kind, query, undefined,
      [{ term: '忠诚', text: SUPPLY }, { term: '流失', text: '90 天没有下单' }]);
    if (!('yaml' in ok)) throw new Error('两个都补了应当起草');
    expect(received).toHaveLength(1);
  });
});

describe('起草提示带成员点选的口径（#1636：definitionDraftMessages(…, picks)）', () => {
  /** 两个指标的小目录：都命中需求，成员选了其中一个（照上面 #855 用例的造法，不连库） */
  const catalogOf = () => buildCatalog({
    definitions: [
      { kind: 'metric', key: 'revenue_paid', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 已支付订单的金额合计\n', spaceId: SPACE },
      { kind: 'metric', key: 'revenue_created', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 下单口径的金额合计\n', spaceId: SPACE },
    ],
  });
  const rankedOf = (c: ReturnType<typeof buildCatalog>) => ['metric:revenue_paid', 'metric:revenue_created'].map(id => c.entries.find(e => e.id === id)!);
  const REQ = '营收';
  const PICKS = [{ term: '营收', entryId: 'metric:revenue_paid', name: 'revenue_paid' }];
  const userOf = (messages: LlmMessage[] | { unavailable: string }) => (messages as LlmMessage[])[1]!.content;

  it('带 picks 时「成员已选」行在「与需求相关的条目」一节的开头（标题下、条目 Markdown 之前）', () => {
    const c = catalogOf();
    const content = userOf(definitionDraftMessages('metric', REQ, c, rankedOf(c), new Map(), PICKS));
    expect(content).toContain(`# 与需求相关的条目\n\n成员已选：按 revenue_paid（metric:revenue_paid）理解『营收』\n\n## metric:revenue_paid`);
    // 两个 picks 时每组一行
    const both = userOf(definitionDraftMessages('metric', REQ, c, rankedOf(c), new Map(), [
      ...PICKS, { term: '成交', entryId: 'metric:revenue_created', name: 'revenue_created' },
    ]));
    expect(both).toContain('成员已选：按 revenue_paid（metric:revenue_paid）理解『营收』\n成员已选：按 revenue_created（metric:revenue_created）理解『成交』');
  });

  it('不传 picks、传空数组：输出与五参调用逐字相同（toEqual）', () => {
    const c = catalogOf();
    const five = userOf(definitionDraftMessages('metric', REQ, c, rankedOf(c)));
    expect(userOf(definitionDraftMessages('metric', REQ, c, rankedOf(c), new Map()))).toBe(five);
    expect(userOf(definitionDraftMessages('metric', REQ, c, rankedOf(c), new Map(), []))).toBe(five);
  });
});

describe('起草提示带多跳段（#1613，ADR-0063）', () => {
  /** 发布 member_count 与依赖它的标签 member_tier（别名「会员等级」），照 assistant.test.ts 的多跳夹具：
   *  搜「会员等级」时标签在检索结果里、被依赖的指标 member_count 不在，只会随多跳段进提示 */
  const publishTierWithMetric = async () => {
    const { acme } = await publishedIdentitySources({ orders: true });
    const analyst = await memberOf(acme, 'analyst-dsl@acme.com', 'analyst');
    const reviewer = await memberOf(acme, 'de-dsl@acme.com');
    await createDefinition(analyst, 'metric', 'member_count', 'base: customer\nmeasure: { agg: count }\n');
    await publishDefinition(reviewer, 'metric', 'member_count', 1);
    await createDefinition(analyst, 'tag', 'member_tier', 'metric: member_count\nrules:\n  - { value: high, when: { gte: 100 } }\ndefault: low\n');
    await publishDefinition(reviewer, 'tag', 'member_tier', 1);
    await addAlias(analyst, { targetId: 'tag:member_tier', alias: '会员等级' });
    return { acme, analyst };
  };
  /** 指标草稿的回答（base customer 是身份打通目录里的实体） */
  const COUNT_REPLY = { spec: { base: 'customer', measure: { agg: 'count' } }, items: [], unknowns: [], unsupported: [] };

  it('user 消息里 chain: 段夹在「与需求相关的条目」与 # 需求 之间，含被依赖指标的条目行（它不在条目一节里）', async () => {
    const { analyst } = await publishTierWithMetric();
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(COUNT_REPLY, USAGE));

    await modelDraftForDefinition(analyst, 'metric', '按会员等级分层统计');

    const user = received[0]!.body.messages[1]!.content;
    const atSearch = user.indexOf('# 与需求相关的条目');
    const atRequest = user.indexOf('# 需求');
    expect(atSearch).toBeGreaterThan(0);
    expect(atRequest).toBeGreaterThan(atSearch); // 前提：两节都在（否则位置断言是空断言）
    expect(user.indexOf('chain:')).toBeGreaterThan(atSearch);
    expect(user.indexOf('chain:')).toBeLessThan(atRequest);
    expect(user).toContain('via: tag:member_tier (dependency)');
    expect(user.indexOf('id: metric:member_count')).toBeGreaterThan(user.indexOf('chain:'));
    // 条目一节里没有指标自己的条目（## metric:member_count …）：只随多跳段进来（标签条目的「引用指标」行会提到它的 id，不算）
    expect(user.slice(atSearch, atRequest)).not.toContain('## metric:member_count');
  });

  it('租户的 knowledge_max_hops 为 0 时起草提示没有 chain: 段（与改前一致），条目一节照常', async () => {
    const { acme, analyst } = await publishTierWithMetric();
    await getDb().update(tenants).set({ knowledgeMaxHops: 0 }).where(eq(tenants.id, acme));
    platformDefault();
    const { received } = fakeLlm(setLlmFetch, () => json(COUNT_REPLY, USAGE));

    await modelDraftForDefinition(analyst, 'metric', '按会员等级分层统计');

    const user = received[0]!.body.messages[1]!.content;
    expect(user).not.toContain('chain:');
    expect(user).toContain('# 与需求相关的条目');
    expect(user).toContain('tag:member_tier'); // 标签条目还在条目一节里
  });

  it('definitionDraftMessages 的 chain 是最后一个可选参数：不传或空串逐字相同，有值时单独成节插在条目之后、# 需求 之前', () => {
    const c = buildCatalog({
      definitions: [{ kind: 'metric', key: 'revenue_paid', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\n', spaceId: 'sp-chain' }],
    });
    const ranked = ['metric:revenue_paid'].map(id => c.entries.find(e => e.id === id)!);
    const userOf = (messages: LlmMessage[] | { unavailable: string }) => (messages as LlmMessage[])[1]!.content;
    const plain = userOf(definitionDraftMessages('metric', '营收', c, ranked));
    expect(userOf(definitionDraftMessages('metric', '营收', c, ranked, undefined, undefined, ''))).toBe(plain);
    const chain = 'chain: entries reached from the candidates along definition dependencies';
    const withChain = userOf(definitionDraftMessages('metric', '营收', c, ranked, undefined, undefined, chain));
    expect(withChain).toBe(`${plain.split('# 需求')[0]}${chain}\n\n# 需求\n\n营收`);
    expect(withChain.indexOf('chain:')).toBeGreaterThan(withChain.indexOf('# 与需求相关的条目'));
  });
});
