// test/http/knowledge-panel.test.ts —— 业务知识面板（ADR-0046）的 HTTP 接缝：指标 / 标签详情页（analytics.definitions.$kind.$key）的面板显示系统事实与成员写的知识，
// 分析师、数据工程师、管理员提交 alias.* / claim.* / note.* / subject.* 后面板与目录（expand 的 knowledge）立即反映；查看者看得到、没有编辑入口、提交 403；
// 依据变了的知识显示「待复核」；待复核的别名可以确认（alias.confirm）：确认后 302、别名仍在且不再待复核，不待复核的确认 400；从未发布过的定义只提示发布后才能添加；待确认的知识提案可以接受、修改后接受、拒绝（理由必填），已处理或依据已变化时 409、显示错误；
// 数据地图字段抽屉（lineage）里有实体面板与 ?field= 展开的字段面板（不带说明区，敏感字段没有面板），自定义实体详情页（entity）有同一个实体面板
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { expand, toMarkdown } from '../../app/.server/catalog';
import { tenantCatalog } from '../../app/.server/catalog/load';
import { createCustomEntity, publishCustomEntity } from '../../app/.server/custom-entities';
import { closeDb, getDb } from '../../app/.server/db/client';
import { analysisSubjects, auditLogs, knowledgeAliases, knowledgeTermDefaults } from '../../app/.server/db/schema';
import { saveBusinessNote } from '../../app/.server/business-notes';
import { createDefinition, publishDefinition, saveDslDraft } from '../../app/.server/dsl-definitions';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { saveClaim } from '../../app/.server/knowledge/claims';
import { acceptProposal, proposeKnowledge, type ProposalInput } from '../../app/.server/knowledge/proposals';
import { createSubject, deleteSubject } from '../../app/.server/knowledge/subjects';
import { memberOf, publish } from '../pipeline/fixtures';
import { publishedIdentitySources } from '../pipeline/identity-fixtures';
import { loginAs, resetDb, startApp, type TestApp } from './harness';

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { await app?.close(); await closeDb(); });
const fresh = () => resetDb();

const REVENUE = 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 实付金额\n';
const REVENUE_V2 = 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 新口径\n';
const SPENDER = 'metric: paid_revenue\nrules:\n  - { value: high, when: { gte: 1000 } }\ndefault: low\n';
const METRIC = '/analytics/definitions/metric/paid_revenue';
const TAG = '/analytics/definitions/tag/spender';
const TARGET = 'metric:paid_revenue';

const decode = (html: string) => html.replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&gt;', '>').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
/** 页面里的业务知识面板（data-knowledge-panel 的 section） */
const panelOf = async (browser: Awaited<ReturnType<typeof loginAs>>, path: string) => {
  const html = decode(await (await browser.get(path)).text());
  return html.match(/<section[^>]*data-knowledge-panel[\s\S]*?<\/section>/)?.[0] ?? '';
};
const knowledgeOf = async (tenantId: string, id = TARGET) => {
  const e = expand(await tenantCatalog(tenantId), id);
  return e && 'knowledge' in e ? e.knowledge : undefined;
};

const propose = (tenantId: string, input: Pick<ProposalInput, 'kind' | 'content'> & { evidence?: ProposalInput['evidence'] }) =>
  getDb().transaction(tx => proposeKnowledge(tx, tenantId, {
    targetId: TARGET, evidence: [{ ref: 'metric:paid_revenue', version: 1 }], generatorVersion: 'test-gen-1', ...input,
  })).then(p => p!);

/** 身份打通数据源与订单映射，加一位分析师、一位查看者，发布指标 paid_revenue 与标签 spender（作者与发布者是两个人） */
async function setup() {
  const s = await publishedIdentitySources({ orders: true });
  const analyst = await memberOf(s.acme, 'an@acme.com', 'analyst');
  await memberOf(s.acme, 'view@acme.com', 'viewer');
  await createDefinition(analyst, 'metric', 'paid_revenue', REVENUE);
  await publishDefinition(s.reviewer, 'metric', 'paid_revenue', 1);
  await createDefinition(analyst, 'tag', 'spender', SPENDER);
  await publishDefinition(s.reviewer, 'tag', 'spender', 1);
  return { ...s, analyst };
}

describe('业务知识面板', () => {
  beforeEach(fresh);

  it('分析师在指标详情页加 / 停用别名、存 / 清空业务说明、设置口径声明、新建主题并加入 / 移出，面板与目录立即反映；数据工程师与管理员同样能改，标签页也有面板', async () => {
    const { acme, analyst } = await setup();
    const an = await loginAs(app, 'an@acme.com');
    const post = (form: Record<string, string>, path = METRIC) => an.post(path, { targetId: TARGET, ...form });

    let panel = await panelOf(an, METRIC);
    expect(panel).toContain('系统事实');
    expect(panel).toContain('sum(amount)');
    expect(panel).not.toContain('系统扫描尚未生成');
    expect(panel).toContain('订单中所有行，amount 求和');
    expect(panel).toContain('data-system-claim="unit" class="text-sm">单位：未知<');
    expect(panel).toContain('data-system-claim="time_meaning" class="text-sm">时间含义：未知<');
    expect(panel.match(/data-system-claim=/g)).toHaveLength(5);
    expect(panel).not.toContain('data-claim=');
    expect(panel).toContain('还没有别名');
    for (const intent of ['alias.add', 'claim.save', 'note.save', 'subject.create']) expect(panel).toContain(`name="intent" value="${intent}"`);

    expect((await post({ intent: 'alias.add', alias: ' 近一年营收 ' })).status).toBe(302);
    expect((await post({ intent: 'claim.save', type: 'currency', value: 'CNY' })).status).toBe(302);
    expect((await post({ intent: 'note.save', note: '只算已支付' })).status).toBe(302);
    expect((await post({ intent: 'subject.create', name: '营收' })).status).toBe(302);
    const [subject] = await getDb().select().from(analysisSubjects).where(eq(analysisSubjects.tenantId, acme));

    panel = await panelOf(an, METRIC);
    expect(panel).toContain('data-alias="近一年营收"');
    expect(panel).toContain('data-claim="currency"');
    expect(panel).toContain('data-system-claim="currency" class="text-sm">币种：未知<');
    expect(panel).toContain('币种：人民币');
    expect(panel).toContain('data-note="只算已支付"');
    expect(panel).toContain(`data-member-of="${subject!.id}"`);
    expect(await knowledgeOf(acme)).toEqual({
      aliases: ['近一年营收'], claims: [{ type: 'currency', value: 'CNY' }], subjects: ['营收'], note: '只算已支付',
    });

    // 输入不合法：400，页面显示中文消息
    const bad = await post({ intent: 'alias.add', alias: '近一年营收' });
    expect(bad.status).toBe(400);
    expect(decode(await bad.text())).toContain('已有别名「近一年营收」');

    const [alias] = await getDb().select().from(knowledgeAliases).where(eq(knowledgeAliases.tenantId, acme));
    expect((await post({ intent: 'alias.retire', aliasId: alias!.id })).status).toBe(302);
    expect((await post({ intent: 'note.save', note: '' })).status).toBe(302);
    expect((await post({ intent: 'subject.remove', subjectId: subject!.id })).status).toBe(302);
    expect((await post({ intent: 'claim.save', type: 'currency', value: 'not_applicable' })).status).toBe(302);
    panel = await panelOf(an, METRIC);
    expect(panel).not.toContain('data-alias=');
    expect(panel).not.toContain('data-note=');
    expect(panel).not.toContain('data-member-of=');
    expect(panel).toContain('币种：不适用');
    expect(await knowledgeOf(acme)).toEqual({ claims: [{ type: 'currency', value: 'not_applicable' }] });

    // 已有的主题直接加入；数据工程师、管理员同样能改
    const other = await createSubject(analyst, '复购');
    const de = await loginAs(app, 'de@acme.com');
    expect((await de.post(METRIC, { targetId: TARGET, intent: 'subject.add', subjectId: other })).status).toBe(302);
    const admin = await loginAs(app, 'admin@acme.com');
    expect((await admin.post(METRIC, { targetId: TARGET, intent: 'alias.add', alias: '年营收' })).status).toBe(302);
    expect(await knowledgeOf(acme)).toMatchObject({ aliases: ['年营收'], subjects: ['复购'] });

    // 标签页：系统事实是取值，表单同样在
    panel = await panelOf(an, TAG);
    expect(panel).toContain('high');
    expect(panel).toContain('data-system-claim="unit" class="text-sm">单位：不适用<');
    expect(panel).toContain('name="intent" value="alias.add"');
    expect((await post({ intent: 'alias.add', alias: '高消费', targetId: 'tag:spender' }, TAG)).status).toBe(302);
    expect(await knowledgeOf(acme, 'tag:spender')).toEqual({ aliases: ['高消费'] });
  });

  it('依据变了的别名、业务说明、口径声明显示「待复核」，口径声明显示原值；从未发布过的定义只提示发布后才能添加', async () => {
    const { reviewer, analyst } = await setup();
    await addAlias(analyst, { targetId: TARGET, alias: '营收' });
    await saveClaim(analyst, { targetId: TARGET, type: 'currency', value: 'CNY' });
    await saveBusinessNote(analyst, { targetId: TARGET, note: '只算已支付' });
    await saveDslDraft(analyst, 'metric', 'paid_revenue', REVENUE_V2);
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 2);
    await createDefinition(analyst, 'metric', 'draft_only', REVENUE);
    const an = await loginAs(app, 'an@acme.com');

    const panel = await panelOf(an, METRIC);
    expect(panel).toMatch(/data-alias="营收"[^>]*data-needs-review/);
    expect(panel).toContain('币种：未知（待复核，原为 人民币）');
    expect(panel).toMatch(/data-note="只算已支付"[^>]*data-needs-review/);
    expect(panel.match(/待复核/g)!.length).toBeGreaterThanOrEqual(3);

    const draft = await panelOf(an, '/analytics/definitions/metric/draft_only');
    expect(draft).toContain('发布后才能添加业务知识');
    expect(draft).not.toContain('name="intent"');
  });

  it('待复核的别名在「停用」前有「确认」按钮，确认后 302、别名仍在且不再待复核、按钮消失；对不待复核的别名确认 400 并在面板显示中文消息', async () => {
    const { acme, reviewer, analyst } = await setup();
    await addAlias(analyst, { targetId: TARGET, alias: '营收' });
    await saveDslDraft(analyst, 'metric', 'paid_revenue', REVENUE_V2);
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 2);
    const an = await loginAs(app, 'an@acme.com');
    const post = (form: Record<string, string>) => an.post(METRIC, { targetId: TARGET, ...form });

    // 按钮：待复核的别名 chip 里，「确认」在「停用」前面，带 aliasId
    const [alias] = await getDb().select().from(knowledgeAliases).where(eq(knowledgeAliases.tenantId, acme));
    let panel = await panelOf(an, METRIC);
    const chip = panel.match(/<li data-alias="营收"[^>]*data-needs-review[\s\S]*?<\/li>/)![0];
    expect(chip).toContain(`name="aliasId" value="${alias!.id}"`);
    expect(chip.indexOf('value="alias.confirm"')).toBeLessThan(chip.indexOf('value="alias.retire"'));

    // 查看者：同一个待复核的别名，看不到「确认」按钮，也没有任何按钮
    const viewerPanel = await panelOf(await loginAs(app, 'view@acme.com'), METRIC);
    expect(viewerPanel).toMatch(/data-alias="营收"[^>]*data-needs-review/);
    expect(viewerPanel).not.toContain('value="alias.confirm"');
    expect(viewerPanel).not.toContain('<button');

    expect((await post({ intent: 'alias.confirm', aliasId: alias!.id })).status).toBe(302);
    panel = await panelOf(an, METRIC);
    expect(panel).toContain('data-alias="营收"');
    expect(panel).not.toContain('data-needs-review');
    expect(panel).not.toContain('value="alias.confirm"');
    expect(panel).toContain('value="alias.retire"');
    expect(await knowledgeOf(acme)).toEqual({ aliases: ['营收'] });
    const audits = await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'alias.confirmed')));
    expect(audits.map(a => a.detail)).toContainEqual(expect.objectContaining({ previousAliasId: alias!.id }));

    // 确认后换成新行，已不再待复核：再确认 400，面板 role="alert" 显示中文消息
    const [renewed] = (await getDb().select().from(knowledgeAliases).where(eq(knowledgeAliases.tenantId, acme))).filter(r => !r.retiredAt);
    const bad = await post({ intent: 'alias.confirm', aliasId: renewed!.id });
    expect(bad.status).toBe(400);
    expect(decode(await bad.text())).toMatch(/role="alert"[^>]*>这个别名不需要复核</);
  });

  it('待确认的提案显示种类、内容、证据，接受前不进知识区与目录；直接接受别名、改值后接受口径声明与业务说明，提案消失、知识区与目录是改后的值', async () => {
    const { acme } = await setup();
    const alias = await propose(acme, { kind: 'alias', content: { alias: '流水' } });
    const claim = await propose(acme, { kind: 'claim', content: { type: 'currency', value: 'USD' } });
    const note = await propose(acme, { kind: 'note', content: { note: '含退款' } });
    const an = await loginAs(app, 'an@acme.com');
    const post = (form: Record<string, string>) => an.post(METRIC, { targetId: TARGET, ...form });

    let panel = await panelOf(an, METRIC);
    expect(panel).toContain('待确认的知识提案');
    expect(panel).toContain('待确认');
    for (const p of [alias, claim, note]) expect(panel).toContain(`data-proposal="${p.id}"`);
    expect(panel).toContain('别名：流水');
    expect(panel).toContain('口径声明：币种：美元');
    expect(panel).toContain('业务说明：含退款');
    expect(panel).toContain('metric:paid_revenue v1');
    for (const intent of ['proposal.accept', 'proposal.acceptEdited', 'proposal.reject']) expect(panel).toContain(`name="intent" value="${intent}"`);
    expect(panel).not.toContain('data-alias=');
    expect(panel).not.toContain('data-note=');
    expect(await knowledgeOf(acme)).toBeUndefined();

    expect((await post({ intent: 'proposal.accept', proposalId: alias.id })).status).toBe(302);
    panel = await panelOf(an, METRIC);
    expect(panel).not.toContain(`data-proposal="${alias.id}"`);
    expect(panel).toContain('data-alias="流水"');
    expect(await knowledgeOf(acme)).toEqual({ aliases: ['流水'] });

    expect((await post({ intent: 'proposal.acceptEdited', proposalId: claim.id, kind: 'claim', type: 'currency', value: 'CNY' })).status).toBe(302);
    expect((await post({ intent: 'proposal.acceptEdited', proposalId: note.id, kind: 'note', note: '不含退款' })).status).toBe(302);
    panel = await panelOf(an, METRIC);
    expect(panel).not.toContain('data-proposal=');
    expect(panel).not.toContain('待确认的知识提案');
    expect(panel).toContain('币种：人民币');
    expect(panel).toContain('data-note="不含退款"');
    expect(await knowledgeOf(acme)).toEqual({ aliases: ['流水'], claims: [{ type: 'currency', value: 'CNY' }], note: '不含退款' });

    // 别名也能改词后接受
    const other = await propose(acme, { kind: 'alias', content: { alias: '营业额' } });
    expect((await post({ intent: 'proposal.acceptEdited', proposalId: other.id, kind: 'alias', alias: '年营业额' })).status).toBe(302);
    expect((await knowledgeOf(acme))?.aliases).toEqual(expect.arrayContaining(['年营业额', '流水']));
  });

  it('主题归属提案显示主题名，没有「修改后接受」；接受后提案消失、条目进入主题；主题删除后显示「已删除的主题」，改值接受被服务端拦下', async () => {
    const { acme, analyst } = await setup();
    const subjectId = await createSubject(analyst, '营收');
    const p = await propose(acme, { kind: 'subject', content: { subjectId } });
    const an = await loginAs(app, 'an@acme.com');
    const post = (form: Record<string, string>) => an.post(METRIC, { targetId: TARGET, ...form });

    let panel = await panelOf(an, METRIC);
    expect(panel).toContain('归入主题：营收');
    // 这条提案只有「接受」与「拒绝」，没有「修改后接受」的入口
    const li = panel.match(new RegExp(`<li[^>]*data-proposal="${p.id}"[\\s\\S]*?</li>`))![0];
    expect(li).toContain('name="intent" value="proposal.accept"');
    expect(li).toContain('name="intent" value="proposal.reject"');
    expect(li).not.toContain('修改后接受');
    expect(panel).not.toContain('proposal.acceptEdited');

    expect((await post({ intent: 'proposal.accept', proposalId: p.id })).status).toBe(302);
    panel = await panelOf(an, METRIC);
    expect(panel).not.toContain(`data-proposal="${p.id}"`);
    expect(panel).toContain(`data-member-of="${subjectId}"`);
    expect(await knowledgeOf(acme)).toEqual({ subjects: ['营收'] });

    // 主题在提出后被删：显示占位；直接 POST 改值接受 400，提案仍是待确认
    const gone = await createSubject(analyst, '复购');
    const q = await propose(acme, { kind: 'subject', content: { subjectId: gone } });
    await deleteSubject(analyst, gone);
    panel = await panelOf(an, METRIC);
    expect(panel).toContain('归入主题：已删除的主题');
    const edited = await post({ intent: 'proposal.acceptEdited', proposalId: q.id, kind: 'subject', subjectId });
    expect(edited.status).toBe(400);
    expect(decode(await edited.text())).toContain('主题归属提案不能修改后接受');
    expect(await panelOf(an, METRIC)).toContain(`data-proposal="${q.id}"`);
  });

  it('词的默认指向提案显示「默认指向：『营收』默认指这一条」，没有「修改后接受」；接受后提案消失、目录条目带上这个词；改值接受被服务端拦下', async () => {
    const { acme, analyst } = await setup();
    await addAlias(analyst, { targetId: TARGET, alias: '营收' });
    const p = await propose(acme, { kind: 'term_default', content: { term: '营收' } });
    const an = await loginAs(app, 'an@acme.com');
    const post = (form: Record<string, string>) => an.post(METRIC, { targetId: TARGET, ...form });

    let panel = await panelOf(an, METRIC);
    expect(panel).toContain(`data-proposal="${p.id}"`);
    expect(panel).toContain('默认指向：『营收』默认指这一条');
    // 这条提案只有「接受」与「拒绝」，没有「修改后接受」的入口
    const li = panel.match(new RegExp(`<li[^>]*data-proposal="${p.id}"[\\s\\S]*?</li>`))![0];
    expect(li).toContain('name="intent" value="proposal.accept"');
    expect(li).toContain('name="intent" value="proposal.reject"');
    expect(li).not.toContain('修改后接受');
    expect(panel).not.toContain('proposal.acceptEdited');

    expect((await post({ intent: 'proposal.accept', proposalId: p.id })).status).toBe(302);
    panel = await panelOf(an, METRIC);
    expect(panel).not.toContain(`data-proposal="${p.id}"`);
    expect(panel).not.toContain('待确认的知识提案');
    // 接受后这个词出现在条目上（目录快照与 Markdown，给检索投影用）
    expect(await knowledgeOf(acme)).toMatchObject({ aliases: ['营收'], termDefaults: ['营收'] });
    const c = await tenantCatalog(acme);
    expect(toMarkdown(expand(c, TARGET)!)).toContain('词的默认指向：营收（默认指这一条）');

    // 直接 POST 改值接受 400，提案仍是待确认
    const other = await propose(acme, { kind: 'term_default', content: { term: 'paid_revenue' } });
    const edited = await post({ intent: 'proposal.acceptEdited', proposalId: other.id, kind: 'term_default', term: '营收' });
    expect(edited.status).toBe(400);
    expect(decode(await edited.text())).toContain('词的默认指向提案不能修改后接受');
    expect(await panelOf(an, METRIC)).toContain(`data-proposal="${other.id}"`);
  });

  it('面板列出指向本条目的默认指向并带「停用」（#1514）：工程师停用后 302、词消失、目录不再带它；查看者看得到词、没有表单，提交 403', async () => {
    const { acme, analyst } = await setup();
    await addAlias(analyst, { targetId: TARGET, alias: '营收' });
    const p = await propose(acme, { kind: 'term_default', content: { term: '营收' } });
    await acceptProposal(analyst, p.id);
    const de = await loginAs(app, 'de@acme.com');
    const viewer = await loginAs(app, 'view@acme.com');
    const [row] = await getDb().select().from(knowledgeTermDefaults).where(eq(knowledgeTermDefaults.tenantId, acme));

    // 数据工程师看得到「默认指向」小节与停用表单
    expect(await panelOf(de, METRIC)).toContain('<li data-term-default="营收"');
    const panel = await panelOf(de, METRIC);
    expect(panel).toContain('name="intent" value="termDefault.retire"');
    expect(panel).toContain(`name="termDefaultId" value="${row!.id}"`);

    // 查看者：看得到词、没有表单和按钮，直接提交 403
    const viewerPanel = await panelOf(viewer, METRIC);
    expect(viewerPanel).toContain('<li data-term-default="营收"');
    expect(viewerPanel).not.toContain('name="intent"');
    expect(viewerPanel).not.toContain('<button');
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'termDefault.retire', termDefaultId: row!.id })).status).toBe(403);

    // 数据工程师停用：302 回原页，词消失，目录条目的 knowledge 不再有 termDefaults
    expect((await de.post(METRIC, { targetId: TARGET, intent: 'termDefault.retire', termDefaultId: row!.id })).status).toBe(302);
    expect(await panelOf(de, METRIC)).not.toContain('data-term-default');
    expect(await knowledgeOf(acme)).toEqual({ aliases: ['营收'] });

    // 已停用的再停用 400，错误显示在面板里
    const again = await de.post(METRIC, { targetId: TARGET, intent: 'termDefault.retire', termDefaultId: row!.id });
    expect(again.status).toBe(400);
    expect(decode(await again.text())).toContain('默认指向已停用');
  });

  it('拒绝要填理由，拒绝后提案消失、目录不变；已处理或依据已变化时接受 409 并显示错误；查看者没有处理入口，提交 403', async () => {
    const { acme, reviewer, analyst } = await setup();
    const alias = await propose(acme, { kind: 'alias', content: { alias: '流水' } });
    const an = await loginAs(app, 'an@acme.com');
    const post = (form: Record<string, string>) => an.post(METRIC, { targetId: TARGET, ...form });

    const empty = await post({ intent: 'proposal.reject', proposalId: alias.id, reason: '  ' });
    expect(empty.status).toBe(400);
    expect(decode(await empty.text())).toContain('请填写拒绝理由');
    expect(await panelOf(an, METRIC)).toContain(`data-proposal="${alias.id}"`);

    expect((await post({ intent: 'proposal.reject', proposalId: alias.id, reason: '不是这个意思' })).status).toBe(302);
    expect(await panelOf(an, METRIC)).not.toContain(`data-proposal="${alias.id}"`);
    expect(await knowledgeOf(acme)).toBeUndefined();

    const handled = await post({ intent: 'proposal.accept', proposalId: alias.id });
    expect(handled.status).toBe(409);
    expect(decode(await handled.text())).toMatch(/role="alert"[^>]*>[^<]+</);

    const stale = await propose(acme, { kind: 'note', content: { note: '含退款' } });
    await saveDslDraft(analyst, 'metric', 'paid_revenue', REVENUE_V2);
    await publishDefinition(reviewer, 'metric', 'paid_revenue', 2);
    const changed = await post({ intent: 'proposal.accept', proposalId: stale.id });
    expect(changed.status).toBe(409);
    expect(decode(await changed.text())).toContain('依据已变化');
    expect(await knowledgeOf(acme)).toBeUndefined();

    const viewer = await loginAs(app, 'view@acme.com');
    const panel = await panelOf(viewer, METRIC);
    expect(panel).toContain(`data-proposal="${stale.id}"`);
    expect(panel).not.toContain('name="intent"');
    expect(panel).not.toContain('<button');
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'proposal.accept', proposalId: stale.id })).status).toBe(403);
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'proposal.reject', proposalId: stale.id, reason: 'x' })).status).toBe(403);
  });
});

/** 页面里 targetId 的业务知识面板 */
const panelFor = (html: string, targetId: string) =>
  html.match(new RegExp(`<section[^>]*data-knowledge-panel="${targetId}"[\\s\\S]*?</section>`))?.[0] ?? '';
const pageOf = async (browser: Awaited<ReturnType<typeof loginAs>>, path: string) => decode(await (await browser.get(path)).text());

describe('字段抽屉与自定义实体详情页里的业务知识面板', () => {
  beforeEach(fresh);

  it('分析师在字段抽屉里编辑实体与普通字段的知识：实体面板列字段与关系，字段面板没有说明区、有类型、枚举与来源，敏感字段没有面板', async () => {
    const { acme } = await setup();
    const an = await loginAs(app, 'an@acme.com');

    let html = await pageOf(an, '/lineage?node=customer');
    let entity = panelFor(html, 'entity:customer');
    expect(entity).toContain('系统事实');
    expect(entity).toMatch(/字段[\s\S]*（customer_id）/);
    expect(entity).toContain('关系');
    expect(entity).toContain('name="intent" value="note.save"');
    expect(entity).not.toContain('系统扫描尚未生成');
    expect(html).not.toContain('data-field-knowledge=');
    expect(html).toContain('href="/lineage?node=customer&field=customer_id"');

    const res = await an.post('/lineage?node=customer', { intent: 'alias.add', targetId: 'entity:customer', alias: '会员' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/lineage?node=customer');
    expect(panelFor(await pageOf(an, '/lineage?node=customer'), 'entity:customer')).toContain('data-alias="会员"');

    const page = '/lineage?node=customer&field=customer_id';
    html = await pageOf(an, page);
    const field = panelFor(html, 'field:customer.customer_id');
    expect(html).toContain('data-field-knowledge="customer_id"');
    expect(field).toContain('name="intent" value="claim.save"');
    expect(field).not.toContain('value="note.save"');
    expect(field).toMatch(/类型[\s\S]*?string/);
    expect(field).not.toContain('枚举');
    expect(field).toContain('data-field-lineage');
    expect(html).toContain('href="/lineage?node=customer"');

    const saved = await an.post(page, { intent: 'claim.save', targetId: 'field:customer.customer_id', type: 'unit', value: 'count' });
    expect(saved.status).toBe(302);
    expect(saved.headers.get('location')).toBe(page);
    expect((await knowledgeOf(acme, 'field:customer.customer_id'))).toMatchObject({ claims: [{ type: 'unit', value: 'count' }] });
    expect(panelFor(await pageOf(an, page), 'field:customer.customer_id')).toContain('data-claim="unit"');

    const status = panelFor(await pageOf(an, '/lineage?node=order&field=status'), 'field:order.status');
    expect(status).toContain('枚举');
    expect(status).toContain('created、paid、shipped、completed、cancelled、refunded');

    html = await pageOf(an, '/lineage?node=customer&field=email');
    expect(html).toContain('data-field-knowledge="email"');
    expect(panelFor(html, 'field:customer.email')).toBe('');
    expect(html).not.toContain('value="field:customer.email"');
  });

  it('数据工程师、管理员同样能在字段抽屉里给实体加别名', async () => {
    const { acme } = await setup();
    const de = await loginAs(app, 'de@acme.com');
    expect((await de.post('/lineage?node=customer', { intent: 'alias.add', targetId: 'entity:customer', alias: '顾客' })).status).toBe(302);
    const admin = await loginAs(app, 'admin@acme.com');
    expect((await admin.post('/lineage?node=customer', { intent: 'alias.add', targetId: 'entity:customer', alias: '客户档案' })).status).toBe(302);
    expect((await knowledgeOf(acme, 'entity:customer'))?.aliases).toEqual(expect.arrayContaining(['顾客', '客户档案']));
  });

  it('重复的别名 400：抽屉里错误只显示在对应面板、不算漂移检查失败；自定义实体详情页错误显示在面板里、不显示「未保存」', async () => {
    const { author, reviewer } = await setup();
    const an = await loginAs(app, 'an@acme.com');
    const page = '/lineage?node=customer&field=customer_id';
    expect((await an.post(page, { intent: 'alias.add', targetId: 'entity:customer', alias: '会员' })).status).toBe(302);
    const dup = await an.post(page, { intent: 'alias.add', targetId: 'entity:customer', alias: '会员' });
    expect(dup.status).toBe(400);
    const html = decode(await dup.text());
    const entity = panelFor(html, 'entity:customer');
    const field = panelFor(html, 'field:customer.customer_id');
    expect(field).not.toBe('');
    expect(entity).toContain('role="alert"');
    expect(entity).toContain('已有别名「会员」');
    expect(field).not.toContain('role="alert"');
    expect(field).not.toContain('已有别名');
    expect(html).not.toContain('没有开始检查');
    expect(html).not.toContain('没有开始重建');

    const id = await createCustomEntity(author, {
      name: 'custom_member_card', label: '会员卡', kind: 'dimension', primaryKey: ['card_id'],
      fields: [{ name: 'card_id', type: 'string', description: '会员卡号', sensitive: false }],
    });
    await publishCustomEntity(reviewer, id, 1);
    const de = await loginAs(app, 'de@acme.com');
    const detail = `/entities/${id}`;
    expect((await de.post(detail, { intent: 'alias.add', targetId: 'entity:custom_member_card', alias: '储值卡' })).status).toBe(302);
    const again = await de.post(detail, { intent: 'alias.add', targetId: 'entity:custom_member_card', alias: '储值卡' });
    expect(again.status).toBe(400);
    const detailHtml = decode(await again.text());
    expect(panelFor(detailHtml, 'entity:custom_member_card')).toContain('已有别名「储值卡」');
    expect(detailHtml).not.toContain('未保存');
  });

  it('数据工程师在自定义实体详情页的面板里加别名，数据地图抽屉里的实体面板显示同一个别名；在版本页提交后回到版本页', async () => {
    const { acme, author, reviewer, sources } = await setup();
    const id = await createCustomEntity(author, {
      name: 'custom_member_card', label: '会员卡', kind: 'dimension', primaryKey: ['card_id'],
      fields: [{ name: 'card_id', type: 'string', description: '会员卡号', sensitive: false }],
    });
    await publishCustomEntity(reviewer, id, 1);
    await publish(author, reviewer, sources.loyalty, 'model: 1\nentity: custom_member_card\ntable: members\nextensions:\n  card_id: { type: string, expr: string(member_id) }\ndedupe: { key: [card_id] }\n');
    const de = await loginAs(app, 'de@acme.com');
    const page = `/entities/${id}`;
    expect(panelFor(await pageOf(de, page), 'entity:custom_member_card')).toContain('card_id');

    const res = await de.post(page, { intent: 'alias.add', targetId: 'entity:custom_member_card', alias: '储值卡' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(page);
    expect(panelFor(await pageOf(de, page), 'entity:custom_member_card')).toContain('data-alias="储值卡"');
    expect((await knowledgeOf(acme, 'entity:custom_member_card'))).toMatchObject({ aliases: ['储值卡'] });
    expect(panelFor(await pageOf(de, '/lineage?node=custom_member_card'), 'entity:custom_member_card')).toContain('data-alias="储值卡"');

    // 版本页上的面板提交后回到版本页
    const versions = `${page}?tab=versions`;
    const again = await de.post(versions, { intent: 'alias.add', targetId: 'entity:custom_member_card', alias: '会员储值卡' });
    expect(again.status).toBe(302);
    expect(again.headers.get('location')).toBe(versions);
  });
});

// 只读用例共用一次 setup()：这两组并列写在文件末尾、中间没有每用例清库的组。组里的用例只 GET 页面与提交被 403 拒绝的表单，不写库；
// 别名、业务说明与两条提案在夹具里一次造好（提案不进知识区，也不给查看者处理入口，不影响这两个用例的断言）
async function panelFixture() {
  const s = await setup();
  const aliasId = await addAlias(s.analyst, { targetId: TARGET, alias: '营收' });
  await saveBusinessNote(s.analyst, { targetId: TARGET, note: '只算已支付' });
  const gone = '00000000-0000-0000-0000-000000000000';
  const linked = await propose(s.acme, {
    kind: 'note', content: { note: '含退款' },
    evidence: [{ ref: 'metric:paid_revenue', version: 1 }, { ref: `source_comment:${s.sources.crm}/public.x.y`, version: 2 }],
  });
  await propose(s.acme, { kind: 'alias', content: { alias: '流水' }, evidence: [{ ref: `source_comment:${gone}/public.z.w`, version: 1 }] });
  return { acme: s.acme, sources: s.sources, aliasId, linkedId: linked.id };
}

let panelOnce: ReturnType<typeof panelFixture> | undefined;
const sharedPanel = () => (panelOnce ??= fresh().then(panelFixture));

describe('业务知识面板', () => {
  let shared: Awaited<ReturnType<typeof sharedPanel>>;
  beforeAll(async () => { shared = await sharedPanel(); }, 180_000); // 共用的夹具要跑一次 publishedIdentitySources，超过默认 hookTimeout

  it('查看者看得到同样的知识，没有编辑入口，提交 403', async () => {
    const { acme, aliasId } = shared;
    const viewer = await loginAs(app, 'view@acme.com');

    const panel = await panelOf(viewer, METRIC);
    expect(panel).toContain('data-alias="营收"');
    expect(panel).toContain('data-note="只算已支付"');
    expect(panel).not.toContain('name="intent"');
    expect(panel).not.toContain('<button');
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'alias.add', alias: '年营收' })).status).toBe(403);
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'note.save', note: '改掉' })).status).toBe(403);
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'claim.save', type: 'currency', value: 'CNY' })).status).toBe(403);
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'subject.create', name: '营收' })).status).toBe(403);
    expect((await viewer.post(METRIC, { targetId: TARGET, intent: 'alias.confirm', aliasId })).status).toBe(403);
    expect(await knowledgeOf(acme)).toEqual({ aliases: ['营收'], note: '只算已支付' });
  });

  it('source_comment 证据（#524）：有 sources:read 的成员看到链到数据源页锚点的链接与源名，不存在的源只有文字；查看者只看到「源端注释 vN」，HTML 里没有源、表与列名', async () => {
    const { sources, linkedId } = shared;
    const gone = '00000000-0000-0000-0000-000000000000';
    const an = await loginAs(app, 'an@acme.com');
    const panel = await panelOf(an, METRIC);
    expect(panel).toContain('metric:paid_revenue v1');
    expect(panel).toContain('源端注释 CRM public.x.y v2');
    expect(panel).toContain(`href="/sources/${sources.crm}#comment-public.x.y"`);
    // 不存在的源（或没有 sources:read 的成员）：只有文字，没有链接
    expect(panel).toContain('源端注释 v1');
    expect(panel).not.toContain(`href="/sources/${gone}`);

    // 查看者：文字里不带源与表列名，链接与源 ID 都不在 HTML 里
    const view = await loginAs(app, 'view@acme.com');
    const viewerPanel = await panelOf(view, METRIC);
    expect(viewerPanel).toContain(`data-proposal="${linkedId}"`);
    expect(viewerPanel).toContain('源端注释 v2');
    expect(viewerPanel).not.toContain('源端注释 CRM');
    expect(viewerPanel).not.toContain('public.x');
    expect(viewerPanel).not.toContain(sources.crm);
    expect(viewerPanel).not.toContain('href="/sources/');
  });
});

describe('字段抽屉与自定义实体详情页里的业务知识面板', () => {
  beforeAll(async () => { await sharedPanel(); }, 180_000); // 与上一组共用同一个 Promise，不重造；这组的用例只用夹具造好的库，不取返回值

  it('查看者在字段抽屉里看得到实体与字段面板，没有表单，字段面板没有来源，提交 403', async () => {
    const viewer = await loginAs(app, 'view@acme.com');
    const html = await pageOf(viewer, '/lineage?node=customer&field=customer_id');
    const entity = panelFor(html, 'entity:customer');
    const field = panelFor(html, 'field:customer.customer_id');
    expect(entity).toContain('系统事实');
    expect(field).toContain('系统事实');
    for (const panel of [entity, field]) {
      expect(panel).not.toContain('value="alias.add"');
      expect(panel).not.toContain('<form');
    }
    expect(field).not.toContain('data-field-lineage');
    expect((await viewer.post('/lineage?node=customer', { intent: 'alias.add', targetId: 'entity:customer', alias: '会员' })).status).toBe(403);
    expect((await viewer.post('/lineage?node=customer&field=customer_id', { intent: 'claim.save', targetId: 'field:customer.customer_id', type: 'unit', value: 'count' })).status).toBe(403);
  });
});
