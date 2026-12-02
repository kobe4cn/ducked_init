// test/pipeline/knowledge-term-defaults.test.ts —— 停用词的默认指向（ADR-0056 修订，#1514）的接缝：retireTermDefault 写 retired_at 与
// retired_by_email、审计 term_default.retired（detail 只有词与目标）、记目录版本 +1；停用后 judgeAmbiguity 读的目录条目不再带这个词，
// 同一个查询重新判歧义（再设默认又不追问：部分唯一索引只约束未停用的行）；已停用、不存在、别的租户、不是 UUID 的 400，查看者 403
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { draftSearch } from '../../app/.server/catalog/draft-search';
import { tenantCatalog } from '../../app/.server/catalog/load';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, catalogVersions, knowledgeTermDefaults } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { acceptProposal, proposeKnowledge } from '../../app/.server/knowledge/proposals';
import { listTermDefaults, retireTermDefault } from '../../app/.server/knowledge/term-defaults';
import { SEARCH_LIMIT } from '../../app/.server/pipeline/dsl/model-draft';
import { resetDb } from '../http/harness';
import { memberOf, newTenant } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

// 两个时间字段不同的营收指标（窗口不同才有口径差异可追问），挂同一个别名「营收」
const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';
const GMV = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';
const GEN = 'test-gen-1';

const latestVersion = async (tenantId: string) => (await getDb().select().from(catalogVersions)
  .where(eq(catalogVersions.tenantId, tenantId)).orderBy(desc(catalogVersions.version)).limit(1))[0];

/** 做一件事，断言目录版本 +1、原因是 reason */
async function expectBump<T>(tenantId: string, reason: string, act: () => Promise<T>): Promise<T> {
  const before = (await latestVersion(tenantId))?.version ?? 0;
  const out = await act();
  expect(await latestVersion(tenantId), reason).toMatchObject({ version: before + 1, reason });
  return out;
}

/** 提出并接受一条 term_default 提案，返回写进 knowledge_term_defaults 的行 */
const acceptDefault = async (tenantId: string, actor: Parameters<typeof acceptProposal>[0], targetId: string, term: string, yaml: string) => {
  const proposal = (await getDb().transaction(tx => proposeKnowledge(tx, tenantId, {
    targetId, kind: 'term_default', content: { term },
    evidence: [{ ref: targetId, version: 1 }], generatorVersion: GEN,
  })))!;
  await acceptProposal(actor, proposal.id);
  const [row] = await getDb().select().from(knowledgeTermDefaults)
    .where(and(eq(knowledgeTermDefaults.tenantId, tenantId), eq(knowledgeTermDefaults.targetId, targetId)));
  expect(row).toBeTruthy();
  return row!;
};

/** 身份打通数据源，两位指标发布并都挂别名「营收」，加分析师与查看者，接受「营收 → revenue_365d」的默认指向 */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  const viewer = await memberOf(s.acme, 'view@acme.com', 'viewer');
  await createDefinition(analyst, 'metric', 'revenue_365d', REVENUE);
  await publishDefinition(s.reviewer, 'metric', 'revenue_365d', 1);
  await createDefinition(analyst, 'metric', 'gmv_365d', GMV);
  await publishDefinition(s.reviewer, 'metric', 'gmv_365d', 1);
  await addAlias(analyst, { targetId: 'metric:revenue_365d', alias: '营收' });
  await addAlias(analyst, { targetId: 'metric:gmv_365d', alias: '营收' });
  await tenantCatalog(s.acme); // 先把读取时的补记做掉
  const row = await acceptDefault(s.acme, analyst, 'metric:revenue_365d', '营收', REVENUE);
  return { ...s, analyst, viewer, row };
}

describe('停用词的默认指向', () => {
  it('停用后行带 retired_at 与 retired_by_email、不再生效；审计 term_default.retired 的 detail 只有词与目标；目录版本 +1；查看者 403', async () => {
    const { acme, analyst, viewer, row } = await setup();
    expect(await listTermDefaults(getDb(), acme)).toHaveLength(1);

    // 查看者两种权限都没有：先 403，读不到行
    await expect(retireTermDefault(viewer, row.id)).rejects.toMatchObject({ init: { status: 403 } });
    expect((await listTermDefaults(getDb(), acme))).toHaveLength(1);

    await expectBump(acme, 'term_default.retired', () => retireTermDefault(analyst, row.id));
    const [after] = await getDb().select().from(knowledgeTermDefaults).where(eq(knowledgeTermDefaults.id, row.id));
    expect(after).toMatchObject({ retiredAt: expect.any(Date), retiredByEmail: 'an@acme.com' });
    expect(await listTermDefaults(getDb(), acme)).toEqual([]);

    const [audit] = await getDb().select().from(auditLogs)
      .where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'term_default.retired')));
    expect(audit).toMatchObject({ targetType: 'knowledge', targetId: row.id, detail: { term: '营收', targetId: 'metric:revenue_365d' } });
    expect(Object.keys(audit!.detail as object).sort()).toEqual(['targetId', 'term']);
  });

  it('已停用的、不存在的、别的租户的、不是 UUID 的都 400', async () => {
    const { acme, analyst, row } = await setup();
    await retireTermDefault(analyst, row.id);
    await expect(retireTermDefault(analyst, row.id)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('已停用') });
    await expect(retireTermDefault(analyst, '00000000-0000-0000-0000-000000000000')).rejects.toMatchObject({ status: 400 });
    await expect(retireTermDefault(analyst, '不是 UUID')).rejects.toMatchObject({ status: 400 });
    const stranger = await memberOf(await newTenant('other'), 'an@other.com', 'analyst');
    await expect(retireTermDefault(stranger, row.id)).rejects.toMatchObject({ status: 400 });
    expect(await listTermDefaults(getDb(), acme)).toEqual([]);
  });

  it('停用后同一个词的查询重新判歧义；再设同一个词的默认又不追问', async () => {
    const { acme, analyst, row } = await setup();

    const settled = await draftSearch(analyst, '营收', SEARCH_LIMIT);
    expect(settled.ambiguity).toBe(null);
    expect(settled.entries[0]!.id).toBe('metric:revenue_365d');

    await retireTermDefault(analyst, row.id);
    const ambiguous = await draftSearch(analyst, '营收', SEARCH_LIMIT);
    const group = ambiguous.ambiguity?.groups[0]!;
    expect(group?.term).toBe('营收');
    expect(group.candidates.map(c => c.id).sort()).toEqual(['metric:gmv_365d', 'metric:revenue_365d']);

    // 停用后可以再设同一个词（部分唯一索引只约束未停用的行），这次指向另一个条目
    await acceptDefault(acme, analyst, 'metric:gmv_365d', '营收', GMV);
    const again = await draftSearch(analyst, '营收', SEARCH_LIMIT);
    expect(again.ambiguity).toBe(null);
    expect(again.entries[0]!.id).toBe('metric:gmv_365d');
  });
});
