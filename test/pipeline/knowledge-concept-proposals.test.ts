// test/pipeline/knowledge-concept-proposals.test.ts —— 业务概念提案（kind: 'concept'，ADR-0063 / ADR-0046）的接缝：
// 目标是 concept-new:<小写名称>（还没有标识的新概念）或 concept:<concept_id>（修改已有概念），依据摘要取关联条目
//（concept: 目标再追加当前未停用行的 ID，概念被手工改过再接受就 409）；接受走 saveConceptInTx（与手工新建同一条校验与
// 审计 concept.saved、目录版本 +1），接受前不进 listConcepts、目录与检索，作者（created_by_email 与审计 actor）是接受的成员；
// 成员可以先修改再接受（改后的值写入，提案的目标、内容与指纹保持原值），同名已存在时接受 400、提案仍 proposed；
// 拒绝后同内容不再提出；内容不合法 400 不写入，批量里计 invalid 不连累整批；查看者 403
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { expand, groupItems, search } from '../../app/.server/catalog';
import { tenantCatalog } from '../../app/.server/catalog/load';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, catalogVersions, knowledgeConcepts, knowledgeProposals } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { definitionHash } from '../../app/.server/knowledge/basis';
import { listConcepts, retireConcept, saveConcept } from '../../app/.server/knowledge/concepts';
import { acceptProposal, listProposals, proposeKnowledge, proposeMany, rejectProposal, type ProposalInput } from '../../app/.server/knowledge/proposals';
import { resetDb } from '../http/harness';
import { memberOf } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n';
const GEN = 'test-gen-1';
const EVIDENCE = [{ ref: 'metric:paid_revenue', version: 1 }];
const CONTENT = { name: 'GMV 客户', definition: '下单金额高的客户', relatedIds: ['metric:paid_revenue'] };
const gmvTarget = (name = CONTENT.name) => `concept-new:${name.trim().toLowerCase()}`;

const latestVersion = async (tenantId: string) => (await getDb().select().from(catalogVersions)
  .where(eq(catalogVersions.tenantId, tenantId)).orderBy(desc(catalogVersions.version)).limit(1))[0];
const proposalRows = (tenantId: string) => getDb().select().from(knowledgeProposals).where(eq(knowledgeProposals.tenantId, tenantId));
const conceptRows = (tenantId: string) => getDb().select().from(knowledgeConcepts).where(eq(knowledgeConcepts.tenantId, tenantId));
const proposalAudits = (tenantId: string) => getDb().select().from(auditLogs)
  .where(eq(auditLogs.tenantId, tenantId)).then(rows => rows.filter(r => r.action.startsWith('knowledge_proposal.')));
const propose = (tenantId: string, input: Omit<ProposalInput, 'evidence' | 'generatorVersion'> & Partial<ProposalInput>) =>
  getDb().transaction(tx => proposeKnowledge(tx, tenantId, { evidence: EVIDENCE, generatorVersion: GEN, ...input }));
type BatchInput = Parameters<typeof propose>[1];
const batch = (tenantId: string, inputs: BatchInput[], opts?: { expectedBases?: Map<string, string> }) =>
  getDb().transaction(tx => proposeMany(tx, tenantId, inputs.map(i => ({ evidence: EVIDENCE, generatorVersion: GEN, ...i })), opts));

/** 做一件事，断言目录版本 +1、原因是 reason */
async function expectBump<T>(tenantId: string, reason: string, act: () => Promise<T>): Promise<T> {
  const before = (await latestVersion(tenantId))?.version ?? 0;
  const out = await act();
  expect(await latestVersion(tenantId), reason).toMatchObject({ version: before + 1, reason });
  return out;
}

/** 身份打通数据源与订单映射，加一位分析师、一位查看者，发布指标 paid_revenue */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  const viewer = await memberOf(s.acme, 'view@acme.com', 'viewer');
  await createDefinition(analyst, 'metric', 'paid_revenue', REVENUE);
  await publishDefinition(s.reviewer, 'metric', 'paid_revenue', 1);
  await tenantCatalog(s.acme); // 先把读取时的补记做掉
  return { ...s, analyst, viewer };
}

describe('业务概念提案', () => {
  it('concept-new 提案：接受前不进 listConcepts、目录与检索，接受后进；作者是接受的成员，记审计 concept.saved 与 knowledge_proposal.accepted、目录版本 +1；目标后缀要等于内容里名称的小写', async () => {
    const { acme, analyst } = await setup();
    const p = (await propose(acme, { targetId: gmvTarget(), kind: 'concept', content: CONTENT }))!;
    expect(p).toMatchObject({
      status: 'proposed', kind: 'concept', targetId: gmvTarget(), generatorVersion: GEN, evidence: EVIDENCE,
      content: CONTENT, basedOn: [{ id: 'metric:paid_revenue', hash: definitionHash(REVENUE) }],
    });
    // 目标后缀是名称去空白的小写：大写对不上 400 不写入
    await expect(propose(acme, { targetId: 'concept-new:GMV 客户', kind: 'concept', content: CONTENT }))
      .rejects.toMatchObject({ status: 400, message: '概念提案的目标要与内容里的名称一致' });
    expect(await proposalRows(acme)).toHaveLength(1);

    // 接受前：目录、检索里都没有
    expect(await listConcepts(getDb(), acme)).toEqual([]);
    const c = await tenantCatalog(acme);
    expect(groupItems(c, 'group:concepts')).toBeNull();
    expect(search(c, 'GMV 客户').some(e => e.kind === 'concept')).toBe(false);

    const a = await expectBump(acme, 'concept.saved', () => acceptProposal(analyst, p.id));
    expect(a).toMatchObject({ status: 'accepted', reviewedByEmail: 'an@acme.com', kind: 'concept', content: CONTENT, fingerprint: p.fingerprint });
    expect(a.acceptedRef).toBeTruthy();
    // 接受后：listConcepts、目录（条目与 group:concepts）、检索里都有，作者是接受的成员
    const concepts = await listConcepts(getDb(), acme);
    expect(concepts).toHaveLength(1);
    expect(concepts[0]).toMatchObject({ conceptId: a.acceptedRef, ...CONTENT, createdByEmail: 'an@acme.com', retiredAt: null });
    const c2 = await tenantCatalog(acme);
    expect(expand(c2, `concept:${a.acceptedRef}`)).toMatchObject({ kind: 'concept', name: 'GMV 客户', definition: '下单金额高的客户' });
    expect(groupItems(c2, 'group:concepts')).toMatchObject({ entries: [`concept:${a.acceptedRef}`] });
    expect(search(c2, 'GMV 客户').map(e => e.id)).toContain(`concept:${a.acceptedRef}`);
    // 审计：concept.saved 的作者是接受的成员，另有 knowledge_proposal.accepted
    const [saved] = await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'concept.saved')));
    expect(saved).toMatchObject({ actorEmail: 'an@acme.com', targetType: 'knowledge', detail: { conceptId: a.acceptedRef, name: 'GMV 客户' } });
    expect((await proposalAudits(acme)).map(l => [l.action, l.actorEmail])).toEqual([['knowledge_proposal.accepted', 'an@acme.com']]);
    // listProposals 可按 kind 筛选（后续页面票按 kind + status 取待处理的概念提案）
    expect(await listProposals(getDb(), acme, { kind: 'concept', status: 'proposed' })).toEqual([]);
    expect((await listProposals(getDb(), acme, { kind: 'concept' })).map(r => r.status)).toEqual(['accepted']);
    // 指纹相同再提返回已有的那条
    expect(await propose(acme, { targetId: gmvTarget(), kind: 'concept', content: CONTENT })).toMatchObject({ id: p.id, status: 'accepted' });
  });

  it('修改后接受：改名称与定义写入改后的值，提案的目标、内容与指纹保持原值；同名已存在时接受 400 提案仍 proposed；内容不合法 400；查看者 403', async () => {
    const { acme, analyst, viewer } = await setup();
    const p = (await propose(acme, { targetId: gmvTarget(), kind: 'concept', content: CONTENT }))!;
    // 改名称接受：目标还是提出时的 concept-new:，保存的概念用改后的名称
    const a = await acceptProposal(analyst, p.id, { name: '成交客户', definition: '近一年下单金额最高的客户', relatedIds: ['metric:paid_revenue'] });
    expect(a).toMatchObject({
      status: 'accepted', reviewedByEmail: 'an@acme.com', targetId: gmvTarget(),
      content: CONTENT, fingerprint: p.fingerprint, acceptedRef: expect.any(String),
    });
    const rows = await conceptRows(acme);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: '成交客户', definition: '近一年下单金额最高的客户', relatedIds: ['metric:paid_revenue'], createdByEmail: 'an@acme.com' });
    expect(a.acceptedRef).toBe(rows[0]!.conceptId);

    // 手工建一个同名概念，再接受同名提案 400：不自动合并，提案仍 proposed
    const dup = (await propose(acme, { targetId: 'concept-new:成交客户', kind: 'concept', content: { ...CONTENT, name: '成交客户', definition: '另一个定义' } }))!;
    await expect(acceptProposal(analyst, dup.id)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('已有同名的业务概念') });
    expect((await proposalRows(acme)).find(r => r.id === dup.id)).toMatchObject({ status: 'proposed', acceptedRef: null });
    // 修改后的内容不合法（名称去空白后为空）同样 400、提案仍 proposed
    await expect(acceptProposal(analyst, dup.id, { name: '  ', definition: 'x', relatedIds: [] }))
      .rejects.toMatchObject({ status: 400, message: '概念名称去掉首尾空白后要 1–30 字' });
    expect((await proposalRows(acme)).find(r => r.id === dup.id)).toMatchObject({ status: 'proposed', acceptedRef: null });
    expect(await conceptRows(acme)).toHaveLength(1);

    // 查看者没有 definitions:draft：接受 403
    await expect(acceptProposal(viewer, dup.id)).rejects.toMatchObject({ init: { status: 403 } });
    expect((await proposalRows(acme)).find(r => r.id === dup.id)).toMatchObject({ status: 'proposed' });
  });

  it('concept:<id> 修改已有概念：接受后停用旧行、插入同 concept_id 的新行（acceptedRef 是 concept_id）；依据里带当前行 ID，概念被手工改过再接受 409', async () => {
    const { acme, analyst } = await setup();
    const { conceptId } = await saveConcept(analyst, { name: 'GMV 客户', definition: '下单金额高的客户', relatedIds: ['metric:paid_revenue'] });
    const p = (await propose(acme, {
      targetId: `concept:${conceptId}`, kind: 'concept',
      content: { ...CONTENT, definition: '近一年下单金额最高的客户' },
    }))!;
    // 依据摘要是关联条目的依据，再追加当前未停用行的 ID（概念被改过就对不上）
    expect(p.basedOn).toEqual([
      { id: 'metric:paid_revenue', hash: definitionHash(REVENUE) },
      { id: `concept:${conceptId}`, hash: expect.any(String) },
    ]);

    const a = await expectBump(acme, 'concept.saved', () => acceptProposal(analyst, p.id));
    expect(a).toMatchObject({ status: 'accepted', reviewedByEmail: 'an@acme.com', acceptedRef: conceptId });
    const rows = await conceptRows(acme);
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.retiredAt)).toMatchObject({ conceptId, definition: '下单金额高的客户' });
    expect(rows.find(r => !r.retiredAt)).toMatchObject({ conceptId, definition: '近一年下单金额最高的客户', createdByEmail: 'an@acme.com' });
    expect(await listConcepts(getDb(), acme)).toEqual([expect.objectContaining({ conceptId, definition: '近一年下单金额最高的客户' })]);

    // 概念先被手工改过（停用旧行、插入新行）再接受：提案依据里记的行 ID 对不上，409「依据已变化」、提案仍 proposed
    const q = (await propose(acme, {
      targetId: `concept:${conceptId}`, kind: 'concept', content: { ...CONTENT, definition: '又改了一版' },
    }))!;
    await saveConcept(analyst, { conceptId, name: 'GMV 客户', definition: '手工改的定义', relatedIds: ['metric:paid_revenue'] });
    await expect(acceptProposal(analyst, q.id)).rejects.toMatchObject({ status: 409, message: '依据已变化' });
    expect((await proposalRows(acme)).find(r => r.id === q.id)).toMatchObject({ status: 'proposed', acceptedRef: null });
    expect((await conceptRows(acme)).find(r => !r.retiredAt)).toMatchObject({ definition: '手工改的定义' });
  });

  it('拒绝后同内容再提出返回 null；目标、内容与关联不合法 400 不写入；批量里计 invalid 不连累整批', async () => {
    const { acme, analyst, orderMappings } = await setup();
    const p = (await propose(acme, { targetId: gmvTarget(), kind: 'concept', content: CONTENT }))!;
    await rejectProposal(analyst, p.id, '口径不对');
    expect(await propose(acme, { targetId: gmvTarget(), kind: 'concept', content: CONTENT })).toBeNull();
    expect(await proposalRows(acme)).toHaveLength(1);

    // 已停用的概念不能作为 concept: 目标（要有未停用的行）
    const { conceptId } = await saveConcept(analyst, { name: '复购客户', definition: '多次下单的客户', relatedIds: ['metric:paid_revenue'] });
    await retireConcept(analyst, conceptId);
    const bad: (Parameters<typeof propose>[1] & { message?: string })[] = [
      { targetId: 'concept-new:x', kind: 'concept', content: {}, message: '概念名称去掉首尾空白后要 1–30 字' },
      { targetId: `concept-new:${'长'.repeat(30)}`, kind: 'concept', content: { ...CONTENT, name: '长'.repeat(31) }, message: '概念名称去掉首尾空白后要 1–30 字' },
      { targetId: 'concept-new:普通客户', kind: 'concept', content: { name: '普通客户', definition: '', relatedIds: ['entity:order'] }, message: '没有关联指标或标签时必须填写定义' },
      { targetId: 'concept-new:别的名字', kind: 'concept', content: CONTENT, message: '概念提案的目标要与内容里的名称一致' },
      // concept 种类只接受概念目标，其他种类不能用概念目标
      { targetId: 'metric:paid_revenue', kind: 'concept', content: CONTENT, message: '业务概念提案的目标只能以 concept: 或 concept-new: 开头' },
      { targetId: gmvTarget(), kind: 'alias', content: { alias: 'x' }, message: '概念目标只能用于业务概念提案' },
      { targetId: `concept:${conceptId}`, kind: 'note', content: { note: 'x' }, message: '概念目标只能用于业务概念提案' },
      // concept: 目标要有未停用的行（不存在、不是 UUID、已停用都一样）
      { targetId: `concept:${conceptId}`, kind: 'concept', content: CONTENT, message: '没有这个业务概念' },
      { targetId: 'concept:00000000-0000-0000-0000-000000000000', kind: 'concept', content: CONTENT, message: '没有这个业务概念' },
      { targetId: 'concept:not-a-uuid', kind: 'concept', content: CONTENT, message: '没有这个业务概念' },
      // 概念提案不挂映射字段；关联条目要在目录里（提出时就校验，与 saveConcept 一致）
      { targetId: gmvTarget(), mappingId: orderMappings!.loyalty, kind: 'concept', content: CONTENT, message: '业务概念提案不能指定映射字段' },
      { targetId: gmvTarget(), kind: 'concept', content: { ...CONTENT, relatedIds: ['metric:nope'] }, message: '指标 nope 没有已发布的版本' },
    ];
    for (const { message, ...input } of bad) {
      await expect(propose(acme, input), JSON.stringify(input)).rejects.toMatchObject(message ? { status: 400, message } : { status: 400 });
    }
    expect(await proposalRows(acme)).toHaveLength(1);
    expect(await conceptRows(acme)).toHaveLength(1); // 手工建的那条还在（停用只打 retired_at，不另插行），提案没写概念

    // 批量：不合法的一条只回滚自己、计 invalid，不作废整批
    const mixed = await batch(acme, [
      { targetId: `concept-new:${'长'.repeat(30)}`, kind: 'concept', content: { ...CONTENT, name: '长'.repeat(31) } },
      { targetId: 'concept-new:复购客户', kind: 'concept', content: { name: '复购客户', definition: '多次下单的客户', relatedIds: ['metric:paid_revenue'] } },
    ]);
    expect(mixed.created.map(r => [r.kind, r.content])).toEqual([['concept', { name: '复购客户', definition: '多次下单的客户', relatedIds: ['metric:paid_revenue'] }]]);
    expect(mixed.invalid).toEqual([{ index: 0, reason: expect.stringContaining('1–30') }]);
    expect(await proposalRows(acme)).toHaveLength(2);
  });
});
