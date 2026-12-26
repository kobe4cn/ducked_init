// test/http/workbench.test.ts —— 数据查询工作台的 HTTP 接缝：分析师、数据工程师在 /workbench 提交 SQL，看到结果表格或拒绝原因；
// 客户端中止请求即取消查询，同租户已有查询在运行时再提交返回 429。查看者看不到导航、打开与提交都 403。
// 填上表名点「保存」把 SELECT 的结果存为沙箱表，「我的沙箱表」列出自己的表；别人的沙箱读不到。
// 表的主人分享给本租户有沙箱权限的成员后，被分享人在「分享给我的」里看到、能读不能写，撤销后又读不到。
// 写下需求点「AI 起草」，起草的 SQL 填进编辑框、不执行（ADR-0043）；结果上方「请 AI 解读」先显示确认框，确认后显示解读。
// 左侧目录树只列能读的表（字段类型、行数、湖中位置、带引号的引用）；原始层按数据源名列出视图，数据源改名后别名随之变化
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, members, sandboxTables, sources } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { memberOf, newTenant, onLake } from '../pipeline/fixtures';
import { publishedIdentitySources } from '../pipeline/identity-fixtures';
import { fakeLlm, json, platformDefault } from '../pipeline/llm-fixtures';
import { loginAs, resetDb, startApp, type TestApp } from './harness';

let app: TestApp;
let acme: string;
beforeAll(async () => {
  app = await startApp();
  await resetDb();
  // orders: true：AI 起草的一词多义用例要种 base: order 的指标（窗口字段不同），订单实体得先发布
  ({ acme } = await publishedIdentitySources({ orders: true }));
  await memberOf(acme, 'an@acme.com', 'analyst');
  await memberOf(acme, 'vi@acme.com', 'viewer');
}, 180_000);
afterAll(async () => { await app?.close(); await closeDb(); });

afterEach(() => { app.setLlmFetch(undefined); vi.unstubAllEnvs(); });

const SLOW = `SELECT count(*) FROM ${Array.from({ length: 12 }, (_, i) => `silver.customer c${i}`).join(', ')}`;
const lastAudit = async () => (await getDb().select().from(auditLogs)
  .where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'workbench.query')))).at(-1);

describe('数据查询工作台', () => {
  it('分析师与数据工程师执行 SELECT 看到结果，写入被拒并说明原因；查看者没有导航、403', async () => {
    const analyst = await loginAs(app, 'an@acme.com');
    const page = await analyst.get('/workbench');
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('href="/workbench"');
    expect(html).toContain('name="sql"');

    const res = await analyst.post('/workbench', { sql: "SELECT 'hello' || '-workbench' AS greeting FROM silver.customer LIMIT 1" });
    expect(res.status).toBe(200);
    const result = await res.text();
    expect(result).toContain('greeting');
    expect(result).toContain('hello-workbench');
    expect(await lastAudit()).toMatchObject({ actorEmail: 'an@acme.com', detail: { rows: 1, truncated: false } });

    const denied = await analyst.post('/workbench', { sql: 'DROP TABLE silver.customer' });
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain('只能执行一条 SELECT');

    const engineer = await loginAs(app, 'de@acme.com');
    expect(await (await engineer.post('/workbench', { sql: 'SELECT count(*) AS n FROM silver.customer' })).text()).toContain('1 行');

    const viewer = await loginAs(app, 'vi@acme.com');
    expect((await viewer.get('/workbench')).status).toBe(403);
    expect((await viewer.post('/workbench', { sql: 'SELECT 1' })).status).toBe(403);
    expect(await (await viewer.get('/')).text()).not.toContain('href="/workbench"');
  });

  it('没有 JS 时 SQL 框照样能提交，提交后 SQL 留在框里', async () => {
    // 用数据工程师登录：同一邮箱的登录申请有次数限制，其他用例已经用满了分析师的次数
    const engineer = await loginAs(app, 'de@acme.com');
    const html = await (await engineer.get('/workbench')).text();
    expect(html).toMatch(/<textarea[^>]*name="sql"[^>]*required/);
    expect(html).toContain('data-sql-editor');
    expect(html).not.toContain('cm-editor');

    const res = await engineer.post('/workbench', { sql: 'SELECT 42 AS answer' });
    expect(res.status).toBe(200);
    const after = await res.text();
    expect(after).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT 42 AS answer<\/textarea>/);
    expect(after).toContain('answer');
  });

  it('客户端中止请求即取消查询；运行中再提交返回 429', async () => {
    const analyst = await loginAs(app, 'an@acme.com');
    const controller = new AbortController();
    const pending = analyst.request('/workbench', { method: 'POST', body: new URLSearchParams({ sql: SLOW }), signal: controller.signal })
      .then(r => r.status, () => 'aborted');
    await new Promise(r => setTimeout(r, 1000));
    const busy = await analyst.post('/workbench', { sql: 'SELECT 1' });
    expect(busy.status).toBe(429);
    expect(await busy.text()).toContain('本租户已有查询在运行');

    controller.abort();
    await pending;
    // 查询中断、审计写完后锁才释放
    await expect.poll(async () => (await lastAudit())?.detail, { timeout: 20_000 }).toMatchObject({ sql: SLOW, error: '查询已取消' });
    expect((await analyst.post('/workbench', { sql: 'SELECT 1 AS one' })).status).toBe(200);
  }, 60_000);
});

describe('AI 起草', () => {
  it('分析师点「AI 起草」后编辑框里是草稿，没有结果表格、不记查询；草稿没过校验时编辑框保留原来的 SQL', async () => {
    await memberOf(acme, 'an-ai@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-ai@acme.com');
    const draft = 'SELECT city, count(*) AS n FROM silver.customer GROUP BY city';
    let reply = draft;
    platformDefault();
    fakeLlm(f => app.setLlmFetch(f), () => json({ sql: reply }));
    const before = await lastAudit();

    const res = await analyst.post('/workbench', { intent: 'draft', request: '每个城市的客户数', sql: 'SELECT 1' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT city, count\(\*\) AS n FROM silver.customer GROUP BY city<\/textarea>/);
    expect(html).toContain('data-drafted');
    expect(html).not.toContain('data-catalog-truncated');
    expect(html).not.toContain('data-workbench-result');
    expect(html).not.toContain('data-draft-notes');
    expect(await lastAudit()).toEqual(before);

    reply = 'DELETE FROM silver.customer';
    const rejected = await analyst.post('/workbench', { intent: 'draft', request: '清空客户', sql: 'SELECT 1' });
    expect(rejected.status).toBe(422);
    const page = await rejected.text();
    expect(page).toContain('AI 起草的 SQL 没有通过校验');
    expect(page).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT 1<\/textarea>/);
  });

  it('模型给了口径假设时，编辑框上方「AI 的口径假设」逐条列出', async () => {
    await memberOf(acme, 'an-ai-notes@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-ai-notes@acme.com');
    platformDefault();
    fakeLlm(f => app.setLlmFetch(f), () => json({
      sql: 'SELECT city, count(*) AS n FROM silver.customer GROUP BY city',
      notes: ['近 30 天按数据里最后一天往前算', '城市取自标准层 silver.customer'],
    }));

    const res = await analyst.post('/workbench', { intent: 'draft', request: '各城市近 30 天客户数', sql: 'SELECT 1' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-draft-notes');
    expect(html).toContain('AI 的口径假设');
    const editor = html.search(/<textarea[^>]*name="sql"/);
    for (const note of ['近 30 天按数据里最后一天往前算', '城市取自标准层 silver.customer']) {
      expect(html.indexOf(note)).toBeGreaterThan(-1);
      expect(html.indexOf(note)).toBeLessThan(editor);
    }
  });

  it('模型判断做不到时 422：页面标题「AI 没有起草 SQL」下是模型给的原因，没有 Schema 报错，编辑框保留原来的 SQL', async () => {
    await memberOf(acme, 'an-ai-no@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-ai-no@acme.com');
    platformDefault();
    fakeLlm(f => app.setLlmFetch(f), () => json({ unsupported: '工作台只读，不能删除数据' }));

    const res = await analyst.post('/workbench', { intent: 'draft', request: '删除测试奶站的数据', sql: 'SELECT 1' });
    expect(res.status).toBe(422);
    const page = await res.text();
    expect(page).toContain('AI 没有起草 SQL');
    expect(page).toContain('工作台只读，不能删除数据');
    expect(page).not.toContain('must NOT');
    expect(page).not.toContain('data-drafted');
    expect(page).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT 1<\/textarea>/);
  });

  it('需求里的词对应多个口径不同的条目时先停下：起草区列出候选（黄色提示块），需求原文仍在输入框里、编辑框的 SQL 不变，模型没被调用', async () => {
    // 种两个窗口字段不同的已发布指标、别名都是「营收」（照 pipeline/workbench-ai.test.ts 的种法）：检索判为歧义、没有默认指向
    const me = await memberOf(acme, 'an-ai-amb@acme.com', 'analyst');
    const reviewer = await memberOf(acme, 'de-ai-amb@acme.com');
    const windowed = (field: string) => `base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: ${field}, days: 30 }\n`;
    for (const [key, field] of [['revenue_created', 'created_at'], ['revenue_paid', 'paid_at']] as const) {
      await createDefinition(me, 'metric', key, windowed(field));
      await publishDefinition(reviewer, 'metric', key, 1);
      await addAlias(me, { targetId: `metric:${key}`, alias: '营收' });
    }
    const analyst = await loginAs(app, 'an-ai-amb@acme.com');
    platformDefault();
    const { received } = fakeLlm(f => app.setLlmFetch(f), () => json({ sql: 'SELECT 1' }));

    const res = await analyst.post('/workbench', { intent: 'draft', request: '按月看营收', sql: 'SELECT 1' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('data-ambiguity');
    expect(html).toContain('这些词有多种理解');
    expect(html).toContain('revenue_created');
    expect(html).toContain('revenue_paid');
    expect(html).toContain('选好每个词的口径后再点「AI 起草」');
    // 编辑框里原来的 SQL 不变（没带 draftId，key 不换），需求原文仍在输入框里
    expect(html).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT 1<\/textarea>/);
    expect(html).toMatch(/<textarea[^>]*name="request"[^>]*>按月看营收<\/textarea>/);
    expect(html).not.toContain('data-drafted');
    expect(received).toEqual([]); // 没有调模型
  });

  /** 种两个窗口字段不同的已发布指标、别名都是同一个词（照上面「营收」用例的种法）；每个用例换一个词，避免互相影响、单独跑也能过 */
  const seedAmbiguity = async (anEmail: string, deEmail: string, alias: string, keys: [string, string][]) => {
    const me = await memberOf(acme, anEmail, 'analyst');
    const reviewer = await memberOf(acme, deEmail);
    const windowed = (field: string) => `base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: ${field}, days: 30 }\n`;
    for (const [key, field] of keys) {
      await createDefinition(me, 'metric', key, windowed(field));
      await publishDefinition(reviewer, 'metric', key, 1);
      await addAlias(me, { targetId: `metric:${key}`, alias });
    }
    return loginAs(app, anEmail);
  };

  it('歧义候选列成单选（#1627）：不选就提交 400 并重新列出候选；选中后按所选口径起草，需求原文仍在输入框里', async () => {
    const analyst = await seedAmbiguity('an-ai-pick@acme.com', 'de-ai-pick@acme.com', '成交额', [['revenue_web', 'created_at'], ['revenue_app', 'paid_at']]);
    platformDefault();
    const draft = 'SELECT count(*) AS picked_n FROM silver.customer';
    const { received } = fakeLlm(f => app.setLlmFetch(f), () => json({ sql: draft }));

    // 候选列出来了但不选就点「AI 起草」：每组 radio 前的隐藏空值也提交（choice:成交额=），400、重新列出候选、提示重新选择，模型没被调用
    const none = await analyst.post('/workbench', { intent: 'draft', request: '按月看成交额', sql: 'SELECT 1', 'choice:成交额': '' });
    expect(none.status).toBe(400);
    const noneHtml = await none.text();
    expect(noneHtml).toContain('data-ambiguity');
    expect(noneHtml).toContain('type="radio"');
    expect(noneHtml).toContain('name="choice:成交额"');
    expect(noneHtml).toContain('value="metric:revenue_web"');
    expect(noneHtml).toContain('所选口径已失效或不在候选里，请重新选择');
    expect(received).toEqual([]);

    // 选中 revenue_web 再提交：草稿填进编辑框（带 draftId），需求原文还在输入框里
    const res = await analyst.post('/workbench', { intent: 'draft', request: '按月看成交额', sql: 'SELECT 1', 'choice:成交额': 'metric:revenue_web' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT count\(\*\) AS picked_n FROM silver.customer<\/textarea>/);
    expect(html).toContain('data-drafted');
    expect(html).toMatch(/<textarea[^>]*name="request"[^>]*>按月看成交额<\/textarea>/);
    expect(received).toHaveLength(1); // 第二次才调了模型
  });

  it('伪造的所选口径（标识不在候选里）报 400（#1627）：重新列出候选并提示重新选择，编辑框与需求不变，模型没被调用', async () => {
    const analyst = await seedAmbiguity('an-ai-stale@acme.com', 'de-ai-stale@acme.com', '流水', [['revenue_ios', 'created_at'], ['revenue_android', 'paid_at']]);
    platformDefault();
    const { received } = fakeLlm(f => app.setLlmFetch(f), () => json({ sql: 'SELECT 2' }));

    const res = await analyst.post('/workbench', { intent: 'draft', request: '按月看流水', sql: 'SELECT 1', 'choice:流水': 'metric:nonexistent' });
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('data-ambiguity');
    expect(html).toContain('type="radio"');
    expect(html).toContain('所选口径已失效或不在候选里，请重新选择');
    expect(html).toMatch(/<textarea[^>]*name="sql"[^>]*>SELECT 1<\/textarea>/);
    expect(html).toMatch(/<textarea[^>]*name="request"[^>]*>按月看流水<\/textarea>/);
    expect(received).toEqual([]); // 没有调模型
  });

  it('缺必备口径时先停下（#1672）：列出缺的词与补充输入框、分析师带「新建业务概念」链接；补上再提交就按补充内容起草', async () => {
    await memberOf(acme, 'an-ai-supply@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-ai-supply@acme.com');
    platformDefault();
    const draft = 'SELECT count(*) AS supply_n FROM silver.customer';
    const { received } = fakeLlm(f => app.setLlmFetch(f), () => json({ sql: draft }));

    // 「忠诚」在种子里没有定义：不调模型、不生成 SQL，页面指出缺的词、输入框（supply:<词>，最多 200 字）与新建业务概念链接
    const none = await analyst.post('/workbench', { intent: 'draft', request: '看忠诚客户近 30 天的订单', sql: 'SELECT 1' });
    expect(none.status).toBe(200);
    const html = await none.text();
    expect(html).toContain('data-ambiguity');
    expect(html).toContain('这些业务概念还没有定义');
    expect(html).toContain('name="supply:忠诚"');
    expect(html).toContain('maxLength="200"');
    // 分析师有 definitions:draft：链接只带词（补充内容还没填），打开 /knowledge/concepts 时新建表单预填（见 knowledge-concepts.test.ts）
    expect(html).toContain('data-supply-link="忠诚"');
    expect(html).toContain('href="/knowledge/concepts?name=%E5%BF%A0%E8%AF%9A"');
    expect(html).not.toContain('data-drafted');
    expect(received).toEqual([]); // 没有调模型

    // 补上再提交：草稿填进编辑框，发给模型的 user 消息在原话后面带「成员补充的口径：<词>：<内容>」
    const res = await analyst.post('/workbench', { intent: 'draft', request: '看忠诚客户近 30 天的订单', sql: 'SELECT 1', 'supply:忠诚': '近一年下单 ≥ 5 次' });
    expect(res.status).toBe(200);
    const done = await res.text();
    expect(done).toContain('data-drafted');
    expect(done).toContain('supply_n');
    expect(received).toHaveLength(1); // 第二次才调了模型
    expect(received[0]!.body.messages.find(m => m.role === 'user')!.content).toContain('成员补充的口径：忠诚：近一年下单 ≥ 5 次');
  });

  it('两个缺定义的词只补了一个就提交（#1672）：两个输入框都还在、已补的回显刚填的内容（链接也带上），不调模型；两个都补了再提交就起草', async () => {
    await memberOf(acme, 'an-ai-supply2@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-ai-supply2@acme.com');
    platformDefault();
    const draft = 'SELECT count(*) AS supply_two FROM silver.customer';
    const { received } = fakeLlm(f => app.setLlmFetch(f), () => json({ sql: draft }));
    const request = '看忠诚客户近 30 天的流失情况';

    const half = await analyst.post('/workbench', { intent: 'draft', request, sql: 'SELECT 1', 'supply:忠诚': '近一年下单五次以上' });
    expect(half.status).toBe(200);
    const html = await half.text();
    expect(html).toMatch(/<input[^>]*name="supply:忠诚"[^>]*value="近一年下单五次以上"/);
    expect(html).toContain('name="supply:流失"');
    // 链接的 definition 带上回显的内容（HTML 属性里 & 转义成 &amp;）
    expect(html).toContain(`href="/knowledge/concepts?${String(new URLSearchParams({ name: '忠诚', definition: '近一年下单五次以上' })).replace('&', '&amp;')}"`);
    expect(html).not.toContain('data-drafted');
    expect(received).toEqual([]); // 没有调模型

    const res = await analyst.post('/workbench', { intent: 'draft', request, sql: 'SELECT 1', 'supply:忠诚': '近一年下单五次以上', 'supply:流失': '九十天没有下单' });
    expect(res.status).toBe(200);
    const done = await res.text();
    expect(done).toContain('data-drafted');
    expect(done).toContain('supply_two');
    expect(received).toHaveLength(1);
  });
});

describe('AI 解读', () => {
  it('结果上方有「请 AI 解读」；预览显示确认框（发送 city、剔除哈希列 p），不请求模型；确认后显示解读；两步都保留结果表格', async () => {
    await memberOf(acme, 'an-int@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-int@acme.com');
    const sql = 'SELECT phone AS p, city FROM silver.customer LIMIT 100';
    platformDefault();
    const { received } = fakeLlm(f => app.setLlmFetch(f), () => json({ interpretation: '客户集中在少数几个城市' }));

    expect(await (await analyst.post('/workbench', { sql })).text()).toContain('value="interpret_preview"');

    const preview = await analyst.post('/workbench', { intent: 'interpret_preview', sql });
    expect(preview.status).toBe(200);
    const confirm = await preview.text();
    expect(confirm).toContain('data-interpret="confirm"');
    expect(confirm).toContain('data-workbench-result');
    expect(confirm).toMatch(/data-interpret-sent="?[^>]*>city</);
    expect(confirm).toMatch(/data-interpret-dropped="?[^>]*>p</);
    expect(received).toEqual([]);

    expect((await analyst.post('/workbench', { intent: 'interpret', sql })).status).toBe(400);
    expect(received).toEqual([]);

    const done = await analyst.post('/workbench', { intent: 'interpret', sql, confirmed: '1' });
    expect(done.status).toBe(200);
    const html = await done.text();
    expect(html).toContain('data-interpret="result"');
    expect(html).toContain('客户集中在少数几个城市');
    expect(html).toContain('data-workbench-result');
    expect(received).toHaveLength(1);
  });

  it('解读里有在结果里找不到出处的数字时，解读下方用琥珀色列出这些数字；数字都对得上时没有这一行', async () => {
    await memberOf(acme, 'an-int-num@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-int-num@acme.com');
    const sql = "SELECT '苏州' AS city, 3606 AS n UNION ALL SELECT '无锡', 122";
    platformDefault();
    const replies = ['苏州最多，有 3606 位；全国约 98765 位。', '苏州最多，有 3606 位。'];
    fakeLlm(f => app.setLlmFetch(f), () => json({ interpretation: replies.shift() }));

    const flagged = await (await analyst.post('/workbench', { intent: 'interpret', sql, confirmed: '1' })).text();
    expect(flagged).toMatch(/data-interpret="unverified"[^>]*>[^<]*找不到出处[^<]*98765/);
    expect(flagged).not.toMatch(/data-interpret="unverified"[^>]*>[^<]*3606/);

    const clean = await (await analyst.post('/workbench', { intent: 'interpret', sql, confirmed: '1' })).text();
    expect(clean).toContain('data-interpret="result"');
    expect(clean).not.toContain('data-interpret="unverified"');
  });

  it('租户没打开「发送脱敏样本」时确认框与解读结果都说明只发送结构与统计、没有发送样本行，并指向「模型服务」页；管理员打开后文案回到「将发送前 N 行」', async () => {
    await memberOf(acme, 'an-int2@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an-int2@acme.com');
    const admin = await loginAs(app, 'admin@acme.com');
    const sql = 'SELECT city, count(*) n FROM silver.customer GROUP BY 1';
    platformDefault();
    fakeLlm(f => app.setLlmFetch(f), () => json({ interpretation: '上海的客户最多' }));
    const off = /data-interpret-samples="off"[\s\S]*?请租户管理员在[\s\S]*?href="\/model-provider"/;

    const confirm = await (await analyst.post('/workbench', { intent: 'interpret_preview', sql })).text();
    expect(confirm).toContain('不发送样本行');
    expect(confirm).toContain('把上面这些列的统计发给模型服务');
    expect(confirm).toMatch(off);
    expect(confirm).not.toContain('将发送前');
    const done = await (await analyst.post('/workbench', { intent: 'interpret', sql, confirmed: '1' })).text();
    expect(done).toContain('结果的结构与统计（没有发送样本行）：city、n');
    expect(done).toMatch(off);
    expect(done).not.toContain('依据前');

    await admin.post('/model-provider', { intent: 'samples', allowSamples: 'on' });
    try {
      const on = await (await analyst.post('/workbench', { intent: 'interpret_preview', sql })).text();
      expect(on).toContain('将发送前');
      expect(on).not.toContain('data-interpret-samples');
      expect(on).toContain('把上面这些列发给模型服务');
      const onDone = await (await analyst.post('/workbench', { intent: 'interpret', sql, confirmed: '1' })).text();
      expect(onDone).toContain('依据前');
      expect(onDone).not.toContain('data-interpret-samples');
    } finally {
      await admin.post('/model-provider', { intent: 'samples' });
    }
  });
});

describe('沙箱表', () => {
  it('保存 SELECT 结果后列在「我的沙箱表」里并能查询；表名不合规、写语句被拒；别的成员看不到也读不到；查看者 403', async () => {
    const analyst = await loginAs(app, 'an@acme.com');
    expect(await (await analyst.get('/workbench')).text()).toContain('还没有沙箱表');

    const saved = await analyst.post('/workbench', { intent: 'save', name: 'my_customers', sql: 'SELECT customer_id FROM silver.customer LIMIT 3' });
    expect(saved.status).toBe(200);
    expect(await saved.text()).toContain('已保存沙箱表 my_customers');
    const page = await (await analyst.get('/workbench')).text();
    const schema = /(sandbox_[0-9a-f]{32})\.my_customers/.exec(page)?.[1];
    expect(schema).toBeDefined();
    // 表名单元格一行是不带沙箱前缀的表名、一行是查询里要用的全名，行数 3 仍在同一行（验收标准 1）
    expect(page).toMatch(new RegExp(`my_customers</div><div[^>]*>${schema}\\.my_customers</div></td><td[^>]*>3</td>`));

    const read = await analyst.post('/workbench', { sql: `SELECT count(*) AS n FROM ${schema}.my_customers` });
    expect(await read.text()).toContain('1 行');

    const badName = await analyst.post('/workbench', { intent: 'save', name: 'gold.x', sql: 'SELECT 1' });
    expect(badName.status).toBe(400);
    expect(await badName.text()).toContain('表名只能用');
    const write = await analyst.post('/workbench', { intent: 'save', name: 'x', sql: 'CREATE TABLE gold.x AS SELECT 1' });
    expect(write.status).toBe(400);
    expect(await write.text()).toContain('只能执行一条 SELECT');

    const engineer = await loginAs(app, 'de@acme.com');
    const theirs = await (await engineer.get('/workbench')).text();
    expect(theirs).not.toContain('my_customers');
    const denied = await engineer.post('/workbench', { sql: `SELECT * FROM ${schema}.my_customers` });
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain(`表 ${schema}.my_customers 不存在或没有权限`);

    const viewer = await loginAs(app, 'vi@acme.com');
    expect((await viewer.post('/workbench', { intent: 'save', name: 'v', sql: 'SELECT 1' })).status).toBe(403);
  });
});

/** 页面上我的沙箱 schema（先保存一张表才会出现在列表里） */
const sandboxOfPage = (html: string, table: string) => new RegExp(`(sandbox_[0-9a-f]{32})\\.${table}`).exec(html)?.[1];
const shareAudits = async (action: 'sandbox.share' | 'sandbox.unshare' | 'sandbox.dropped') => getDb().select().from(auditLogs)
  .where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, action)));
/** 页面「分享给我的」面板的 HTML */
const sharedPanel = (html: string) => html.split('data-shared-with-me')[1]?.split('</table>')[0] ?? '';
/** 页面「我的沙箱表」面板的 HTML（删除后表格空了没有 </table>，按下一个面板截断） */
const minePanel = (html: string) => html.split('data-sandbox-tables')[1]?.split('data-shared-with-me')[0] ?? '';
/** 「我的沙箱表」里某一行分享表单的邮箱输入框（aria-label 带表名，每行唯一） */
const shareInput = (html: string, table: string) => new RegExp(`<input[^>]*aria-label="把 ${table} 分享给"[^>]*>`).exec(html)?.[0] ?? '';

describe('分享', () => {
  it('主人分享后被分享人在「分享给我的」里看到并能读，写不了也覆盖不了；撤销后又读不到；分享成功后这一行的邮箱输入框清空；分享与撤销记审计', async () => {
    const owner = await loginAs(app, 'an@acme.com');
    await owner.post('/workbench', { intent: 'save', name: 'shared_top', sql: 'SELECT customer_id FROM silver.customer ORDER BY 1 LIMIT 2' });
    const schema = sandboxOfPage(await (await owner.get('/workbench')).text(), 'shared_top')!;
    const engineer = await loginAs(app, 'de@acme.com');

    // 没分享：表在与不在报同样的话
    for (const table of ['shared_top', 'no_such_table']) {
      const denied = await engineer.post('/workbench', { sql: `SELECT count(*) AS n FROM ${schema}.${table}` });
      expect(denied.status).toBe(400);
      expect(await denied.text()).toContain(`表 ${schema}.${table} 不存在或没有权限`);
    }
    expect(sharedPanel(await (await engineer.get('/workbench')).text())).not.toContain('shared_top');

    const shared = await owner.post('/workbench', { intent: 'share', name: 'shared_top', email: 'DE@acme.com ' });
    expect(shared.status).toBe(200);
    const sharedHtml = await shared.text();
    expect(sharedHtml).toContain('已把 shared_top 分享给 de@acme.com');
    // 分享成功：这一行的邮箱输入框清空（验收标准 2）
    expect(shareInput(sharedHtml, 'shared_top')).not.toMatch(/value="[^"]/);
    expect(await (await owner.get('/workbench')).text()).toMatch(/shared_top<\/div>(?:(?!<\/tr>).)*de@acme\.com/s);
    expect((await shareAudits('sandbox.share')).at(-1)).toMatchObject({ actorEmail: 'an@acme.com', detail: { name: 'shared_top', member: 'de@acme.com' } });
    // 表名列有最小宽度，「保存时间」「过期时间」合成一列「保存 / 过期」（验收标准 1）
    expect(minePanel(sharedHtml)).toContain('min-w-[16rem]');
    expect(minePanel(sharedHtml)).toContain('保存 / 过期');
    expect(minePanel(sharedHtml)).not.toContain('保存时间');

    const panel = sharedPanel(await (await engineer.get('/workbench')).text());
    expect(panel).toContain('an@acme.com');
    // 「分享给我的」同样一行不带前缀的表名、一行全名（验收标准 1）
    expect(panel).toContain('>shared_top</div>');
    expect(panel).toContain(`${schema}.shared_top`);
    // 「分享给我的」表名列同样有最小宽度（验收标准 2）
    expect(panel).toContain('min-w-[16rem]');
    const read = await engineer.post('/workbench', { sql: `SELECT count(*) AS n FROM ${schema}.shared_top` });
    expect(read.status).toBe(200);
    expect(await read.text()).toMatch(/<td[^>]*>2<\/td>/);
    expect(await (await engineer.post('/workbench', { sql: 'SHOW TABLES' })).text()).toContain('shared_top');

    // 写入、建表被拒；同名另存只存进自己的沙箱，主人的表不变
    for (const sql of [`INSERT INTO ${schema}.shared_top SELECT 'x'`, `CREATE OR REPLACE TABLE ${schema}.shared_top AS SELECT 1 AS x`]) {
      expect((await engineer.post('/workbench', { sql })).status).toBe(400);
      expect((await engineer.post('/workbench', { intent: 'save', name: 'shared_top', sql })).status).toBe(400);
    }
    expect((await engineer.post('/workbench', { intent: 'save', name: 'shared_top', sql: 'SELECT 42 AS answer' })).status).toBe(200);
    const mine = await owner.post('/workbench', { sql: `SELECT * FROM ${schema}.shared_top` });
    expect(await mine.text()).toContain('customer_id');

    const unshared = await owner.post('/workbench', { intent: 'unshare', name: 'shared_top', email: 'de@acme.com' });
    expect(unshared.status).toBe(200);
    expect((await shareAudits('sandbox.unshare')).at(-1)).toMatchObject({ actorEmail: 'an@acme.com', detail: { name: 'shared_top', member: 'de@acme.com' } });
    const again = await engineer.post('/workbench', { sql: `SELECT count(*) AS n FROM ${schema}.shared_top` });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('不存在或没有权限');
    expect(sharedPanel(await (await engineer.get('/workbench')).text())).not.toContain('an@acme.com');
  });

  it('主人提前删除沙箱表：「我的沙箱表」每行有「删除」按钮，删除后这张表与被分享人「分享给我的」里的条目立刻消失、再查报不存在；审计 sandbox.dropped 只记 name；被分享人与管理员删别人的表 404、查看者 403、主人再删一次 404', async () => {
    // an@acme.com / de@acme.com 的登录邮件已到申请频率上限，这里用新成员
    await memberOf(acme, 'an5@acme.com', 'analyst');
    await memberOf(acme, 'de4@acme.com');
    const owner = await loginAs(app, 'an5@acme.com');
    await owner.post('/workbench', { intent: 'save', name: 'gone_top', sql: 'SELECT customer_id FROM silver.customer LIMIT 2' });
    const page = await (await owner.get('/workbench')).text();
    const schema = sandboxOfPage(page, 'gone_top')!;
    // 每行有删除按钮（intent=drop），与表名在同一行（验收标准 1）
    expect(page).toMatch(new RegExp(`gone_top(?:(?!<tr)[\\s\\S])*?value="drop" name="intent">删除`));
    await owner.post('/workbench', { intent: 'share', name: 'gone_top', email: 'de4@acme.com' });
    const engineer = await loginAs(app, 'de4@acme.com');
    expect(sharedPanel(await (await engineer.get('/workbench')).text())).toContain('gone_top');

    const dropped = await owner.post('/workbench', { intent: 'drop', name: 'gone_top' });
    expect(dropped.status).toBe(200);
    const html = await dropped.text();
    expect(html).toContain('已删除沙箱表 gone_top');
    expect(minePanel(html)).not.toContain('gone_top');
    // 被分享人再查报「不存在或没有权限」，「分享给我的」里也没有（验收标准 1）
    const denied = await engineer.post('/workbench', { sql: `SELECT count(*) AS n FROM ${schema}.gone_top` });
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain(`表 ${schema}.gone_top 不存在或没有权限`);
    expect(sharedPanel(await (await engineer.get('/workbench')).text())).not.toContain('gone_top');

    // 审计 sandbox.dropped 的 detail 只有 name（验收标准 1）
    expect((await shareAudits('sandbox.dropped')).at(-1)).toMatchObject({ actorEmail: 'an5@acme.com', detail: { name: 'gone_top' } });
    expect((await shareAudits('sandbox.dropped')).at(-1)?.detail).toEqual({ name: 'gone_top' });

    // 只有主人能删（验收标准 3）：被分享人、管理员（有全部权限）都走 ownTable 找不到别人的表
    for (const actor of [engineer, await loginAs(app, 'admin@acme.com')]) {
      const refused = await actor.post('/workbench', { intent: 'drop', name: 'gone_top' });
      expect(refused.status).toBe(404);
      expect(await refused.text()).toContain('没有沙箱表 gone_top');
    }
    expect((await (await loginAs(app, 'vi@acme.com')).post('/workbench', { intent: 'drop', name: 'gone_top' })).status).toBe(403);
    // 已删的表再删也是 404，不重复记审计
    expect((await owner.post('/workbench', { intent: 'drop', name: 'gone_top' })).status).toBe(404);
    expect(await shareAudits('sandbox.dropped')).toHaveLength(1);
  });

  it('只能分享给本租户有沙箱权限的成员；别人的表、过期的表分享不了；失败时这一行的邮箱输入框保留刚填的邮箱；表过期或被分享人降为查看者后分享失效', async () => {
    const owner = await loginAs(app, 'an@acme.com');
    await owner.post('/workbench', { intent: 'save', name: 'rules_top', sql: 'SELECT 1 AS x' });
    const schema = sandboxOfPage(await (await owner.get('/workbench')).text(), 'rules_top')!;
    const globex = await newTenant('globex');
    await memberOf(globex, 'an@globex.com', 'analyst');
    await memberOf(acme, 'de2@acme.com', 'data_engineer');

    const refused: [Record<string, string>, string][] = [
      [{ name: 'rules_top', email: 'vi@acme.com' }, '没有沙箱权限'],
      [{ name: 'rules_top', email: 'an@globex.com' }, '本租户没有成员 an@globex.com'],
      [{ name: 'rules_top', email: 'nobody@acme.com' }, '本租户没有成员 nobody@acme.com'],
      [{ name: 'rules_top', email: 'an@acme.com' }, '不用分享给自己'],
      [{ name: 'no_such_table', email: 'de@acme.com' }, '没有沙箱表 no_such_table'],
    ];
    for (const [form, message] of refused) {
      const res = await owner.post('/workbench', { intent: 'share', ...form });
      expect(res.status, form.email).toBe(400);
      const html = await res.text();
      expect(html, form.email).toContain(message);
      // 分享失败：这一行的邮箱输入框保留刚填的邮箱，方便修改（验收标准 2）
      if (form.name === 'rules_top') expect(shareInput(html, 'rules_top'), form.email).toContain(`value="${form.email}"`);
    }
    // 别人的表：数据工程师有同名表也只能分享自己的
    const engineer = await loginAs(app, 'de@acme.com');
    expect((await engineer.post('/workbench', { intent: 'share', name: 'rules_top', email: 'an@acme.com' })).status).toBe(400);
    expect(await shareAudits('sandbox.share')).not.toContainEqual(expect.objectContaining({ detail: expect.objectContaining({ name: 'rules_top' }) }));

    // 被分享人降为查看者后读不到（之后恢复角色照常）；表过期后读不到，也不能再分享
    expect((await owner.post('/workbench', { intent: 'share', name: 'rules_top', email: 'de2@acme.com' })).status).toBe(200);
    const other = await loginAs(app, 'de2@acme.com');
    expect((await other.post('/workbench', { sql: `SELECT * FROM ${schema}.rules_top` })).status).toBe(200);
    await getDb().update(members).set({ role: 'viewer' }).where(and(eq(members.tenantId, acme), eq(members.email, 'de2@acme.com')));
    expect((await other.post('/workbench', { sql: `SELECT * FROM ${schema}.rules_top` })).status).toBe(403);
    await getDb().update(members).set({ role: 'data_engineer' }).where(and(eq(members.tenantId, acme), eq(members.email, 'de2@acme.com')));
    expect((await other.post('/workbench', { sql: `SELECT * FROM ${schema}.rules_top` })).status).toBe(200);

    await getDb().update(sandboxTables).set({ expiredAt: new Date() }).where(and(eq(sandboxTables.tenantId, acme), eq(sandboxTables.name, 'rules_top')));
    const expired = await other.post('/workbench', { sql: `SELECT * FROM ${schema}.rules_top` });
    expect(expired.status).toBe(400);
    expect(await expired.text()).toContain('不存在或没有权限');
    expect(sharedPanel(await (await other.get('/workbench')).text())).not.toContain('rules_top');
    expect((await owner.post('/workbench', { intent: 'share', name: 'rules_top', email: 'de@acme.com' })).status).toBe(400);
  });
});

/** 页面目录树的 HTML，以及其中一节（silver、gold、mine、shared） */
const catalogOf = (html: string) => html.split('data-catalog-tree')[1]?.split('data-catalog-end')[0] ?? '';
const catalogSection = (html: string, section: string) => catalogOf(html).split(`data-section="${section}"`)[1]?.split('data-section=')[0] ?? '';
const unescape = (html: string) => html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');

describe('目录树', () => {
  it('列出 silver、gold、我的沙箱与分享给我的表及字段类型、行数、湖中位置与带引号的引用；他人没分享的沙箱、原始层、stage 与元数据表不出现', async () => {
    await onLake(acme, `CREATE TABLE gold."rfm__catalog-test" AS SELECT range AS n FROM range(3)`);
    // 登录有每邮箱的频率限制，用这里新加的成员
    await memberOf(acme, 'an3@acme.com', 'analyst');
    await memberOf(acme, 'de3@acme.com', 'data_engineer');
    const owner = await loginAs(app, 'an3@acme.com');
    await owner.post('/workbench', { intent: 'save', name: 'catalog_mine', sql: 'SELECT customer_id FROM silver.customer ORDER BY 1 LIMIT 4' });
    const ownerSchema = sandboxOfPage(await (await owner.get('/workbench')).text(), 'catalog_mine')!;
    const engineer = await loginAs(app, 'de3@acme.com');
    await engineer.post('/workbench', { intent: 'save', name: 'catalog_theirs', sql: 'SELECT 1 AS x' });

    const html = unescape(await (await owner.get('/workbench')).text());
    const silver = catalogSection(html, 'silver');
    expect(silver).toContain('data-ref="lake.silver."customer""');
    expect(silver).toMatch(/customer_id<\/span>\s*<span[^>]*>VARCHAR/);
    const gold = catalogSection(html, 'gold');
    expect(gold).toContain('data-ref="lake.gold."rfm__catalog-test""');
    expect(gold).toMatch(/data-rows="3"/);
    const mine = catalogSection(html, 'mine');
    expect(mine).toContain(`data-ref="lake.${ownerSchema}."catalog_mine""`);
    expect(mine).toMatch(/data-rows="4"/);
    expect(mine).toContain(`${ownerSchema}/catalog_mine/`);
    const catalog = catalogOf(html);
    expect(catalog).not.toContain('catalog_theirs');
    // 湖里确有原始层表，下面的断言才有意义
    expect(await onLake(acme, `SELECT 1 FROM duckdb_tables() WHERE database_name = 'lake' AND schema_name LIKE 'bronze_%'`)).not.toHaveLength(0);
    expect(catalog).not.toMatch(/bronze_|stage\.|ducklake_/);
    expect(catalogSection(html, 'shared')).not.toContain('catalog_');

    // 分享后出现在对方的「分享给我的」里
    expect(catalogOf(unescape(await (await engineer.get('/workbench')).text()))).not.toContain('catalog_mine');
    await owner.post('/workbench', { intent: 'share', name: 'catalog_mine', email: 'de3@acme.com' });
    const shared = catalogSection(unescape(await (await engineer.get('/workbench')).text()), 'shared');
    expect(shared).toContain(`data-ref="lake.${ownerSchema}."catalog_mine""`);
    expect(shared).toContain('customer_id');
  });
});

describe('原始层视图', () => {
  it('按数据源名查原始层：改名后新名字可查、旧名字不行，目录随之变化；与保留名冲突时目录里给出原因', async () => {
    await memberOf(acme, 'an4@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an4@acme.com');
    const raw = async () => catalogSection(unescape(await (await analyst.get('/workbench')).text()), 'raw');
    expect(await raw()).toContain('data-ref=""CRM"."customers""');
    const ok = await analyst.post('/workbench', { sql: 'SELECT id, email FROM crm.customers ORDER BY id' });
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toMatch(/[0-9a-f]{64}/);
    expect(html).not.toContain('zhang@crm.test');

    const [crm] = await getDb().select().from(sources).where(and(eq(sources.tenantId, acme), eq(sources.name, 'CRM')));
    const rename = (name: string) => getDb().update(sources).set({ name }).where(eq(sources.id, crm.id));
    try {
      await rename('客户库');
      expect((await analyst.post('/workbench', { sql: 'SELECT count(*) AS n FROM 客户库.customers' })).status).toBe(200);
      const old = await analyst.post('/workbench', { sql: 'SELECT * FROM crm.customers' });
      expect(old.status).toBe(400);
      expect(await old.text()).toContain('不能读 crm.customers');
      const renamed = await raw();
      expect(renamed).toContain('data-ref=""客户库"."customers""');
      expect(renamed).not.toContain('"CRM"');

      await rename('gold');
      expect(await raw()).toMatch(/data-raw-source="gold"[\s\S]*与保留名 gold 冲突，原始层视图没有挂载/);
    } finally {
      await rename('CRM');
    }
  });
});
