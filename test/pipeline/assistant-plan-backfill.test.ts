// test/pipeline/assistant-plan-backfill.test.ts —— 展开实体的字段条目与计划的平台补齐（#1510）：catalog_expand 展开实体时在字段表后
// 补一节字段条目（每个可见字段带 field:<实体>.<名> 标识与按角色裁剪的语义哈希），连展示时的哈希一起记进 ToolCtx（retrieved 与 shown）；
// validate_plan 对本轮展示过的条目（shown）把计划里写错 / 漏写的 semanticHash、漏写的 version 用展示的值补齐后再校验
// （version 写错不覆盖，照旧报版本不一致），预载自上一份计划的条目（只进 retrieved）仍严格比对，「依赖变了」提示照旧
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb } from '../../app/.server/db/client';
import { catalogFor, invokeTool, type ToolCtx } from '../../app/.server/assistant/tools';
import { semanticHash } from '../../app/.server/catalog/plan';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { resetDb } from '../http/harness';
import { memberOf } from './fixtures';
import { publishedIdentitySources } from './identity-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

/** 一份选了给定的 selected 的合法 reuse_result 计划：answer 步骤原样引用每个选中条目 */
const plan = (selected: Record<string, unknown>[]) => ({
  schemaVersion: 1,
  mode: 'reuse_result',
  selected,
  request: { dimensions: [] },
  steps: [{ id: 's1', action: 'answer', inputs: selected.map(s => s.id) }],
  assumptions: [],
  questions: [],
});

describe('展开实体的字段条目与计划的平台补齐（#1510）', () => {
  it('catalog_expand 展开实体：字段表后补一节字段条目，每个可见字段带 field:<实体>.<名> 与按角色裁剪的语义哈希，记进本轮 retrieved 与 shown', async () => {
    const { acme, author } = await publishedIdentitySources({ orders: true });
    const viewer = await memberOf(acme, 'viewer@acme.com', 'viewer');
    const hashOf = async (member: typeof author, id: string) =>
      semanticHash((await catalogFor(member)).entries.find(e => e.id === id)!);

    const ctx: ToolCtx = { retrieved: new Set() };
    const expanded = await invokeTool(author, 'catalog_expand', { id: 'entity:order' }, {}, ctx);
    const amountHash = await hashOf(author, 'field:order.amount');
    expect(expanded.text).toContain('字段条目（计划里引用字段用这些标识与哈希）：');
    expect(expanded.text).toContain(`- field:order.amount · semanticHash: ${amountHash}`);
    expect(ctx.retrieved.has('field:order.amount')).toBe(true);
    expect(ctx.shown!.get('field:order.amount')).toBe(amountHash);
    // 实体自己同样记展示时的哈希（只写 retrieved 的老行为不变）
    expect(ctx.shown!.get('entity:order')).toBe(await hashOf(author, 'entity:order'));

    // 哈希在成员自己那份按角色裁剪的目录上算：查看者的目录清了字段来源，同一字段条目的哈希与作者的不同
    const viewerCtx: ToolCtx = { retrieved: new Set() };
    const asViewer = await invokeTool(viewer, 'catalog_expand', { id: 'entity:order' }, {}, viewerCtx);
    const viewerHash = await hashOf(viewer, 'field:order.amount');
    expect(asViewer.text).toContain(`- field:order.amount · semanticHash: ${viewerHash}`);
    expect(viewerHash).not.toBe(amountHash);
    expect(viewerCtx.shown!.get('field:order.amount')).toBe(viewerHash);
  });

  it('本轮展开过的字段：计划里 semanticHash 写错 / 漏写时 validate_plan 用展示的值补齐后 valid，ctx.plan 存补齐后的值', async () => {
    const { author } = await publishedIdentitySources({ orders: true });
    const ctx: ToolCtx = { retrieved: new Set() };
    await invokeTool(author, 'catalog_expand', { id: 'entity:order' }, {}, ctx);
    const shown = () => ctx.shown!.get('field:order.amount')!;

    const wrong = await invokeTool(author, 'validate_plan', { plan: plan([{ id: 'field:order.amount', semanticHash: 'x' }]) }, {}, ctx);
    expect(wrong.text).toBe('status: valid');
    expect(ctx.plan!.selected[0].semanticHash).toBe(shown());

    // 不带 semanticHash 键（漏写）同样补上：补齐在结构校验之前，缺键不会被先拦下
    const missing = await invokeTool(author, 'validate_plan', { plan: plan([{ id: 'field:order.amount' }]) }, {}, ctx);
    expect(missing.text).toBe('status: valid');
    expect(ctx.plan!.selected[0].semanticHash).toBe(shown());
  });

  it('本轮检索 / 展开过的指标漏写 version 时由平台补成目录当前版本；version 写错仍 invalid（不覆盖）', async () => {
    const { author, reviewer } = await publishedIdentitySources({ orders: true });
    await createDefinition(author, 'metric', 'paid_revenue', 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n');
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 1);
    const entry = (await catalogFor(author)).entries.find(e => e.id === 'metric:paid_revenue')!;
    if (entry.kind !== 'metric') throw new Error('paid_revenue 发布后不在目录里');

    // 展开过的条目：version 漏写补成目录当前版本
    const expandCtx: ToolCtx = { retrieved: new Set() };
    await invokeTool(author, 'catalog_expand', { id: 'metric:paid_revenue' }, {}, expandCtx);
    const missing = await invokeTool(author, 'validate_plan', { plan: plan([{ id: 'metric:paid_revenue', semanticHash: semanticHash(entry) }]) }, {}, expandCtx);
    expect(missing.text).toBe('status: valid');
    expect(expandCtx.plan!.selected[0].version).toBe(entry.version);

    // version 写错不覆盖：照旧报版本不一致
    const wrong = await invokeTool(author, 'validate_plan', { plan: plan([{ id: 'metric:paid_revenue', version: 999, semanticHash: semanticHash(entry) }]) }, {}, expandCtx);
    expect(wrong.text).toContain('status: invalid');
    expect(wrong.text).toContain('selected.0.version');

    // catalog_search 展示过的同样补齐：哈希与 version 都由平台按展示的值补上
    const searchCtx: ToolCtx = { retrieved: new Set() };
    await invokeTool(author, 'catalog_search', { query: '实付金额' }, {}, searchCtx);
    expect(searchCtx.shown!.has('metric:paid_revenue')).toBe(true);
    const viaSearch = await invokeTool(author, 'validate_plan', { plan: plan([{ id: 'metric:paid_revenue', semanticHash: 'x' }]) }, {}, searchCtx);
    expect(viaSearch.text).toBe('status: valid');
    expect(searchCtx.plan!.selected[0].version).toBe(entry.version);
    expect(searchCtx.plan!.selected[0].semanticHash).toBe(semanticHash(entry));
  });

  it('反例：只预载（上一份计划带进 retrieved、本轮没展示过）的条目哈希写错仍 invalid，带「依赖变了」提示，计划原样保留', async () => {
    const { author } = await publishedIdentitySources({ orders: true });
    const ctx: ToolCtx = { retrieved: new Set(['entity:order']) };
    const r = await invokeTool(author, 'validate_plan', { plan: plan([{ id: 'entity:order', semanticHash: 'x' }]) }, {}, ctx);
    expect(r.text).toContain('status: invalid');
    expect(r.text).toContain('selected.0.semanticHash');
    expect(r.text).toContain('依赖变了（版本或语义哈希与当前目录不一致');
    // 不在 shown 里的一律不动：计划里模型写的哈希原样保留
    expect(ctx.plan!.selected[0].semanticHash).toBe('x');
  });
});
