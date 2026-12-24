// test/http/knowledge-concepts.test.ts —— 业务概念页 /knowledge/concepts（ADR-0063，#1608）的 HTTP 接缝：
// 列表卡片带名称、定义、关联条目名称与「需复核」徽章，分析师能新建、修改、停用、确认仍然有效，查看者只读、提交 403；
// 关联指标被删后「确认仍然有效」400、错误与提示在该卡片；?edit= 在卡片位置展开预填表单，编辑表单校验失败也保留已填内容；
// 校验失败 400 保留已填内容、错误在对应字段下方；搜索资源路由只回 entity/field/metric/tag；
// /knowledge 页头的「业务概念」入口对能看的成员都在，中英文界面都有文案
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { knowledgeConcepts } from '../../app/.server/db/schema';
import { createDefinition, deleteDefinition, publishDefinition, saveDslDraft } from '../../app/.server/dsl-definitions';
import { saveConcept } from '../../app/.server/knowledge/concepts';
import { memberOf } from '../pipeline/fixtures';
import { publishedIdentitySources } from '../pipeline/identity-fixtures';
import { loginAs, resetDb, startApp, type TestApp } from './harness';

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { await app?.close(); await closeDb(); });
beforeEach(async () => { await resetDb(); });
afterEach(() => { vi.unstubAllEnvs(); });

const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n';
const GMV = 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: paid_at, days: 30 }\n';
const TARGET = 'metric:paid_revenue';
const PAGE = '/knowledge/concepts';

const decode = (html: string) => html.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
const pageOf = async (browser: Awaited<ReturnType<typeof loginAs>>, path = PAGE) => decode(await (await browser.get(path)).text());
/** 列表里的一张概念卡（data-concept 的 li） */
const cardOf = (html: string, conceptId: string) => html.match(new RegExp(`<li[^>]*data-concept="${conceptId}"[\\s\\S]*?</li>`))?.[0] ?? '';
/** 一段 HTML 里的错误（role="alert"） */
const alertOf = (html: string) => html.match(/role="alert"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';

/** 身份打通数据源与订单映射，加一位分析师、一位查看者，发布指标 paid_revenue（sum(amount)） */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  await memberOf(s.acme, 'view@acme.com', 'viewer');
  await createDefinition(analyst, 'metric', 'paid_revenue', REVENUE);
  await publishDefinition(s.reviewer, 'metric', 'paid_revenue', 1);
  return { ...s, analyst };
}

describe('业务概念页', () => {
  it('分析师新建、修改、停用概念；关联指标改版后「需复核」，确认仍然有效后恢复；查看者能看列表、没有表单按钮、提交 403', async () => {
    const { reviewer, analyst } = await setup();
    const an = await loginAs(app, 'an@acme.com');

    const saved = await an.post(PAGE, { intent: 'concept.save', name: '高价值客户', definition: '实付金额高的客户', relatedIds: TARGET });
    expect(saved.status).toBe(302);
    expect(saved.headers.get('location')).toBe(PAGE);
    const conceptId = await getDb().select().from(knowledgeConcepts).then(rows => rows[0]!.conceptId);

    let card = cardOf(await pageOf(an), conceptId);
    expect(card).toContain('高价值客户');
    expect(card).toContain('实付金额高的客户');
    expect(card).toContain('paid_revenue');
    expect(card).not.toContain('data-needs-review');
    expect(card).toContain('name="intent" value="concept.retire"');
    expect(card).toContain(`href="${PAGE}?edit=${conceptId}"`);

    // 修改：302 后内容变了
    let res = await an.post(PAGE, { intent: 'concept.save', conceptId, name: '高净值客户', definition: '实付金额很高的客户', relatedIds: TARGET });
    expect(res.status).toBe(302);
    card = cardOf(await pageOf(an), conceptId);
    expect(card).toContain('高净值客户');
    expect(card).not.toContain('高价值客户');

    // 关联的指标发布 v2：依据摘要变了 → 需复核，卡片带徽章与「确认仍然有效」
    await saveDslDraft(analyst, 'metric', 'paid_revenue', GMV);
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 2);
    card = cardOf(await pageOf(an), conceptId);
    expect(card).toContain('data-needs-review');
    expect(card).toContain('name="intent" value="concept.confirm"');

    // 确认仍然有效：按原内容再保存一版 → 不再需复核
    res = await an.post(PAGE, { intent: 'concept.confirm', conceptId });
    expect(res.status).toBe(302);
    card = cardOf(await pageOf(an), conceptId);
    expect(card).not.toContain('data-needs-review');

    // 停用：302 后卡片消失
    res = await an.post(PAGE, { intent: 'concept.retire', conceptId });
    expect(res.status).toBe(302);
    expect(cardOf(await pageOf(an), conceptId)).toBe('');

    // 查看者：能看列表（先放一个概念回去），没有表单和按钮，三个 intent 都 403
    await saveConcept(analyst, { name: '回头客', definition: '下过两次单的客户', relatedIds: ['entity:order'] });
    const viewer = await loginAs(app, 'view@acme.com');
    const vhtml = await pageOf(viewer);
    expect(cardOf(vhtml, (await getDb().select().from(knowledgeConcepts)).at(-1)!.conceptId)).toContain('回头客');
    expect(vhtml).not.toContain('name="intent" value="concept.save"');
    expect(vhtml).not.toContain('name="intent" value="concept.retire"');
    expect(vhtml).not.toContain('name="intent" value="concept.confirm"');
    expect(vhtml).not.toContain('data-concept-form');
    expect((await viewer.post(PAGE, { intent: 'concept.save', name: 'x', relatedIds: [] })).status).toBe(403);
    expect((await viewer.post(PAGE, { intent: 'concept.retire', conceptId })).status).toBe(403);
    expect((await viewer.post(PAGE, { intent: 'concept.confirm', conceptId })).status).toBe(403);
    expect((await an.post(PAGE, { intent: 'concept.nope' })).status).toBe(400);
  }, 180_000);

  it('关联指标被删后：卡片需复核、关联条目标「已不在目录」；「确认仍然有效」400，错误与「请先修改关联条目再保存」在该卡片、页顶没有', async () => {
    const { reviewer, analyst } = await setup();
    const an = await loginAs(app, 'an@acme.com');
    const { conceptId } = await saveConcept(analyst, { name: '高价值客户', definition: '实付金额高的客户', relatedIds: [TARGET] });
    await deleteDefinition(reviewer, 'metric', 'paid_revenue');

    const card = cardOf(await pageOf(an), conceptId);
    expect(card).toContain('data-needs-review');
    expect(card.match(new RegExp(`<div[^>]*data-related="${TARGET}"[\\s\\S]*?</div>`))?.[0]).toContain('已不在目录');

    const res = await an.post(PAGE, { intent: 'concept.confirm', conceptId });
    expect(res.status).toBe(400);
    const html = decode(await res.text());
    const errCard = cardOf(html, conceptId);
    expect(errCard).toContain('role="alert"');
    expect(errCard).toContain('请先修改关联条目再保存');
    // 错误只在卡片上：去掉这张卡后页面里没有 role="alert"
    expect(html.replace(errCard, '')).not.toContain('role="alert"');
  }, 180_000);

  it('?edit=<conceptId> 在该卡片展开预填的编辑表单；编辑表单保存失败 400，已填名称与定义保留、错误在该卡片表单的名称下方', async () => {
    const { analyst } = await setup();
    const an = await loginAs(app, 'an@acme.com');
    const { conceptId } = await saveConcept(analyst, { name: '高价值客户', definition: '实付金额高的客户', relatedIds: [TARGET] });
    const editPage = `${PAGE}?edit=${conceptId}`;
    const editForm = (html: string) => html.match(new RegExp(`<form[^>]*data-concept-form="${conceptId}"[\\s\\S]*?</form>`))?.[0] ?? '';

    const html = await pageOf(an, editPage);
    expect(html).not.toContain('data-concept-form="new"');
    const form = editForm(html);
    expect(form).toContain('高价值客户');
    expect(form).toContain('实付金额高的客户');
    expect(form).toContain(`name="relatedIds" value="${TARGET}"`);

    // 浏览器里编辑表单提交到当前地址（带 ?edit=），失败时这张卡仍展开表单
    const bad = await an.post(editPage, { intent: 'concept.save', conceptId, name: '名'.repeat(31), definition: '保留这段定义', relatedIds: TARGET });
    expect(bad.status).toBe(400);
    const bform = editForm(decode(await bad.text()));
    expect(bform).toContain('名'.repeat(31));
    expect(bform).toContain('保留这段定义');
    expect(bform).toMatch(new RegExp('aria-invalid="true"[\\s\\S]*?name="name"[\\s\\S]*?role="alert"[^>]*>[^<]*30'));
  }, 180_000);

  it('校验失败 400：保留已填内容、错误在对应字段下方；关联不存在的条目错误在关联条目区；搜索只回 entity/field/metric/tag，查看者也能搜', async () => {
    const { analyst } = await setup();
    const an = await loginAs(app, 'an@acme.com');

    // 名称超长：服务先校验名称（同时缺定义也不先报定义），错误在名称输入下方，已填内容保留
    const bad = await an.post(PAGE, { intent: 'concept.save', name: '名'.repeat(31), definition: '', relatedIds: [] });
    expect(bad.status).toBe(400);
    const bhtml = decode(await bad.text());
    expect(bhtml).toContain('名'.repeat(31));
    const form = bhtml.match(/<form[^>]*data-concept-form="new"[\s\S]*?<\/form>/)?.[0] ?? '';
    // name 输入的 aria-invalid 在 name 属性之前输出（React 的属性顺序），错误紧跟输入
    expect(form).toMatch(new RegExp('aria-invalid="true"[\\s\\S]*?name="name"[\\s\\S]*?role="alert"[^>]*>[^<]*30'));
    expect(form).not.toContain('name="relatedIds"');

    // 只缺定义（有关联实体时）：错误只在定义下方，关联条目名称回填
    const defOnly = await an.post(PAGE, { intent: 'concept.save', name: '下单客户', definition: '', relatedIds: 'entity:order' });
    expect(defOnly.status).toBe(400);
    const dhtml = decode(await defOnly.text());
    const dform = dhtml.match(/<form[^>]*data-concept-form="new"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(dform).toMatch(/aria-invalid="true"[\s\S]*?role="alert"[^>]*>[^<]*必须填写定义/);
    expect(dform).toContain('name="relatedIds" value="entity:order"');
    expect(dform).toContain('订单');

    // 关联不存在的条目：400、错误在关联条目区
    const ghost = await an.post(PAGE, { intent: 'concept.save', name: '幽灵概念', definition: '有定义', relatedIds: 'metric:nope' });
    expect(ghost.status).toBe(400);
    const gform = decode(await ghost.text()).match(/<form[^>]*data-concept-form="new"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(gform).toMatch(/name="relatedIds" value="metric:nope"/);
    expect(alertOf(gform)).toContain('nope');
    // 错误只在关联条目区：整张表单只有这一个 role="alert"
    expect(gform.match(/role="alert"/g)).toHaveLength(1);

    // 搜索：只回 entity/field/metric/tag；查看者也能搜；空 q 回 []
    const viewer = await loginAs(app, 'view@acme.com');
    const sj = async (browser: Awaited<ReturnType<typeof loginAs>>) => JSON.parse(await (await browser.get(`${PAGE}/search?q=paid`)).text()) as { results: { id: string }[] };
    const results = (await sj(an)).results;
    expect(results.map(r => r.id)).toContain(TARGET);
    expect(results.every(r => /^(entity|field|metric|tag):/.test(r.id))).toBe(true);
    expect(results.some(r => /^(concept|source|table):/.test(r.id))).toBe(false);
    expect((await sj(viewer)).results.map(r => r.id)).toContain(TARGET);
    expect((await (await an.get(`${PAGE}/search?q=`)).json()).results).toEqual([]);
  }, 180_000);

  it('/knowledge 页头对分析师与查看者都有「业务概念」入口；英文界面下入口与新页面标题是英文', async () => {
    await setup();
    const an = await loginAs(app, 'an@acme.com');
    expect(await pageOf(an, '/knowledge')).toContain('href="/knowledge/concepts"');
    const viewer = await loginAs(app, 'view@acme.com');
    expect(await pageOf(viewer, '/knowledge')).toContain('href="/knowledge/concepts"');

    vi.stubEnv('CRM_ENABLE_EN_LOCALE', '1');
    an.store('crm_locale=en; Path=/');
    const header = await pageOf(an, '/knowledge');
    const entry = header.match(/<a[^>]*href="\/knowledge\/concepts"[\s\S]*?<\/a>/)?.[0] ?? '';
    expect(entry).toContain('Business concepts');
    expect(entry).not.toContain('业务概念');
    const en = await pageOf(an);
    expect(en).toContain('<h1');
    expect(en).toMatch(/<h1[^>]*>[^<]*Business concepts/);
    expect(en).not.toMatch(/<h1[^>]*>[^<]*业务概念/);
  }, 180_000);
});
