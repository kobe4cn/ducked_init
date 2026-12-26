// test/pipeline/eval-concepts.test.ts —— 概念题评测的存撤（#1683，AC2）：withEvalConcepts 先存概念再跑回调，回调正常
// 返回、抛错、存到一半失败时都把已存的撤掉，生效列表与跑之前一致（验收只看生效列表：撤是停用，行、审计与目录版本留着）；
// 已有同名生效概念（不分大小写）时先报错、一条不存。不调模型；条目用测试租户里已有的 entity:order 与 metric:revenue_365d
// （照 test/pipeline/knowledge-concepts.test.ts 搭），不用 fmcglab 的 field:order.amount
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { knowledgeConcepts } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { listConcepts, saveConcept } from '../../app/.server/knowledge/concepts';
import { withEvalConcepts } from '../../scripts/eval-answers/concepts';
import { resetDb } from '../http/harness';
import { memberOf } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\n';

/** 两条互不同名（也不与重名报错用例的 demo 撞）的概念定义，relatedIds 都用测试租户里存在的条目 */
const SPECS = [
  { name: '大单', definition: '单笔订单金额满 300 元的订单', relatedIds: ['entity:order', 'metric:revenue_365d'] },
  { name: '小额单', definition: '单笔订单金额不满 50 元的订单', relatedIds: ['entity:order', 'metric:revenue_365d'] },
];

/** 身份打通数据源、一位已发布的营收指标，加分析师（analyst 有 definitions:draft，存了立即生效） */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  await createDefinition(analyst, 'metric', 'revenue_365d', REVENUE);
  await publishDefinition(s.reviewer, 'metric', 'revenue_365d', 1);
  return { tenantId: s.acme, analyst };
}

/** 生效概念的名称列表（验收口径：评测前后一致） */
const activeNames = async (tenantId: string) => (await listConcepts(getDb(), tenantId)).map(c => c.name);

/** 全部概念行（含已停用的）：报错路径连停用行都不该多出来 */
const allRows = async (tenantId: string) => getDb().select().from(knowledgeConcepts).where(eq(knowledgeConcepts.tenantId, tenantId));

describe('评测概念的存撤 withEvalConcepts（#1683 验收标准 2）', () => {
  it('回调里能看到这些概念，回调的返回值原样透传；结束后生效列表与存之前一致', async () => {
    const { tenantId, analyst } = await setup();
    const before = await activeNames(tenantId);
    const seen = await withEvalConcepts(analyst, SPECS, async () => ({ names: await activeNames(tenantId), marker: 42 }));
    expect(seen.marker).toBe(42);
    expect(seen.names).toEqual(['大单', '小额单']);
    expect(await activeNames(tenantId)).toEqual(before);
  });

  it('回调抛错时错误原样抛出，已存的也撤掉，生效列表与存之前一致', async () => {
    const { tenantId, analyst } = await setup();
    const before = await activeNames(tenantId);
    await expect(withEvalConcepts(analyst, SPECS, async () => {
      throw new Error('评测炸了');
    })).rejects.toThrow('评测炸了');
    expect(await activeNames(tenantId)).toEqual(before);
  });

  it('存到一半失败时也撤已存的那几条：第三条存不进（关联条目不存在），前两条不留生效行', async () => {
    const { tenantId, analyst } = await setup();
    const before = await activeNames(tenantId);
    const broken = [...SPECS, { name: '幽灵单', definition: '单笔订单金额为负的订单', relatedIds: ['metric:no_such_metric'] }];
    await expect(withEvalConcepts(analyst, broken, async () => 'never')).rejects.toThrow();
    expect(await activeNames(tenantId)).toEqual(before);
  });

  it('已有同名生效概念时报错、一条不存，报错指名撞的概念并提示到 /knowledge/concepts 手动停用；不分大小写', async () => {
    const { tenantId, analyst } = await setup();
    await saveConcept(analyst, { name: 'demo', definition: '演示用的概念', relatedIds: ['entity:order'] });
    await saveConcept(analyst, SPECS[0]!);
    const before = await activeNames(tenantId);
    const rowsBefore = await allRows(tenantId);
    // 第一条就撞已存的大单；改成 DEMO 撞已存的小写 demo（重名不分大小写）
    await expect(withEvalConcepts(analyst, SPECS, async () => 'never')).rejects.toThrow(/大单[\s\S]*\/knowledge\/concepts/);
    await expect(withEvalConcepts(analyst, [{ ...SPECS[1]!, name: 'DEMO' }], async () => 'never')).rejects.toThrow(/DEMO[\s\S]*\/knowledge\/concepts/);
    expect(await activeNames(tenantId)).toEqual(before);
    expect(await allRows(tenantId)).toEqual(rowsBefore);
    expect(rowsBefore.length).toBe(2);
  });
});
