// test/pipeline/knowledge-label-gaps-run.test.ts —— 补全中文名称的服务（#1538）的接缝：generateLabelGaps →
// 注入的假 fetch（setLlmFetch）→ chatJson（llm_calls 记 knowledge_proposal 与发起人）→ 纯函数分批（labelGapBatches）→
// 每批各一次请求 → labelGapsToProposals（丢弃条目记进审计 detail 的 dropped）→ dropKnown / dropPending → 事务里
// proposeMany + 审计 knowledge_proposal.label_gaps_generated（计数与批数）。
// 已有待处理或被拒过 alias / note 提议的条目调模型前剔掉（被拒过的条目所在批剔光不发请求、其他批照发；二次运行剔光不发请求）；任何一批模型失败都不写提案
// （422 并记 label_gaps_failed 审计，只记错误摘要）；未配置模型服务 409 不发请求；非管理员 403。
// 映射写入的扩展字段能直接挂业务说明、敏感扩展字段不能（business-notes.ts 放开的口径）。
// 采纳字段条目的 alias 与 note 提议后 haystack（检索投影文字）出现中文名称与说明（AC2，复用已有的采纳 → 投影刷新流程）
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { haystack } from '../../app/.server/catalog';
import { tenantCatalog } from '../../app/.server/catalog/load';
import { closeDb, getDb } from '../../app/.server/db/client';
import { BusinessNoteError, saveBusinessNote } from '../../app/.server/business-notes';
import { auditLogs, knowledgeProposals, llmCalls } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { generateLabelGaps, LabelGapsError } from '../../app/.server/knowledge/label-gaps-run';
import { LABEL_GAPS_GENERATOR_VERSION } from '../../app/.server/knowledge/label-gaps';
import { acceptProposal, proposeMany, rejectProposal } from '../../app/.server/knowledge/proposals';
import { publishMapping, saveDraft } from '../../app/.server/mappings';
import { setLlmFetch } from '../../app/.server/llm';
import { resetDb } from '../http/harness';
import { drain, memberOf } from './fixtures';
import { CRM_ORDERS, publishedIdentitySources } from './identity-fixtures';
import { fakeLlm, json, platformDefault } from './llm-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(async () => { setLlmFetch(undefined); vi.unstubAllEnvs(); });

const USAGE = { prompt_tokens: 400, completion_tokens: 60 };

const calls = (tenantId: string) => getDb().select().from(llmCalls).where(eq(llmCalls.tenantId, tenantId));
const auditsOf = (tenantId: string, action: string) => getDb().select().from(auditLogs)
  .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, action)));

/** 假模型：从请求的 user JSON 里读这一批的条目，逐条回中文名称与说明（alias / note 的内容按条目名拼，断言时认得出） */
const echoBatch = (body: { messages: { content: string }[] }) => {
  const batch = JSON.parse(body.messages[1]!.content) as { items: { id: string; name: string }[] };
  return json({ items: batch.items.map(i => ({ targetId: i.id, alias: `${i.name}中文名`, note: `${i.name}的说明` })) }, USAGE);
};

/**
 * 身份打通数据源与订单映射，加一位管理员、一位分析师；CRM 订单映射发 v2 加扩展字段 x_amount_fen（目录里唯一没有中文名的
 * 字段条目：标准字段的名称是中文标签），再发布两个无中文名的指标（base 各异）与一个挂在 customer_count 指标上的标签
 * （只依赖指标、dependencies.entities 为空，落「没有实体的标签」那一批）。预期三批：entity:order（扩展字段 + order 指标）、
 * entity:customer（customer 指标）、null（标签）
 */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const admin = await memberOf(s.acme, 'admin@acme.com', 'admin');
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  await saveDraft(s.author, s.orderMappings!.crm, `${CRM_ORDERS}extensions:\n  x_amount_fen: { type: integer, expr: amount * 100 }\n`);
  await publishMapping(s.reviewer, s.orderMappings!.crm, 2);
  await drain();
  await createDefinition(analyst, 'metric', 'order_gmv', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 订单金额合计\n');
  await publishDefinition(s.reviewer, 'metric', 'order_gmv', 1);
  await createDefinition(analyst, 'metric', 'customer_count', 'base: customer\nmeasure: { agg: count }\ndescription: 消费者数量\n');
  await publishDefinition(s.reviewer, 'metric', 'customer_count', 1);
  await createDefinition(analyst, 'tag', 'big_buyer', 'metric: customer_count\nrules:\n  - { value: high, when: { gte: 100 } }\ndefault: low\n');
  await publishDefinition(s.reviewer, 'tag', 'big_buyer', 1);
  await tenantCatalog(s.acme); // 先把读取时的补记做掉
  return { ...s, admin, analyst };
}

describe('补全中文名称', () => {
  it('每个入选条目各得一条 alias 与一条 note 提议：请求次数等于实体批数，每次请求只含这一批的条目；已有中文名或知识的条目不入选', async () => {
    const { acme, admin } = await setup();
    platformDefault();
    const { f, received } = fakeLlm(setLlmFetch, (_n, body) => echoBatch(body));

    const out = await generateLabelGaps(admin);
    expect(out).toEqual({ created: 8, existing: 0, rejected: 0, invalid: 0, stale: 0, batches: 3 });
    expect(f).toHaveBeenCalledTimes(3); // 请求次数 = 批数（两个实体批 + 没有实体的标签批）
    // 批按实体排序（没有实体的标签批在最后），每次请求只含这一批的条目
    const batchOf = (i: number) => JSON.parse(received[i]!.body.messages[1]!.content) as { entity: string; items: { id: string }[] };
    expect(batchOf(0).entity).toBe('entity:customer');
    expect(batchOf(0).items.map(i => i.id)).toEqual(['metric:customer_count']);
    expect(batchOf(1).entity).toBe('entity:order');
    expect(batchOf(1).items.map(i => i.id)).toEqual(['field:order.x_amount_fen', 'metric:order_gmv']);
    expect(batchOf(2).entity).toBeNull();
    expect(batchOf(2).items.map(i => i.id)).toEqual(['tag:big_buyer']);
    // 标准字段（中文名是中文标签）与实体、数据源整类不在任何一批里
    for (const req of received) for (const id of ['field:order.status', 'entity:order', 'source:CRM']) {
      expect(req.body.messages[1]!.content).not.toContain(`"id":"${id}"`);
    }

    const rows = await getDb().select().from(knowledgeProposals).where(eq(knowledgeProposals.tenantId, acme));
    // sort() 按字符串比较：alias 行在前、note 行在后，各组内按 targetId 排
    expect(rows.map(r => [r.kind, r.targetId]).sort()).toEqual([
      ['alias', 'field:order.x_amount_fen'], ['alias', 'metric:customer_count'],
      ['alias', 'metric:order_gmv'], ['alias', 'tag:big_buyer'],
      ['note', 'field:order.x_amount_fen'], ['note', 'metric:customer_count'],
      ['note', 'metric:order_gmv'], ['note', 'tag:big_buyer'],
    ]);
    const alias = rows.find(r => r.kind === 'alias' && r.targetId === 'metric:order_gmv')!;
    expect(alias).toMatchObject({ content: { alias: 'order_gmv中文名' }, generatorVersion: LABEL_GAPS_GENERATOR_VERSION, status: 'proposed' });
    expect(alias.evidence).toEqual([{ ref: 'metric:order_gmv', version: 1 }]);

    const [audit] = await auditsOf(acme, 'knowledge_proposal.label_gaps_generated');
    expect(audit).toMatchObject({ targetType: 'tenant', targetId: acme,
      detail: { created: 8, existing: 0, rejected: 0, invalid: 0, stale: 0, batches: 3 } });

    // 二次运行：条目都有了待审的 alias / note 提议，调模型前剔光，不发请求
    const second = await generateLabelGaps(admin);
    expect(second).toEqual({ created: 0, existing: 0, rejected: 0, invalid: 0, stale: 0, batches: 0 });
    expect(f).toHaveBeenCalledTimes(3);
    expect(await getDb().select().from(knowledgeProposals).where(eq(knowledgeProposals.tenantId, acme))).toHaveLength(8);
  });

  it('已有被拒过的 alias 提议的条目调模型前剔掉：它所在的批剔光不发请求，其他批照发、照常生成提议', async () => {
    const { acme, admin, analyst } = await setup();
    platformDefault();
    // customer_count 是 entity:customer 批里唯一的条目：先提一条 alias 提议再拒掉
    const [proposed] = (await getDb().transaction(tx => proposeMany(tx, acme, [{
      targetId: 'metric:customer_count', kind: 'alias', content: { alias: '客户数' },
      evidence: [{ ref: 'metric:customer_count', version: 1 }], generatorVersion: LABEL_GAPS_GENERATOR_VERSION,
    }]))).created;
    await rejectProposal(analyst, proposed!.id, '不是这个叫法');
    const { f, received } = fakeLlm(setLlmFetch, (_n, body) => echoBatch(body));

    const out = await generateLabelGaps(admin);
    expect(out).toEqual({ created: 6, existing: 0, rejected: 0, invalid: 0, stale: 0, batches: 2 });
    expect(f).toHaveBeenCalledTimes(2); // entity:customer 批剔光，不发请求
    const sent = received.map(r => JSON.parse(r.body.messages[1]!.content) as { entity: string | null; items: { id: string }[] });
    expect(sent.map(b => b.entity)).toEqual(['entity:order', null]);
    for (const req of received) expect(req.body.messages[1]!.content).not.toContain('metric:customer_count');

    const rows = await getDb().select().from(knowledgeProposals).where(eq(knowledgeProposals.tenantId, acme));
    // customer_count 只有那条被拒的 alias 提议，没有新行；其他条目照常各一条 alias 与 note
    expect(rows.filter(r => r.targetId === 'metric:customer_count').map(r => [r.kind, r.status]))
      .toEqual([['alias', 'rejected']]);
    expect(rows.filter(r => r.status === 'proposed').map(r => [r.kind, r.targetId]).sort()).toEqual([
      ['alias', 'field:order.x_amount_fen'], ['alias', 'metric:order_gmv'], ['alias', 'tag:big_buyer'],
      ['note', 'field:order.x_amount_fen'], ['note', 'metric:order_gmv'], ['note', 'tag:big_buyer'],
    ]);
  });

  it('采纳字段条目的 alias 与 note 提议后，haystack 里出现新的中文名称与说明（AC2）', async () => {
    const { acme, admin, analyst } = await setup();
    platformDefault();
    fakeLlm(setLlmFetch, (_n, body) => echoBatch(body));
    await generateLabelGaps(admin);

    const before = haystack((await tenantCatalog(acme)).entries.find(e => e.id === 'field:order.x_amount_fen')!);
    expect(before).not.toContain('x_amount_fen中文名');
    expect(before).not.toContain('x_amount_fen的说明');

    const rows = await getDb().select().from(knowledgeProposals)
      .where(and(eq(knowledgeProposals.tenantId, acme), eq(knowledgeProposals.targetId, 'field:order.x_amount_fen')));
    expect(rows).toHaveLength(2); // 一条 alias、一条 note
    for (const r of rows) await acceptProposal(analyst, r.id);

    const after = haystack((await tenantCatalog(acme)).entries.find(e => e.id === 'field:order.x_amount_fen')!);
    expect(after).toContain('x_amount_fen中文名');
    expect(after).toContain('x_amount_fen的说明');
  });

  it('每次模型请求在 llm_calls 记一行（用途 knowledge_proposal、发起人邮箱、共用一个 turn_id）；未配置模型服务 409 不发请求；非管理员 403', async () => {
    const { acme, admin, analyst } = await setup();
    platformDefault();
    fakeLlm(setLlmFetch, (_n, body) => echoBatch(body));
    await generateLabelGaps(admin);

    const logged = await calls(acme);
    expect(logged).toHaveLength(3);
    for (const row of logged) expect(row).toMatchObject({ purpose: 'knowledge_proposal', actorEmail: 'admin@acme.com', error: null });
    expect(new Set(logged.map(r => r.turnId)).size).toBe(1); // 一次操作的各批共用一个 turn_id

    await expect(generateLabelGaps(analyst)).rejects.toMatchObject({ init: { status: 403 } });
    vi.stubEnv('LLM_BASE_URL', '');
    vi.stubEnv('LLM_MODEL', '');
    vi.stubEnv('LLM_API_KEY', '');
    const none = await generateLabelGaps(admin).then(() => { throw new Error('应当失败'); }, (e: unknown) => e as LabelGapsError);
    expect(none).toBeInstanceOf(LabelGapsError);
    expect(none).toMatchObject({ status: 409, message: expect.stringContaining('未配置模型服务') });
    expect((await calls(acme)).filter(c => c.error === null)).toHaveLength(3); // 409 不发请求
  });

  it('任何一批模型失败：422 并记 label_gaps_failed 审计（只有错误摘要），全部批次收集完再落库，失败不写提案', async () => {
    const { acme, admin } = await setup();
    platformDefault();
    // 第一批（customer）成功、第二批（order）失败：已收集的第一批也不落库
    fakeLlm(setLlmFetch, (n, body) => (n === 1 ? echoBatch(body) : new Response('upstream sk-platform-secret exploded', { status: 500 })));

    const failure = await generateLabelGaps(admin).then(() => { throw new Error('应当失败'); }, (e: unknown) => e as LabelGapsError);
    expect(failure).toBeInstanceOf(LabelGapsError);
    expect(failure).toMatchObject({ status: 422, message: expect.stringContaining('500') });
    const [audit] = await auditsOf(acme, 'knowledge_proposal.label_gaps_failed');
    expect(audit).toMatchObject({ targetType: 'tenant', targetId: acme, detail: { error: expect.stringContaining('500') } });
    expect(JSON.stringify(audit!.detail)).not.toContain('sk-platform-secret');
    expect(JSON.stringify(audit!.detail)).not.toContain('x_amount_fen'); // 不记提示词与条目标识
    expect(await auditsOf(acme, 'knowledge_proposal.label_gaps_generated')).toHaveLength(0);
    expect(await getDb().select().from(knowledgeProposals).where(eq(knowledgeProposals.tenantId, acme))).toHaveLength(0);
    expect((await calls(acme))[1]).toMatchObject({ purpose: 'knowledge_proposal', error: expect.stringContaining('500') });
  });
  it('映射写入的扩展字段可以直接挂业务说明，标成敏感的扩展字段不行（BusinessNoteError），没写过的字段仍是「没有字段」', async () => {
    const { author, reviewer, orderMappings, admin } = await setup();
    await saveDraft(author, orderMappings!.crm,
      `${CRM_ORDERS}extensions:\n  x_amount_fen: { type: integer, expr: amount * 100 }\n  x_buyer_phone: { type: string, expr: string(customer), sensitive: true }\n`);
    await publishMapping(reviewer, orderMappings!.crm, 3);
    await drain();
    await expect(saveBusinessNote(admin, { entity: 'order', field: 'x_amount_fen', note: '金额（分）' })).resolves.toBeTypeOf('string');
    await expect(saveBusinessNote(admin, { entity: 'order', field: 'x_buyer_phone', note: '买家手机号' }))
      .rejects.toThrow(new BusinessNoteError('order.x_buyer_phone 是敏感字段，不能挂业务说明'));
    await expect(saveBusinessNote(admin, { entity: 'order', field: 'x_nope', note: '无' })).rejects.toThrow('没有字段 x_nope');
  });
});
