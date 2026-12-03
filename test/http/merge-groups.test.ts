// test/http/merge-groups.test.ts —— 合并组的 HTTP 接缝（ADR-0032）：数据工程师从映射页进合并组页，给 order 的两个已发布映射排优先级、选存活规则保存草稿（不合格时页面给出原因，什么也不存），
// 最后保存的人发布不了，另一位成员发布；再改是新的一版草稿，可丢弃回到已发布版本。分析师只读，查看者 403。
// 组员映射的合并记录显示组内重叠的行数与各字段不一致的行数；版本列表列出每一版（当前生效有标记），查看旧版只读显示那一版的组员与规则；
// 与当前生效已发布版相同的草稿在草稿行标「与 vN 相同」，发布被拒并提示丢弃
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { mergeGroups } from '../../app/.server/db/schema';
import { publishMapping, saveDraft } from '../../app/.server/mappings';
import { publishMergeGroup, saveMergeGroupDraft } from '../../app/.server/merge-groups';
import { createDispatcher } from '../../app/.server/pipeline/dispatcher';
import { memberOf } from '../pipeline/fixtures';
import { LOYALTY_ORDERS, publishedIdentitySources } from '../pipeline/identity-fixtures';
import { loginAs, resetDb, startApp, type TestApp } from './harness';

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { await app?.close(); await closeDb(); });
beforeEach(async () => { await resetDb(); app.outbox.length = 0; });

/** 页面上提交某个 intent 的表单：hidden input 的键值对（页面地址不带 ?entity= 时表单里要自带 entity，#1584） */
const hiddenOf = (html: string, intent: string) => {
  const form = [...html.matchAll(/<form[^>]*>[\s\S]*?<\/form>/g)].map(f => f[0]).find(f => f.includes(`name="intent" value="${intent}"`));
  if (!form) throw new Error(`页面上没有 intent=${intent} 的表单`);
  return Object.fromEntries([...form.matchAll(/<input[^>]*type="hidden"[^>]*>/g)].map(i => [
    i[0].match(/ name="([^"]*)"/)![1], i[0].match(/ value="([^"]*)"/)?.[1] ?? '',
  ]));
};

describe('合并组页', () => {
  it('数据工程师给 order 建合并组，不合格时页面给出原因；最后保存的人发布不了，另一位成员发布后再改是新的一版草稿，可以丢弃', async () => {
    const { acme, mappings, orderMappings } = await publishedIdentitySources({ orders: true });
    const { crm, loyalty } = orderMappings!;
    const author = await loginAs(app, 'de@acme.com');
    expect(await (await author.get('/mappings')).text()).toContain('href="/merge-groups"');
    const page = await (await author.get('/merge-groups')).text();
    expect(page).toContain('data-entity="order"');
    expect(page).toContain('「CRM」orders → order');
    expect(page).toContain('「会员」orders → order');
    expect(page).not.toContain('data-entity="customer"');

    const form = { intent: 'save', entity: 'order', candidate: [crm, loyalty], rank: ['2', '1'], rule: 'latest', latestField: 'updated_at' };
    const rejected = await author.post('/merge-groups', { ...form, latestField: 'nope' });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('order 没有字段 nope');
    expect(await (await author.post('/merge-groups', { ...form, rank: ['1', ''] })).text()).toContain('合并组至少要有 2 个映射');
    expect(await (await author.post('/merge-groups', { ...form, rank: ['1', '1'] })).text()).toContain('每个映射的优先级要各不相同');
    expect(await (await author.post('/merge-groups', { ...form, rank: ['0', '1.5'] })).text()).toContain('优先级要填正整数');
    const customer = await author.post('/merge-groups', { ...form, entity: 'customer', candidate: [mappings.crm, mappings.loyalty], rule: 'priority' });
    expect(await customer.text()).toContain('不能建合并组');
    expect(await getDb().select().from(mergeGroups)).toEqual([]);

    const saved = await author.post('/merge-groups', form);
    expect(saved.status).toBe(302);
    expect(saved.headers.get('location')).toBe('/merge-groups?entity=order');
    const draft = await (await author.get('/merge-groups?entity=order')).text();
    expect(draft).toContain('「会员」orders → order &gt; 「CRM」orders → order，取最新（updated_at）');
    expect(draft).toContain('你最后改了这一版草稿');
    expect((await author.post('/merge-groups?entity=order', { intent: 'publish', version: '1' })).status).toBe(403);

    const reviewer = await loginAs(app, 'de2@acme.com');
    expect(await (await reviewer.get('/merge-groups')).text()).toContain('发布 v1');
    expect((await reviewer.post('/merge-groups?entity=order', { intent: 'publish', version: '1' })).status).toBe(302);
    expect(await (await author.get('/merge-groups')).text()).toContain('已发布 v1（de2@acme.com，');

    expect((await author.post('/merge-groups', { ...form, rule: 'coalesce' })).status).toBe(302);
    expect(await (await author.get('/merge-groups')).text()).toContain('逐字段补齐（最后保存 de@acme.com）');
    expect((await author.post('/merge-groups?entity=order', { intent: 'discard' })).status).toBe(302);
    const back = await (await author.get('/merge-groups')).text();
    expect(back).not.toContain('data-draft');
    expect(back).toContain('已发布 v1');

    const analyst = await memberOf(acme, 'an@acme.com', 'analyst');
    const analystBrowser = await loginAs(app, analyst.email);
    expect(await (await analystBrowser.get('/merge-groups')).text()).toContain('只读。');
    expect((await analystBrowser.post('/merge-groups', form)).status).toBe(403);
    await memberOf(acme, 'viewer@acme.com', 'viewer');
    expect((await (await loginAs(app, 'viewer@acme.com')).get('/merge-groups')).status).toBe(403);
  });

  it('页面地址不带 ?entity= 时，从页面上原样提交发布与丢弃表单也能成功（表单里带 entity）', async () => {
    const { orderMappings } = await publishedIdentitySources({ orders: true });
    const { crm, loyalty } = orderMappings!;
    const author = await loginAs(app, 'de@acme.com');
    const form = { intent: 'save', entity: 'order', candidate: [crm, loyalty], rank: ['2', '1'], rule: 'priority' };
    expect((await author.post('/merge-groups', form)).status).toBe(302);

    // 审核人打开不带 ?entity= 的页面（默认显示第一个实体），取页面上的发布表单原样提交
    const reviewer = await loginAs(app, 'de2@acme.com');
    const page = await (await reviewer.get('/merge-groups')).text();
    const publish = hiddenOf(page, 'publish');
    expect(publish.entity).toBe('order');
    expect(publish.version).toBe('1');
    const published = await reviewer.post('/merge-groups', publish);
    expect(published.status).toBe(302);
    expect(published.headers.get('location')).toBe('/merge-groups?entity=order');
    expect(await (await reviewer.get('/merge-groups')).text()).toContain('已发布 v1（de2@acme.com，');

    // 再造一版草稿，丢弃表单同样从页面上原样提交
    expect((await author.post('/merge-groups', form)).status).toBe(302);
    const draftPage = await (await reviewer.get('/merge-groups')).text();
    const discard = hiddenOf(draftPage, 'discard');
    expect(discard.entity).toBe('order');
    expect((await reviewer.post('/merge-groups', discard)).status).toBe(302);
    const back = await (await reviewer.get('/merge-groups')).text();
    expect(back).not.toContain('data-draft');
    expect(back).toContain('已发布 v1');
  });

  it('组员映射的合并记录行显示组内重叠的行数与各字段不一致的行数（带样本主键）', async () => {
    const { author, reviewer, orderMappings } = await publishedIdentitySources({ orders: true });
    const { crm, loyalty } = orderMappings!;
    await publishMergeGroup(reviewer, 'order', await saveMergeGroupDraft(author, 'order', { members: [loyalty, crm], rule: { kind: 'priority' } }));
    // 会员订单号写成 A<id>，与 CRM 的 A1..A5 重叠
    await publishMapping(reviewer, loyalty, await saveDraft(author, loyalty, LOYALTY_ORDERS.replace('order_id: string(id)', "order_id: concat('A', string(id))")));
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();

    const page = await (await (await loginAs(app, 'de@acme.com')).get(`/mappings/${loyalty}?tab=merges`)).text();
    expect(page).toContain('data-merge-overlap="5"');
    expect(page).toContain('合并组：重叠 5 行，不一致');
    expect(page).toContain('订单状态 1 行（如 A4）');
  });

  it('与当前生效已发布版相同的草稿：页面显示「与 v1 相同」，发布被拒并提示丢弃，丢弃后回到 v1', async () => {
    const { orderMappings } = await publishedIdentitySources({ orders: true });
    const { crm, loyalty } = orderMappings!;
    const author = await loginAs(app, 'de@acme.com');
    const reviewer = await loginAs(app, 'de2@acme.com');
    const form = { intent: 'save', entity: 'order', candidate: [crm, loyalty], rank: ['2', '1'], rule: 'priority' };
    expect((await author.post('/merge-groups', form)).status).toBe(302);
    expect((await reviewer.post('/merge-groups?entity=order', { intent: 'publish', version: '1' })).status).toBe(302);
    // 组员与规则完全相同的草稿（另一位成员保存），页面在草稿行标出与 v1 相同
    expect((await reviewer.post('/merge-groups', form)).status).toBe(302);
    const page = await (await author.get('/merge-groups?entity=order')).text();
    expect(page).toContain('data-draft');
    expect(page).toContain('data-same-as');
    expect(page).toContain('与 v1 相同');
    const rejected = await author.post('/merge-groups?entity=order', { intent: 'publish', version: '2' });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('与 v1 相同，没有改动，请丢弃草稿');
    // 拒绝后草稿还在，丢弃回到 v1
    expect((await author.post('/merge-groups?entity=order', { intent: 'discard' })).status).toBe(302);
    const back = await (await author.get('/merge-groups?entity=order')).text();
    expect(back).not.toContain('data-draft');
    expect(back).toContain('已发布 v1');
  });

  it('版本列表列出每一版（新的在前、当前生效有标记），查看 v1 只读显示那一版的组员与规则，编辑表单仍是当前版', async () => {
    const { author, reviewer, orderMappings } = await publishedIdentitySources({ orders: true });
    const { crm, loyalty } = orderMappings!;
    await publishMergeGroup(reviewer, 'order', await saveMergeGroupDraft(author, 'order', { members: [loyalty, crm], rule: { kind: 'priority' } }));
    await publishMergeGroup(reviewer, 'order', await saveMergeGroupDraft(author, 'order', { members: [crm, loyalty], rule: { kind: 'coalesce' } }));
    const de = await loginAs(app, 'de@acme.com');

    const page = await (await de.get('/merge-groups?entity=order')).text();
    expect(page).toMatch(/data-version="2"[^>]*data-version-status="published"/);
    expect(page).toMatch(/data-version="1"[^>]*data-version-status="published"/);
    expect(page.indexOf('data-version="2"')).toBeLessThan(page.indexOf('data-version="1"'));
    expect(page).toMatch(/data-version="2"[^>]*data-live/);
    expect(page).not.toMatch(/data-version="1"[^>]*data-live/);
    expect(page).toContain('当前生效');

    const viewing = await (await de.get('/merge-groups?entity=order&version=1')).text();
    expect(viewing).toContain('data-version-view="1"');
    const block = viewing.slice(viewing.indexOf('data-version-view="1"'));
    expect(block.indexOf('1. 「会员」orders → order')).toBeGreaterThan(-1);
    expect(block.indexOf('「会员」orders → order')).toBeLessThan(block.indexOf('「CRM」orders → order'));
    expect(block).toContain('存活规则：按优先级');
    expect(block).toContain('href="/merge-groups?entity=order"');
    // 查看旧版不影响编辑表单：默认值仍是当前生效的 v2
    expect(viewing).toMatch(/<option[^>]*value="coalesce"[^>]*selected/);
  });
});
