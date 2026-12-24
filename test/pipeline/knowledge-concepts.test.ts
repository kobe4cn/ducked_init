// test/pipeline/knowledge-concepts.test.ts —— 业务概念的存储与增改停用（ADR-0063，#1605）的接缝：saveConcept 新建、带 conceptId 修改
// （停用旧行、插入同 concept_id 的新行，旧版本留着）、retireConcept 停用，每次都记审计（detail 只有概念 ID、名称与关联，
// 不记定义全文）；概念进目录（#1606）：新建、修改、停用各记一版目录版本，差异里分别是新增 / 改动 / 删除 concept:<conceptId>（改名不变）；
// listConcepts 给出每个概念是否需复核（关联的指标或标签改过定义、或已经不在了）
import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG_ACTIONS } from '../../app/.server/catalog/tx';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, catalogVersions, knowledgeConcepts } from '../../app/.server/db/schema';
import { createDefinition, deleteDefinition, publishDefinition, saveDslDraft } from '../../app/.server/dsl-definitions';
import { definitionHash } from '../../app/.server/knowledge/basis';
import { listConcepts, retireConcept, saveConcept } from '../../app/.server/knowledge/concepts';
import { resetDb } from '../http/harness';
import { memberOf, newTenant } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
const GMV = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';

const latestVersion = async (tenantId: string) => (await getDb().select().from(catalogVersions)
  .where(eq(catalogVersions.tenantId, tenantId)).orderBy(desc(catalogVersions.version)).limit(1))[0];

const rowsOf = (tenantId: string) => getDb().select().from(knowledgeConcepts).where(eq(knowledgeConcepts.tenantId, tenantId));
const auditOf = (tenantId: string, action: string) => getDb().select().from(auditLogs)
  .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, action)));

/** 身份打通数据源、一位已发布的营收指标，加分析师与查看者 */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  const viewer = await memberOf(s.acme, 'view@acme.com', 'viewer');
  await createDefinition(analyst, 'metric', 'revenue_365d', REVENUE);
  await publishDefinition(s.reviewer, 'metric', 'revenue_365d', 1);
  return { ...s, analyst, viewer };
}

describe('业务概念的增改停用', () => {
  it('新建、修改、停用各记审计；修改停用旧行、插入同 concept_id 的新行；没有 definitions:draft 的成员 403；各记一版目录版本（新增 / 改动 / 删除）', async () => {
    const { acme, analyst, viewer } = await setup();
    const input = { name: '高价值客户', definition: '近一年下单最多的客户', relatedIds: ['entity:order', 'metric:revenue_365d'] };

    // 查看者两种权限都没有：保存与停用都 403，不留行
    await expect(saveConcept(viewer, input)).rejects.toMatchObject({ init: { status: 403 } });
    await expect(retireConcept(viewer, randomUUID())).rejects.toMatchObject({ init: { status: 403 } });
    expect(await rowsOf(acme)).toEqual([]);

    // 两个动作都进了 CATALOG_ACTIONS（#1606 概念进目录后，改动就会随目录差异记一版）
    expect(CATALOG_ACTIONS.has('concept.saved')).toBe(true);
    expect(CATALOG_ACTIONS.has('concept.retired')).toBe(true);

    const before = (await latestVersion(acme))!.version;
    const { conceptId } = await saveConcept(analyst, input);
    const [row] = await rowsOf(acme);
    expect(row).toMatchObject({
      conceptId, name: '高价值客户', definition: '近一年下单最多的客户',
      relatedIds: ['entity:order', 'metric:revenue_365d'], createdByEmail: 'an@acme.com', retiredAt: null, retiredByEmail: null,
    });
    // based_on 与别名同口径：只有指标与标签有依据，实体与字段为空
    expect(row!.basedOn).toEqual([{ id: 'metric:revenue_365d', hash: definitionHash(REVENUE) }]);
    const [created] = await auditOf(acme, 'concept.saved');
    expect(created).toMatchObject({
      targetType: 'knowledge', targetId: row!.id,
      detail: { conceptId, name: '高价值客户', relatedIds: ['entity:order', 'metric:revenue_365d'] },
    });
    expect(Object.keys(created!.detail as object).sort()).toEqual(['conceptId', 'name', 'relatedIds']);
    // 概念进目录（#1606）：新建记一版目录版本，差异里是新增 concept:<conceptId>
    const v1 = (await latestVersion(acme))!;
    expect(v1.version).toBe(before + 1);
    expect(v1.diff.added).toContainEqual({ id: `concept:${conceptId}`, kind: 'concept', name: '高价值客户' });

    // 修改：停用旧行、插入同 concept_id 的新行（旧版本留在表里）；顺便改名，条目标识不变
    await saveConcept(analyst, {
      conceptId, name: '超级 VIP', definition: '近两年下单最多的客户', relatedIds: ['entity:order', 'metric:revenue_365d'],
    });
    const afterSave = await rowsOf(acme);
    expect(afterSave).toHaveLength(2);
    const [retired] = afterSave.filter(r => r.retiredAt);
    expect(retired).toMatchObject({ id: row!.id, conceptId, retiredByEmail: 'an@acme.com', definition: '近一年下单最多的客户' });
    const [current] = afterSave.filter(r => !r.retiredAt);
    expect(current).toMatchObject({ conceptId, definition: '近两年下单最多的客户', retiredAt: null });
    expect((await listConcepts(getDb(), acme)).map(c => c.definition)).toEqual(['近两年下单最多的客户']);
    expect((await auditOf(acme, 'concept.saved'))).toHaveLength(2);
    // 修改记一版，差异里是改动同一个 concept:<conceptId>（改名与改定义不换标识）
    const v2 = (await latestVersion(acme))!;
    expect(v2.version).toBe(before + 2);
    expect(v2.diff.changed).toContainEqual({ id: `concept:${conceptId}`, kind: 'concept', name: '超级 VIP', keys: expect.arrayContaining(['definition', 'name']) });

    // 停用：唯一未停用的行带 retired_at 与 retired_by_email，审计 detail 不记定义全文
    await retireConcept(analyst, conceptId);
    expect((await rowsOf(acme)).filter(r => !r.retiredAt)).toEqual([]);
    expect(await listConcepts(getDb(), acme)).toEqual([]);
    const [retiredAudit] = await auditOf(acme, 'concept.retired');
    expect(retiredAudit).toMatchObject({
      targetType: 'knowledge', targetId: current!.id,
      detail: { conceptId, name: '超级 VIP', relatedIds: ['entity:order', 'metric:revenue_365d'] },
    });
    expect(Object.keys(retiredAudit!.detail as object).sort()).toEqual(['conceptId', 'name', 'relatedIds']);
    // 停用记一版，差异里是删除（概念不再进目录）
    const v3 = (await latestVersion(acme))!;
    expect(v3.version).toBe(before + 3);
    expect(v3.diff.removed).toContainEqual({ id: `concept:${conceptId}`, kind: 'concept', name: '超级 VIP' });
  });

  it('名称必填且最多 30 字、未停用的不能重名（不分大小写）；定义最多 500 字、没有关联指标或标签时必填；关联最多 10 个且必须存在；不合法都 400 且不留行、审计', async () => {
    const { acme, analyst } = await setup();
    const valid = { definition: '下单多的客户', relatedIds: ['entity:order'] };
    // 名称：空白、超过 30 字都 400，30 字可以
    for (const name of ['', '   ', '名'.repeat(31)]) {
      await expect(saveConcept(analyst, { name, ...valid }), JSON.stringify(name)).rejects.toMatchObject({ status: 400 });
    }
    const { conceptId } = await saveConcept(analyst, { name: '名'.repeat(30), ...valid });
    expect((await rowsOf(acme))).toHaveLength(1);

    // 重名（不分大小写、去空白）400；同名修改自己不算重名；停用后名字可以再用
    await expect(saveConcept(analyst, { name: ' ' + '名'.repeat(30) + ' ', ...valid })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('同名') });
    await saveConcept(analyst, { name: 'vip 客户', ...valid });
    await expect(saveConcept(analyst, { name: 'VIP 客户', ...valid })).rejects.toMatchObject({ status: 400 });
    await saveConcept(analyst, { conceptId, name: '名'.repeat(30), definition: '改了定义', relatedIds: ['entity:order'] });
    await retireConcept(analyst, conceptId);
    await saveConcept(analyst, { name: '名'.repeat(30), ...valid }); // 停用后不占名字

    // 定义：没有关联指标或标签时必填、最多 500 字；关联了指标（或标签）时可以不填
    await expect(saveConcept(analyst, { name: '无定义概念', relatedIds: [] })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('定义') });
    await expect(saveConcept(analyst, { name: '无定义概念', relatedIds: ['entity:order', 'field:order.status'] })).rejects.toMatchObject({ status: 400 });
    await expect(saveConcept(analyst, { name: '定义太长', definition: '字'.repeat(501), relatedIds: ['entity:order'] })).rejects.toMatchObject({ status: 400 });
    await saveConcept(analyst, { name: '定义五百字', definition: '字'.repeat(500), relatedIds: [] });
    const { conceptId: linked } = await saveConcept(analyst, { name: '关联指标可不填定义', relatedIds: ['metric:revenue_365d'] });
    const [linkedRow] = await rowsOf(acme).then(rs => rs.filter(r => r.conceptId === linked));
    expect(linkedRow).toMatchObject({ definition: null });

    // 关联：最多 10 个、必须是目录里存在的实体 / 字段 / 指标 / 标签，敏感字段也不行
    const ten = Array.from({ length: 10 }, (_, i) => (i < 9 ? 'entity:order' : 'metric:revenue_365d'));
    await expect(saveConcept(analyst, { name: '关联太多', definition: '多', relatedIds: [...ten, 'field:order.status'] }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('10') });
    await saveConcept(analyst, { name: '关联十个', definition: '多', relatedIds: ten });
    for (const relatedIds of [['entity:不存在'], ['field:order.没有这个字段'], ['metric:revenue_365d', 'tag:未发布标签'], ['source:crm'], ['field:customer.name']]) {
      await expect(saveConcept(analyst, { name: '关联不合法', definition: '多', relatedIds }), relatedIds.join())
        .rejects.toMatchObject({ status: 400 });
    }

    // 别的租户的、不是 UUID 的、不存在的 conceptId 都 400；已停用的再停用 400
    const stranger = await memberOf(await newTenant('other'), 'an@other.com', 'analyst');
    await expect(saveConcept(stranger, { conceptId, name: '偷概念', ...valid })).rejects.toMatchObject({ status: 400 });
    await expect(saveConcept(analyst, { conceptId: '不是 UUID', name: '改名', ...valid })).rejects.toMatchObject({ status: 400 });
    await expect(saveConcept(analyst, { conceptId: randomUUID(), name: '改名', ...valid })).rejects.toMatchObject({ status: 400 });
    await expect(retireConcept(analyst, conceptId)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('已停用') });
    await expect(retireConcept(analyst, randomUUID())).rejects.toMatchObject({ status: 400 });
    await expect(retireConcept(analyst, '不是 UUID')).rejects.toMatchObject({ status: 400 });
    await expect(retireConcept(stranger, linked)).rejects.toMatchObject({ status: 400 });

    // 上面所有不合法的都没有留行、没有记审计：成功的保存各记一条，活跃概念就是那几个
    const active = await listConcepts(getDb(), acme);
    expect(active.map(c => c.name).sort()).toEqual(['关联十个', '关联指标可不填定义', '定义五百字', 'vip 客户', '名'.repeat(30)].sort());
    expect(await auditOf(acme, 'concept.saved')).toHaveLength(7);
    expect(await auditOf(acme, 'concept.retired')).toHaveLength(1);
  });

  it('关联的指标改过定义或已经不在了就是需复核；重新保存取新依据后不再需复核；只关联实体或字段的永远不需要', async () => {
    const { acme, analyst, reviewer } = await setup();
    const { conceptId } = await saveConcept(analyst, { name: '高价值客户', relatedIds: ['metric:revenue_365d'] });
    const needsReview = async (id: string) => (await listConcepts(getDb(), acme)).find(c => c.conceptId === id)!.needsReview;

    // 保存时取的依据与当前一致：不需复核
    expect(await needsReview(conceptId)).toBe(false);

    // 指标改了定义、发布 v2：依据摘要不同 → 需复核
    await saveDslDraft(analyst, 'metric', 'revenue_365d', GMV);
    await publishDefinition(reviewer, 'metric', 'revenue_365d', 2);
    expect(await needsReview(conceptId)).toBe(true);
    // 指标发布 v2 那一版：概念条目以「改动」出现（needsReview 翻转，预期行为），不另记一版
    const published = (await latestVersion(acme))!;
    expect(published.reason).toBe('definition.published');
    expect(published.diff.changed).toContainEqual({ id: `concept:${conceptId}`, kind: 'concept', name: '高价值客户', keys: ['needsReview'] });

    // 重新保存概念（取新的依据摘要）→ 不再需复核
    await saveConcept(analyst, { conceptId, name: '高价值客户', relatedIds: ['metric:revenue_365d'] });
    expect(await needsReview(conceptId)).toBe(false);

    // 指标删掉了：依据已经不在 → 需复核
    await deleteDefinition(reviewer, 'metric', 'revenue_365d');
    expect(await needsReview(conceptId)).toBe(true);

    // 再保存时换成实体与字段（没有依据）→ 不需复核；这样的概念保存前后都不需复核
    await saveConcept(analyst, { conceptId, name: '高价值客户', definition: '下单多的客户', relatedIds: ['entity:order', 'field:order.status'] });
    expect(await needsReview(conceptId)).toBe(false);
    const { conceptId: plain } = await saveConcept(analyst, { name: '普通概念', definition: '有状态的单', relatedIds: ['entity:order', 'field:order.status'] });
    expect(await needsReview(plain)).toBe(false);
  });
});
