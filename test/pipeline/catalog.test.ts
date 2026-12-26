// test/pipeline/catalog.test.ts —— 语义目录的加载（ADR-0041）：tenantCatalog 从平台库读出数据源、同步范围内的源表、已发布映射与自定义实体，
// 生成总览与条目；同步范围内还没映射的源表标「未映射」，范围外的不收，敏感字段与它们引用的源列不进目录；
// 源表带采集统计，实体带合并行数，字段带所映射源列的源端样本统计；发布的指标能展开、能按说明搜到，模板带产出列与最近一次快照；
// 实体字段与映射字段的业务说明保存后马上进目录、能搜到，清空后不再出现，敏感字段的说明不进目录；实体、已发布指标与标签的业务说明进 knowledge.note，
// 记审计（detail 只有 targetId）与一版目录，每次保存都存依据摘要；
// 映射发布、确认停用、定义发布与业务说明保存各记一版目录版本（原因是审计动作），目录没变的不记，可以取某版以来的差异；
// 自定义实体、合并组、源视图、同步范围、指标 / 标签 / 模板的发布与删除数据源也各记一版（删除后它的源表与源视图不再进目录）；源表加删列后重新采集记一版（source.profiled），只改统计的同步不记；
// 目录与最新一版不一致而没有事件记录时（能力说明变了），tenantCatalog 读取时补记一版，还没有版本的租户读取时记第 1 版，补记不与先锁租户行的事务死锁
// 指标、标签、模板条目带定义所属空间 spaceId（只作记录，不按它过滤，ADR-0048）；加这个键前后的差异只有它，已发布过定义或模板的租户读取时补记一版 catalog.detected
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { type CatalogEntry, expand, groupItems, groupOverview, search, toJson, toMarkdown } from '../../app/.server/catalog';
import { tenantCatalog } from '../../app/.server/catalog/load';
import { catalogChangesSince, diffCatalog, recordCatalogVersion, stripStats } from '../../app/.server/catalog/versions';
import { saveBusinessNote, targetNoteHistory } from '../../app/.server/business-notes';
import { createCustomEntity, deleteCustomEntity, publishCustomEntity } from '../../app/.server/custom-entities';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, businessNotes, catalogVersions, snapshots, tasks } from '../../app/.server/db/schema';
import { createDefinition, discardDslDraft, publishDefinition, saveDslDraft } from '../../app/.server/dsl-definitions';
import { confirmDisable, requestDisable } from '../../app/.server/mappings';
import { publishMergeGroup, saveMergeGroupDraft } from '../../app/.server/merge-groups';
import { syncSource } from '../../app/.server/source-sync';
import { createSourceView, publishSourceView } from '../../app/.server/source-views';
import { confirmWatermark, deleteSource, registerSource, relistSource, setSyncScope } from '../../app/.server/sources';
import { publishTemplate, saveDraft } from '../../app/.server/templates';
import { lockTenant } from '../../app/.server/tenant-lock';
import { resetDb } from '../http/harness';
import { groupedText } from '../catalog-groups';
import { defaultSpaceOf, drain, memberInNewSpace, memberOf, newTenant, publish, selectAllTables, useDefaultTemplates } from './fixtures';
import { CRM, CRM_ORDERS, LOYALTY, publishedIdentitySources, TRACKING_USERS } from './identity-fixtures';
import { grantOnSource, pgSourceInput, READER, seedIdentitySources } from './source-fixtures';

// 单个用例第三参的超时不吃全局倍数（test/README.md「测试超时倍数」），要放宽的用例自己乘上；规则同 vitest.config.ts：非数字或 ≤0 按 1
const parsedTimeoutScale = Number(process.env.CRM_TEST_TIMEOUT_SCALE ?? 1);
const TIMEOUT_SCALE = Number.isFinite(parsedTimeoutScale) && parsedTimeoutScale > 0 ? parsedTimeoutScale : 1;

// 目录的模板条目、模板的产出列与快照、自动启用记的目录版本都要默认模板自动启用：关掉 setup-env 默认打开的 CRM_TEST_SKIP_DEFAULT_TEMPLATES（#997）
useDefaultTemplates();
afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

/** 本租户最新一版目录版本；还没有版本时为 undefined */
const latestVersion = async (tenantId: string) => (await getDb().select().from(catalogVersions)
  .where(eq(catalogVersions.tenantId, tenantId)).orderBy(desc(catalogVersions.version)).limit(1))[0];

/** 做一件事，断言目录版本 +1、原因是 reason，返回新的一版 */
async function expectBump(tenantId: string, reason: string, act: () => Promise<unknown>) {
  const before = (await latestVersion(tenantId))?.version ?? 0;
  await act();
  const after = await latestVersion(tenantId);
  expect(after, reason).toMatchObject({ version: before + 1, reason });
  return after!;
}

describe('语义目录的加载', () => {
  it('收进同步范围内的源表（没映射的标未映射），不收范围外的，敏感字段与它们引用的源列不出现', async () => {
    const { acme, author, sources } = await publishedIdentitySources({ orders: true });
    await grantOnSource(`
      CREATE TABLE crm.stores (store_id text PRIMARY KEY, region text, updated_at timestamp NOT NULL);
      CREATE TABLE crm.audit_log (id int PRIMARY KEY, note text);
      GRANT SELECT ON ALL TABLES IN SCHEMA crm TO ${READER.user};`);
    await relistSource(author, sources.crm);
    await drain();
    await setSyncScope(author, sources.crm, { add: ['stores'] });
    await drain();

    const c = await tenantCatalog(acme);
    expect(expand(c, 'source:CRM')).toMatchObject({ tables: ['table:CRM/customers', 'table:CRM/orders', 'table:CRM/stores'] });
    expect(expand(c, 'table:CRM/stores')).toMatchObject({
      kind: 'table', mapped: false, entities: [], description: '源表，未映射',
      columns: expect.arrayContaining([{ name: 'store_id', type: expect.any(String) }, { name: 'region', type: expect.any(String) }]),
    });
    expect(expand(c, 'table:CRM/orders')).toMatchObject({ mapped: true, entities: ['entity:order'] });
    expect(expand(c, 'table:CRM/audit_log')).toBeNull();
    expect(expand(c, 'field:order.status')).toMatchObject({ lineage: expect.arrayContaining([expect.objectContaining({ source: 'CRM', table: 'orders' })]) });
    expect(expand(c, 'entity:customer')).toMatchObject({ tables: ['table:CRM/customers', 'table:会员/members', 'table:埋点/users'] });

    const sourcesGroup = toMarkdown(groupItems(c, 'group:sources')!);
    expect(sourcesGroup).toMatch(/table:CRM\/stores .*未映射/);
    expect(sourcesGroup).not.toContain('audit_log');

    const all = [groupedText(c), ...c.entries.flatMap(e => [toMarkdown(e), toJson(e)]),
      ...['手机 phone', '邮箱 email', '姓名 name', 'unionid external'].flatMap(q => [toMarkdown(search(c, q)), toJson(search(c, q))])].join('\n');
    for (const field of ['name', 'phone', 'email', 'external_id']) expect(all, field).not.toContain(`field:customer.${field}`);
    const customer = expand(c, 'entity:customer');
    expect(customer && 'fields' in customer && customer.fields.map(f => f.name)).not.toEqual(expect.arrayContaining(['name']));
    // 源表 customers 的敏感列：映射成 external_id 的 unionid，名字像敏感信息的 name / mobile / email
    expect(expand(c, 'table:CRM/customers')).toMatchObject({ columns: [{ name: 'id' }, { name: 'updated_at' }] });
    for (const word of ['unionid', 'mobile', 'full_name', 'external_id']) expect(all, word).not.toContain(word);
  });

  // 本地约 27 s（docs/test-plans/test-duration-report.md，publishedIdentitySources 平均 26.8 s）；#1671 门槛负载下超过 180 s，负载下各段一起变慢、都能跑完（TEST_TIMING 实测），不是卡住
  it('源表带采集统计，实体带合并行数，字段带源端样本；敏感列没有取值与范围，统计不进总览', async () => {
    const { acme } = await publishedIdentitySources({ orders: true });
    await drain();
    const c = await tenantCatalog(acme);

    const orders = expand(c, 'table:CRM/orders');
    expect(orders).toMatchObject({ stats: { rows: 6, sampleRows: 6, at: expect.any(String) } });
    const cols = orders?.kind === 'table' ? orders.stats!.columns : [];
    expect(cols.find(col => col.name === 'status')).toMatchObject({ nullRate: 0, top: [{ value: 'paid', rows: 5 }, { value: 'refunded', rows: 1 }] });
    expect(cols.find(col => col.name === 'created_at')).toMatchObject({ range: { min: expect.stringContaining('2024-04-01'), max: expect.stringContaining('2024-06-30') } });
    expect(cols.find(col => col.name === 'order_no')).not.toHaveProperty('range');
    expect(toMarkdown(orders!)).toContain('（采集时间）');

    // CRM 6 行加会员 5 行
    expect(expand(c, 'entity:order')).toMatchObject({ stats: { rows: 11, at: expect.any(String) } });
    expect(toMarkdown(expand(c, 'entity:order')!)).toContain('（最近一次合并）');
    expect(expand(c, 'field:order.status')).toMatchObject({ lineage: expect.arrayContaining([
      expect.objectContaining({ source: 'CRM', table: 'orders', sample: [expect.objectContaining({ name: 'status', top: [{ value: 'paid', rows: 5 }, { value: 'refunded', rows: 1 }] })] }),
    ]) });
    expect(toMarkdown(expand(c, 'field:order.status')!)).toContain('源端样本 `status`');

    // unionid 列名像敏感信息，采集不存取值；与其他像敏感信息的列一样不出现
    const customers = expand(c, 'table:CRM/customers');
    expect(customers?.kind === 'table' && customers.stats!.columns.map(col => col.name)).toEqual(['id', 'updated_at']);
    const all = [groupedText(c), ...c.entries.flatMap(e => [toMarkdown(e), toJson(e)])].join('\n');
    for (const word of ['wx_union_8', '张三', '13800000002', 'zhang@crm.test']) expect(all, word).not.toContain(word);
    expect(groupedText(c)).not.toMatch(/采集时间|最近一次合并|nullRate|sampleRows|"top"/);
  }, 180_000 * TIMEOUT_SCALE); // 上面注释：门槛负载下超过全局的 180 s（#1671），单个放宽显式乘上倍数

  it('发布的指标取最新发布版：能展开、能按说明搜到，草稿不算；自动启用的模板带产出列与快照', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    await createDefinition(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 旧口径\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    await saveDslDraft(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\nfilter:\n  - { field: status, op: eq, value: paid }\ndescription: 已支付订单的实付金额\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 2);
    await saveDslDraft(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: count }\ndescription: 草稿口径\n');
    await drain();

    const c = await tenantCatalog(acme);
    expect(expand(c, 'metric:paid_revenue')).toMatchObject({
      version: 2, description: '已支付订单的实付金额', measure: 'sum(amount)',
      dependencies: { entities: ['entity:order'], fields: ['field:order.amount', 'field:order.status'] },
    });
    expect(search(c, '已支付 实付金额')[0]?.id).toBe('metric:paid_revenue');
    expect(toMarkdown(groupItems(c, 'group:entity:order')!)).toContain('- metric:paid_revenue paid_revenue — 已支付订单的实付金额');
    expect(toJson(c.entries)).not.toMatch(/旧口径|草稿口径/);
    // 映射合并后平台自动启用的模板：产出列与最近一次快照
    expect(expand(c, 'template:rfm')).toMatchObject({
      version: 1, entities: ['entity:order', 'entity:customer'], columns: expect.arrayContaining([expect.objectContaining({ name: 'segment' })]),
      snapshot: { table: expect.stringMatching(/^gold\.rfm__/), rows: expect.any(Number), at: expect.any(String) },
    });
    expect(toMarkdown(groupItems(c, 'group:templates')!)).toContain('- template:rfm RFM 分层');
  });

  it('各模板的最新快照按统计日选：登记更晚的回刷快照不算最新，同一统计日取登记较晚的那张', async () => {
    const { acme } = await publishedIdentitySources({ orders: true });
    // 自动启用时登记的 rfm 快照（当天 asOf）过期掉，换成统计日与登记时间可控的
    await getDb().update(snapshots).set({ expiredAt: new Date() })
      .where(and(eq(snapshots.tenantId, acme), eq(snapshots.template, 'rfm')));
    /** 直接给 rfm 登记一张快照（不真算），统计日与登记时间可控，返回目录里认得的表名 */
    const register = async (asOf: string, createdAt: Date) => {
      const [task] = await getDb().insert(tasks).values({ tenantId: acme, kind: 'gold.rfm', status: 'succeeded', createdAt }).returning();
      await getDb().insert(snapshots).values({
        tenantId: acme, template: 'rfm', trigger: 'backfill', taskId: task!.id, table: `gold.rfm__${task!.id}`,
        params: { asOf }, rowCount: 5, createdAt, expiresAt: new Date(Date.now() + 86_400_000),
      });
      return `gold.rfm__${task!.id}`;
    };
    const snapshotTable = async () => {
      const entry = expand(await tenantCatalog(acme), 'template:rfm');
      return entry?.kind === 'template' ? entry.snapshot?.table ?? null : null;
    };

    // 先登记统计日 D 的快照，再登记统计日 D-1、但登记更晚的回刷快照：目录里该模板仍是 D 那张
    const dayD = await register('2024-08-01', new Date(Date.now() - 7_200_000));
    await register('2024-07-31', new Date(Date.now() - 3_600_000));
    expect(await snapshotTable()).toBe(dayD);
    // 同一统计日 D 再登记一张（登记最晚）：取它
    const late = await register('2024-08-01', new Date());
    expect(await snapshotTable()).toBe(late);
  });

  it('指标、标签、模板条目带定义所属空间 spaceId，只作记录：另一个空间的成员发布的标签也在目录里', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    const other = await memberInNewSpace(acme, 'b@acme.com');
    await createDefinition(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    await createDefinition(other, 'tag', 'spender', 'metric: paid_revenue\nrules:\n  - { value: high, when: { gte: 100 } }\ndefault: low\n');
    await publishDefinition(reviewer, 'tag', 'spender', 1);
    await drain();

    const c = await tenantCatalog(acme);
    const space = await defaultSpaceOf(acme);
    expect(expand(c, 'metric:paid_revenue')).toMatchObject({ spaceId: space });
    expect(expand(c, 'tag:spender')).toMatchObject({ spaceId: other.space.id });
    expect(expand(c, 'template:rfm')).toMatchObject({ spaceId: space });
  });

  it('加 spaceId 前后的目录差异只有这一个键；最新一版没有 spaceId 时读取补记一版，原因是 catalog.detected', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    await createDefinition(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    await createDefinition(author, 'tag', 'spender', 'metric: paid_revenue\nrules:\n  - { value: high, when: { gte: 100 } }\ndefault: low\n');
    await publishDefinition(reviewer, 'tag', 'spender', 1);
    await drain();

    const withoutSpaceId = (entries: CatalogEntry[]) => entries.map(e => {
      if (!('spaceId' in e)) return e;
      const { spaceId: _, ...rest } = e;
      return rest as CatalogEntry;
    });
    const current = stripStats(await tenantCatalog(acme));
    // 已发布的每个指标、标签、模板（含合并后自动启用的模板）
    const withSpace = new Set(current.filter(e => e.kind === 'metric' || e.kind === 'tag' || e.kind === 'template').map(e => e.id));
    expect([...withSpace]).toEqual(expect.arrayContaining(['metric:paid_revenue', 'tag:spender', 'template:rfm']));
    const diff = diffCatalog(withoutSpaceId(current), current);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(new Set(diff.changed.map(x => x.id))).toEqual(withSpace);
    for (const x of diff.changed) expect(x.keys, x.id).toEqual(['spaceId']);

    // 已发布过定义与模板的租户：最新一版还是加键前的样子，下次读目录补记一版
    const row = (await latestVersion(acme))!;
    await getDb().update(catalogVersions).set({ snapshot: withoutSpaceId(row.snapshot) })
      .where(and(eq(catalogVersions.tenantId, acme), eq(catalogVersions.version, row.version)));
    expect((await tenantCatalog(acme)).version).toBe(row.version + 1);
    const bumped = (await latestVersion(acme))!;
    expect(bumped).toMatchObject({ reason: 'catalog.detected', diff: { added: [], removed: [] } });
    expect(bumped.diff.changed.map(x => [x.id, x.keys])).toEqual(expect.arrayContaining([...withSpace].map(id => [id, ['spaceId']])));
    expect(bumped.diff.changed).toHaveLength(withSpace.size);
  });

  it('没有已发布定义和模板的租户，加 spaceId 前后的目录一样，读取不补记', async () => {
    const { acme } = await publishedIdentitySources();
    const row = (await latestVersion(acme))!;
    expect(row.snapshot.filter(e => ['metric', 'tag', 'template'].includes(e.kind))).toEqual([]);
    expect((await tenantCatalog(acme)).version).toBe(row.version);
    expect((await latestVersion(acme))!.version).toBe(row.version);
  });

  it('业务说明保存后不需要发布就进目录：实体字段说明在字段上，映射字段说明在各自的血缘下，能搜到；清空后不出现，敏感字段的说明不进目录', async () => {
    const { acme, author, mappings, orderMappings } = await publishedIdentitySources({ orders: true });
    await saveBusinessNote(author, { entity: 'order', field: 'status', note: '退款单也算一笔订单，状态记为 refunded' });
    await saveBusinessNote(author, { entity: 'order', field: 'status', mappingId: orderMappings!.loyalty, note: '会员系统的挂起单不进同步' });
    await saveBusinessNote(author, { entity: 'customer', field: 'name', note: '机密口径甲乙丙' });
    await saveBusinessNote(author, { entity: 'customer', field: 'name', mappingId: mappings.crm, note: '机密口径丁戊己' });

    let c = await tenantCatalog(acme);
    const status = expand(c, 'field:order.status');
    expect(status).toMatchObject({ note: '退款单也算一笔订单，状态记为 refunded' });
    const lineage = status?.kind === 'field' ? status.lineage : [];
    expect(lineage.find(l => l.source === '会员')).toMatchObject({ note: '会员系统的挂起单不进同步' });
    expect(lineage.find(l => l.source === 'CRM')).not.toHaveProperty('note');
    const md = toMarkdown(status!);
    expect(md).toContain('退款单也算一笔订单');
    expect(md).toContain('会员系统的挂起单不进同步');
    expect(search(c, '退款单')[0]?.id).toBe('field:order.status');
    expect(search(c, '挂起单')[0]?.id).toBe('field:order.status');
    const all = [groupedText(c), ...c.entries.flatMap(e => [toMarkdown(e), toJson(e)])].join('\n');
    expect(all).not.toContain('机密口径');
    expect(search(c, '机密口径')).toEqual([]);

    await saveBusinessNote(author, { entity: 'order', field: 'status', note: '' });
    await saveBusinessNote(author, { entity: 'order', field: 'status', mappingId: orderMappings!.loyalty, note: '' });
    c = await tenantCatalog(acme);
    expect(expand(c, 'field:order.status')).not.toHaveProperty('note');
    expect(toJson(c.entries)).not.toMatch(/退款单也算|挂起单/);
    expect(search(c, '挂起单')).toEqual([]);
  });

  it('实体、指标、标签的业务说明进 knowledge.note、能搜到、留历史，清空后不出现（标签先留着、最后再清空）；记审计与一版目录，存依据摘要；目标不存在或未发布 400，查看者 403', async () => {
    const { acme, author, reviewer, orderMappings } = await publishedIdentitySources({ orders: true });
    await createDefinition(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    await createDefinition(author, 'tag', 'spender', 'metric: paid_revenue\nrules:\n  - { value: high, when: { gte: 100 } }\ndefault: low\n');
    await publishDefinition(reviewer, 'tag', 'spender', 1);
    await createDefinition(author, 'metric', 'draft_only', 'base: order\nmeasure: { agg: count }\n');
    const viewer = await memberOf(acme, 'view@acme.com', 'viewer');

    await expectBump(acme, 'business_note.updated', () => saveBusinessNote(author, { targetId: 'entity:order', note: '  一张订单对应一次结账  ' }));
    await saveBusinessNote(author, { targetId: 'metric:paid_revenue', note: '扣掉优惠券之后的实付' });
    await saveBusinessNote(author, { targetId: 'tag:spender', note: '高消费人群看实付不看下单' });
    await saveBusinessNote(author, { targetId: 'metric:paid_revenue', note: '扣掉优惠券与包邮补贴之后的实付' });

    let c = await tenantCatalog(acme);
    expect(expand(c, 'entity:order')).toMatchObject({ knowledge: { note: '一张订单对应一次结账' } });
    expect(expand(c, 'metric:paid_revenue')).toMatchObject({ knowledge: { note: '扣掉优惠券与包邮补贴之后的实付' } });
    expect(expand(c, 'tag:spender')).toMatchObject({ knowledge: { note: '高消费人群看实付不看下单' } });
    expect(toMarkdown(expand(c, 'metric:paid_revenue')!)).toContain('业务说明：扣掉优惠券与包邮补贴之后的实付');
    expect(search(c, '结账')[0]?.id).toBe('entity:order');
    expect(search(c, '包邮补贴')[0]?.id).toBe('metric:paid_revenue');
    expect(search(c, '高消费人群')[0]?.id).toBe('tag:spender');
    expect((await targetNoteHistory(getDb(), acme, 'metric:paid_revenue')).map(v => [v.note, v.by]))
      .toEqual([['扣掉优惠券之后的实付', author.email], ['扣掉优惠券与包邮补贴之后的实付', author.email]]);

    // 审计 detail 只有 targetId，不含正文；依据摘要：指标与标签有已发布 YAML 的摘要，实体为 []
    const audits = await getDb().select().from(auditLogs)
      .where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'business_note.updated'))).orderBy(auditLogs.createdAt);
    expect(audits.map(a => [a.targetId, a.detail])).toEqual([
      ['entity:order', { targetId: 'entity:order' }], ['metric:paid_revenue', { targetId: 'metric:paid_revenue' }],
      ['tag:spender', { targetId: 'tag:spender' }], ['metric:paid_revenue', { targetId: 'metric:paid_revenue' }],
    ]);
    const rows = await getDb().select().from(businessNotes).where(eq(businessNotes.tenantId, acme)).orderBy(businessNotes.createdAt);
    expect(rows.map(r => [r.targetId, r.entity, r.field, r.basedOn.map(b => b.id)])).toEqual([
      ['entity:order', null, null, []], ['metric:paid_revenue', null, null, ['metric:paid_revenue']],
      ['tag:spender', null, null, ['tag:spender']], ['metric:paid_revenue', null, null, ['metric:paid_revenue']],
    ]);
    // 字段与映射字段的保存也存依据摘要，且不混进实体等的说明
    await saveBusinessNote(author, { entity: 'order', field: 'status', mappingId: orderMappings!.loyalty, note: '会员系统的取消单不进同步' });
    const [mapped] = await getDb().select().from(businessNotes)
      .where(and(eq(businessNotes.tenantId, acme), eq(businessNotes.field, 'status')));
    expect(mapped!.basedOn).toEqual([{ id: `mapping:${orderMappings!.loyalty}`, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(mapped!.targetId).toBeNull();

    // 不合法的目标 400、查看者 403，都不留记录
    const count = async () => (await getDb().select().from(businessNotes).where(eq(businessNotes.tenantId, acme))).length;
    const before = await count();
    for (const targetId of ['entity:nope', 'metric:draft_only', 'metric:nope', 'tag:nope', 'field:order.status', 'source:x', '', 42]) {
      await expect(saveBusinessNote(author, { targetId, note: '说明' }), String(targetId)).rejects.toMatchObject({ status: 400 });
    }
    await expect(saveBusinessNote(viewer, { targetId: 'entity:order', note: '说明' })).rejects.toMatchObject({ init: { status: 403 } });
    expect(await count()).toBe(before);

    // 清空后不再出现
    await saveBusinessNote(author, { targetId: 'metric:paid_revenue', note: '' });
    await saveBusinessNote(author, { targetId: 'entity:order', note: '' });
    c = await tenantCatalog(acme);
    expect(expand(c, 'metric:paid_revenue')).not.toHaveProperty('knowledge');
    expect(expand(c, 'entity:order')).not.toHaveProperty('knowledge');
    expect(search(c, '包邮补贴')).toEqual([]);
    expect(search(c, '结账')).toEqual([]);
    expect(expand(c, 'tag:spender')).toMatchObject({ knowledge: { note: '高消费人群看实付不看下单' } });
    await saveBusinessNote(author, { targetId: 'tag:spender', note: '' });
    c = await tenantCatalog(acme);
    expect(expand(c, 'tag:spender')).not.toHaveProperty('knowledge');
    expect(search(c, '高消费人群').map(r => r.id)).not.toContain('tag:spender');
  });

  it('映射发布、业务说明、定义发布与确认停用各记一版，原因是审计动作；目录没变、起草与丢弃草稿不记；可取某版以来的差异，总览带版本号', async () => {
    const { acme, author, reviewer, orderMappings } = await publishedIdentitySources({ orders: true });
    await drain();
    const current = async () => (await catalogChangesSince(getDb(), acme, 0)).current!;
    const start = await catalogChangesSince(getDb(), acme, 0);
    expect(start.versions.map(v => v.version)).toEqual(start.versions.map((_, i) => i + 1));
    expect(start.versions[0]).toMatchObject({ version: 1, reason: 'source.registered' });
    expect(start.versions.map(v => v.reason)).toEqual(expect.arrayContaining(['mapping.published', 'template.auto_enabled']));
    expect(start.net.added.map(x => x.id)).toEqual(expect.arrayContaining(['entity:order', 'field:order.status', 'template:rfm']));
    const v0 = start.current!;

    await saveBusinessNote(author, { entity: 'order', field: 'status', note: '退款单也算一笔订单' });
    expect(await current()).toBe(v0 + 1);
    // 同一条说明再存一次：目录没变，不记
    await saveBusinessNote(author, { entity: 'order', field: 'status', note: '退款单也算一笔订单' });
    expect(await current()).toBe(v0 + 1);

    await createDefinition(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n');
    await saveDslDraft(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: count }\n');
    expect(await current()).toBe(v0 + 1);
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    expect(await current()).toBe(v0 + 2);
    await saveDslDraft(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\n');
    await discardDslDraft(author, 'metric', 'paid_revenue');
    expect(await current()).toBe(v0 + 2);

    await drain();
    await requestDisable(author, orderMappings!.loyalty);
    expect(await current()).toBe(v0 + 2);
    await confirmDisable(reviewer, orderMappings!.loyalty);
    expect(await current()).toBe(v0 + 3);

    const since = await catalogChangesSince(getDb(), acme, v0);
    expect(since.current).toBe(v0 + 3);
    expect(since.versions.map(v => [v.version, v.reason])).toEqual([
      [v0 + 1, 'business_note.updated'], [v0 + 2, 'definition.published'], [v0 + 3, 'mapping.disabled'],
    ]);
    expect(since.versions[0].diff.changed).toEqual([expect.objectContaining({ id: 'field:order.status', keys: ['note'] })]);
    expect(since.versions[0].createdAt).toBeInstanceOf(Date);
    expect(since.net.added).toEqual([expect.objectContaining({ id: 'metric:paid_revenue', kind: 'metric' })]);
    expect(since.net.changed.map(x => x.id)).toEqual(expect.arrayContaining(['field:order.status', 'entity:order', 'table:会员/orders']));

    const c = await tenantCatalog(acme);
    expect(c.version).toBe(v0 + 3);
    expect(groupOverview(c).version).toBe(v0 + 3);
    expect(toMarkdown(groupOverview(c))).toContain(`目录版本 ${v0 + 3}`);
  });

  it('自定义实体发布与删除各记一版', async () => {
    const acme = await newTenant('acme');
    const author = await memberOf(acme, 'de@acme.com');
    const reviewer = await memberOf(acme, 'de2@acme.com');
    const id = await createCustomEntity(author, {
      name: 'custom_store', label: '门店', kind: 'dimension',
      fields: [{ name: 'store_id', type: 'string', description: '门店编号', sensitive: false }], primaryKey: ['store_id'],
    });
    expect(await latestVersion(acme)).toBeUndefined();
    const published = await expectBump(acme, 'custom_entity.published', () => publishCustomEntity(reviewer, id, 1));
    expect(published.diff.added.map(x => x.id)).toContain('entity:custom_store');
    const deleted = await expectBump(acme, 'custom_entity.deleted', () => deleteCustomEntity(author, id));
    expect(deleted.diff.removed.map(x => x.id)).toContain('entity:custom_store');
  });

  it('删除数据源记一版，它的数据源、源表与已发布源视图条目都删掉；同名重新登记后又出现', async () => {
    const acme = await newTenant('acme');
    const author = await memberOf(acme, 'de@acme.com');
    const reviewer = await memberOf(acme, 'de2@acme.com');
    const { id } = await registerSource(author, await pgSourceInput(READER));
    await selectAllTables(author, id);
    await drain();
    await confirmWatermark(author, id, 'customers', 'updated_at');
    await confirmWatermark(author, id, 'orders', 'order_id');
    await syncSource(author, id);
    await drain();
    // 已停用的映射保留着，它写过的实体字段血缘不能再指向这个数据源
    const customers = await publish(author, reviewer, id, 'model: 1\nentity: customer\ntable: customers\nfields:\n  customer_id: string(customer_id)\n  updated_at: updated_at\n');
    await requestDisable(author, customers);
    await confirmDisable(reviewer, customers);
    await drain();
    const viewId = await createSourceView(author, id, { name: 'paid_orders', sql: 'SELECT order_id, _op, _batch, _commit_ts FROM orders' });
    await publishSourceView(reviewer, id, viewId, 1);
    const before = await tenantCatalog(acme);
    expect(before.entries.map(e => e.id)).toEqual(expect.arrayContaining(['source:电商库', 'table:电商库/orders', 'table:电商库/paid_orders']));

    const deleted = await expectBump(acme, 'source.deleted', () => deleteSource(author, id));
    const removed = deleted.diff.removed.map(x => x.id);
    expect(removed).toEqual(expect.arrayContaining(['source:电商库', 'table:电商库/orders', 'table:电商库/customers', 'table:电商库/paid_orders']));
    const after = await tenantCatalog(acme);
    expect(after.entries.filter(e => e.kind === 'source' || e.kind === 'table')).toEqual([]);
    expect(JSON.stringify(after.entries)).not.toContain('电商库');

    const again = await expectBump(acme, 'source.registered', async () => registerSource(author, await pgSourceInput(READER)));
    expect([...again.diff.added, ...again.diff.changed].map(x => x.id)).toContain('source:电商库');
  });

  it('合并组发布记一版', async () => {
    const { acme, author, reviewer, orderMappings } = await publishedIdentitySources({ orders: true });
    await saveMergeGroupDraft(author, 'order', { members: [orderMappings!.crm, orderMappings!.loyalty], rule: { kind: 'priority' } });
    const v = await expectBump(acme, 'merge_group.published', () => publishMergeGroup(reviewer, 'order', 1));
    expect(v.diff.changed.map(x => x.id)).toContain('entity:order');
  });

  it('源视图发布记一版', async () => {
    const { acme, author, reviewer, sources } = await publishedIdentitySources({ orders: true });
    const viewId = await createSourceView(author, sources.crm, {
      name: 'paid_orders', sql: "SELECT order_no, amount, _op, _batch, _commit_ts FROM orders WHERE status = 'paid'",
    });
    const v = await expectBump(acme, 'source_view.published', () => publishSourceView(reviewer, sources.crm, viewId, 1));
    expect(v.diff.added.map(x => x.id)).toContain('table:CRM/paid_orders');
  });

  it('同步范围变更记一版', async () => {
    const { acme, author, sources } = await publishedIdentitySources();
    await grantOnSource(`CREATE TABLE crm.stores (store_id text PRIMARY KEY, updated_at timestamp NOT NULL);
      GRANT SELECT ON ALL TABLES IN SCHEMA crm TO ${READER.user};`);
    await relistSource(author, sources.crm);
    await drain();
    const v = await expectBump(acme, 'source.scope_changed', () => setSyncScope(author, sources.crm, { add: ['stores'] }));
    expect(v.diff.added.map(x => x.id)).toContain('table:CRM/stores');
  });

  it('指标、标签与模板定义的发布各记一版，自动启用模板也记一版；之后的快照不记', async () => {
    const { acme, author, reviewer } = await publishedIdentitySources({ orders: true });
    await drain();
    const { versions } = await catalogChangesSince(getDb(), acme, 0);
    expect(versions.find(v => v.reason === 'template.auto_enabled')?.diff.added.map(x => x.id)).toContain('template:rfm');

    await createDefinition(author, 'metric', 'revenue', 'base: order\nmeasure: { agg: sum, field: amount }\n');
    await expectBump(acme, 'definition.published', () => publishDefinition(reviewer, 'metric', 'revenue', 1));
    await createDefinition(author, 'tag', 'value_tier', 'metric: revenue\nrules:\n  - { value: high, when: { gte: 100 } }\ndefault: low\n');
    const tag = await expectBump(acme, 'definition.published', () => publishDefinition(reviewer, 'tag', 'value_tier', 1));
    expect(tag.diff.added.map(x => x.id)).toEqual(['tag:value_tier']);
    await drain();

    await saveDraft(author, 'rfm', {
      lookbackDays: 3650, statuses: ['paid'],
      binning: { method: 'thresholds', recency: [30, 90, 180, 365], frequency: [2, 3, 5, 8], monetary: [100, 500, 1000, 5000] },
      segments: [{ name: '高价值', m: { min: 3 } }, { name: '其他' }],
    });
    const template = await expectBump(acme, 'template.published', () => publishTemplate(reviewer, 'rfm', 2));
    expect(template.diff.changed.map(x => x.id)).toContain('template:rfm');
    await drain();
    expect((await latestVersion(acme))?.version).toBe(template.version);
  });

  it('一次自动启用多个模板只记一版（ADR-0054）：订单映射合并后六个模板同时启用', async () => {
    const acme = await newTenant('acme');
    const author = await memberOf(acme, 'de@acme.com');
    const reviewer = await memberOf(acme, 'de2@acme.com');
    const { crm, loyalty, tracking } = await seedIdentitySources(author, { orders: true });
    await publish(author, reviewer, crm, CRM);
    await publish(author, reviewer, loyalty, LOYALTY);
    await publish(author, reviewer, tracking, TRACKING_USERS);
    // 六个模板都要求 order 与 customer：只有 customer 时一次也启用不了，还没有 template.auto_enabled 的版本
    await publish(author, reviewer, crm, CRM_ORDERS);
    const auto = await getDb().select().from(catalogVersions)
      .where(and(eq(catalogVersions.tenantId, acme), eq(catalogVersions.reason, 'template.auto_enabled')));
    // 一次 enableDefaultTemplates 启用六个模板只记这一版（改之前每个模板各记一版），差异里六个模板一起新增
    expect(auto).toHaveLength(1);
    expect(auto[0]!.diff.added.map(x => x.id).sort()).toEqual(
      ['template:churn', 'template:clv', 'template:cohort', 'template:repurchase', 'template:rfm', 'template:user360']);
  });

  it('源表加列、删列后重新采集各记一版，差异里是该表的列；只改了行数的同步与随后的合并不记', async () => {
    const { acme, author, sources } = await publishedIdentitySources({ orders: true });
    await drain();
    const v0 = (await latestVersion(acme))!.version;

    await grantOnSource('ALTER TABLE crm.orders ADD COLUMN coupon text');
    await relistSource(author, sources.crm);
    await drain();
    const added = await catalogChangesSince(getDb(), acme, v0);
    expect(added.versions.map(v => [v.version, v.reason])).toEqual([[v0 + 1, 'source.profiled']]);
    expect(added.versions[0].diff.changed).toEqual([expect.objectContaining({ id: 'table:CRM/orders', keys: expect.arrayContaining(['columns']) })]);
    expect(expand(await tenantCatalog(acme), 'table:CRM/orders')).toMatchObject({ columns: expect.arrayContaining([expect.objectContaining({ name: 'coupon' })]) });

    await grantOnSource('ALTER TABLE crm.orders DROP COLUMN coupon');
    await relistSource(author, sources.crm);
    await drain();
    expect(await latestVersion(acme)).toMatchObject({ version: v0 + 2, reason: 'source.profiled' });

    await grantOnSource("INSERT INTO crm.orders VALUES ('A9', 1, 'paid', 50, '2024-06-29 10:00', '2024-06-29 10:00', now())");
    await syncSource(author, sources.crm);
    await drain();
    expect((await latestVersion(acme))?.version).toBe(v0 + 2);
    expect(expand(await tenantCatalog(acme), 'entity:order')).toMatchObject({ stats: { rows: 12 } });
    expect((await latestVersion(acme))?.version).toBe(v0 + 2);
  });

  it('同步发现源表加了列时不点重新列出也记一版（source.profiled）：告警钩子给变了结构的表入队采集，差异里带列级明细', async () => {
    const { acme, author, sources } = await publishedIdentitySources({ orders: true });
    await drain();
    const v0 = (await latestVersion(acme))!.version;

    await grantOnSource('ALTER TABLE crm.orders ADD COLUMN coupon text');
    await syncSource(author, sources.crm);
    await drain();
    // 没有映射引用 coupon，不告警；随同步入队的采集把新结构记进目录（版本原因是采集那一钩的 source.profiled）
    const added = await catalogChangesSince(getDb(), acme, v0);
    expect(added.versions.map(v => [v.version, v.reason])).toEqual([[v0 + 1, 'source.profiled']]);
    expect(added.versions[0].diff.changed).toEqual([
      expect.objectContaining({ id: 'table:CRM/orders', keys: ['columns'], columns: { added: ['coupon'], removed: [] } }),
    ]);
  });

  it('目录与最新一版不一致而没有事件记录时，读取时补记一版：只有能力条目变了是 platform.capabilities，否则 catalog.detected；没有版本时记第 1 版', async () => {
    const { acme } = await publishedIdentitySources();
    const tamper = async (drop: string) => {
      const row = (await latestVersion(acme))!;
      expect(row.snapshot.map(e => e.id)).toContain(drop);
      await getDb().update(catalogVersions).set({ snapshot: row.snapshot.filter(e => e.id !== drop) })
        .where(and(eq(catalogVersions.tenantId, acme), eq(catalogVersions.version, row.version)));
      return row.version;
    };

    const v0 = await tamper('capability:metric-dsl');
    expect((await tenantCatalog(acme)).version).toBe(v0 + 1);
    expect(await latestVersion(acme)).toMatchObject({
      version: v0 + 1, reason: 'platform.capabilities', diff: { added: [expect.objectContaining({ id: 'capability:metric-dsl' })], removed: [], changed: [] },
    });
    // 一致之后再读不记
    expect((await tenantCatalog(acme)).version).toBe(v0 + 1);

    await tamper('entity:customer');
    expect((await tenantCatalog(acme)).version).toBe(v0 + 2);
    expect(await latestVersion(acme)).toMatchObject({ reason: 'catalog.detected' });

    await getDb().delete(catalogVersions).where(eq(catalogVersions.tenantId, acme));
    expect((await tenantCatalog(acme)).version).toBe(1);
    expect(await latestVersion(acme)).toMatchObject({ version: 1, reason: 'catalog.initial' });
  });

  it('读取时补记不与先锁住租户行再记版本的事务互相等待', async () => {
    const { acme } = await publishedIdentitySources();
    const row = (await latestVersion(acme))!;
    await getDb().update(catalogVersions).set({ snapshot: row.snapshot.filter(e => e.id !== 'capability:metric-dsl') })
      .where(and(eq(catalogVersions.tenantId, acme), eq(catalogVersions.version, row.version)));

    let reading: Promise<unknown> | undefined;
    await getDb().transaction(async tx => {
      await lockTenant(tx, acme);
      reading = tenantCatalog(acme);
      // 等读取进到补记里，再像 lockTenant 之后记审计那样记版本
      await new Promise(r => setTimeout(r, 300));
      await recordCatalogVersion(tx, acme, 'business_note.updated');
    });
    // 读取等锁住租户行的事务记完才补记，这时目录已一致，不再多记
    expect(await reading).toMatchObject({ version: row.version + 1 });
    expect(await latestVersion(acme)).toMatchObject({ version: row.version + 1, reason: 'business_note.updated' });
  });
});
