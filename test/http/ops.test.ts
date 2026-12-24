import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { closeDb, getDb } from '../../app/.server/db/client';
import { tasks, tenants } from '../../app/.server/db/schema';
import { totpCode } from '../../app/.server/totp';
import { newTenant } from '../pipeline/fixtures';
import { platformEmbedding } from '../pipeline/llm-fixtures';
import {
  createOperator, createTenant, extractOpsLink, loginAs, loginAsOperator, opsMagicLogin, resetDb, resetOperatorTotp, runCli, scanTotpQrOn, startApp,
  totpSecretOn,
  type Client, type TestApp,
} from './harness';

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { await app?.close(); await closeDb(); });
beforeEach(async () => { await resetDb(); app.outbox.length = 0; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const OPS = 'ops@platform.com';
const OTHER_OPS = 'ops2@platform.com';

/** 创建运营者并完成首次登录 */
async function operator(email = OPS) {
  await createOperator(email);
  return loginAsOperator(app, email);
}

/** 从运营后台租户列表里取出某个租户的 ID */
async function tenantIdOf(ops: Client, slug: string) {
  const html = await (await ops.get('/ops')).text();
  const m = html.match(new RegExp(`data-tenant-slug="${slug}" data-tenant-id="([\\w-]+)"`));
  if (!m) throw new Error(`运营后台没有租户 ${slug}`);
  return m[1];
}

const auditActions = (html: string) => [...html.matchAll(/data-audit-action="([^"]+)"/g)].map(m => m[1]);

describe('运营者身份：只能由运营命令创建', () => {
  it('运营命令创建运营者，重复邮箱被拒绝；新增运营者作为平台事件记录', async () => {
    const cli = await runCli('scripts/create-operator.ts', ['--email', 'Ops@Platform.com']);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toContain(OPS);
    const dup = await runCli('scripts/create-operator.ts', ['--email', OPS]);
    expect(dup.code).not.toBe(0);
    expect(dup.stderr).toContain('运营者已存在');

    const { browser } = await loginAsOperator(app, OPS);
    const events = await (await browser.get('/ops/audit')).text();
    expect(auditActions(events)).toEqual(expect.arrayContaining(['新增运营者', '绑定 TOTP', '运营者登录']));
  });

  it('后台没有新增或停用运营者的入口', async () => {
    const { browser } = await operator();
    for (const path of ['/ops/operators', '/ops/operators/new']) expect((await browser.get(path)).status).toBe(404);
    for (const intent of ['create-operator', 'disable-operator']) {
      expect((await browser.post('/ops?index', { intent, email: 'evil@platform.com' })).status).toBe(400);
    }
    // 没有创建出新的运营者：该邮箱申请登录收不到邮件
    app.outbox.length = 0;
    await app.client().post('/ops/login', { email: 'evil@platform.com' });
    await app.drain();
    expect(app.outbox).toHaveLength(0);
  });
});

describe('运营后台登录：Magic Link + 强制 TOTP', () => {
  it('首次登录展示密钥并确认一次验证码后进入运营后台', async () => {
    await createOperator(OPS);
    const browser = await opsMagicLogin(app, OPS);
    // 只通过 Magic Link 还不能进入运营后台
    for (const path of ['/ops', '/ops/audit']) {
      const res = await browser.get(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe('/ops/totp');
    }

    const secret = await totpSecretOn(browser);
    // 页面上的二维码可被认证器扫描，编码的是含同一密钥的 otpauth 绑定链接
    const uri = new URL((await scanTotpQrOn(browser))!);
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.host).toBe('totp');
    expect(uri.searchParams.get('secret')).toBe(secret);
    expect(decodeURIComponent(uri.pathname)).toContain(OPS);

    const wrong = await browser.post('/ops/totp', { code: '000000' === totpCode(secret) ? '111111' : '000000' });
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain('验证码不正确');
    expect((await browser.get('/ops')).status).toBe(302);

    const ok = await browser.post('/ops/totp', { code: totpCode(secret) });
    expect(ok.headers.get('Location')).toBe('/ops');
    const home = await browser.get('/ops');
    expect(home.status).toBe(200);
    expect(await home.text()).toContain(OPS);
  });

  it('TOTP 通过后在页面内跳转到运营后台首页（请求 /ops.data）仍保持登录', async () => {
    const { browser } = await operator();
    // 客户端导航到 /ops 时，React Router 请求的是 /ops.data；运营者 cookie 必须随之发送
    const res = await browser.get('/ops.data');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('/ops/login');
    expect(body).toContain(OPS);
  });

  it('浏览器里残留旧版本 Path=/ops 的运营者 cookie 时，重新登录仍能进入 TOTP 验证并登录', async () => {
    await createOperator(OPS);
    const browser = app.client();
    // 旧版本留下的 cookie：路径更长，浏览器会把它排在新 cookie 前面
    browser.store(`crm_ops_session=${encodeURIComponent(btoa(JSON.stringify('stale-token')))}; Path=/ops; HttpOnly`);
    await browser.post('/ops/login', { email: OPS });
    await app.drain();
    expect((await browser.post(extractOpsLink(app.outbox.at(-1)!), {})).headers.get('Location')).toBe('/ops/totp');

    const totp = await browser.get('/ops/totp.data');
    expect(await totp.text()).not.toContain('/ops/login');
    const secret = await totpSecretOn(browser);
    expect((await browser.post('/ops/totp', { code: totpCode(secret) })).headers.get('Location')).toBe('/ops');
    expect(await (await browser.get('/ops.data')).text()).toContain(OPS);
  });

  it('绑定后再次登录不再展示密钥，仍须输入验证码；同一个验证码不能重复使用', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { secret } = await operator();
    const code = totpCode(secret);

    const again = await opsMagicLogin(app, OPS);
    const page = await (await again.get('/ops/totp')).text();
    expect(page).not.toContain('data-totp-secret');
    expect(page).not.toContain(secret);
    expect(await scanTotpQrOn(again)).toBeNull();
    expect((await again.get('/ops')).status).toBe(302);

    // 同一时间步内重放刚才用过的验证码
    expect((await again.post('/ops/totp', { code })).status).toBe(400);

    vi.setSystemTime(Date.now() + 30_000);
    expect((await again.post('/ops/totp', { code: totpCode(secret) })).headers.get('Location')).toBe('/ops');
    expect((await again.get('/ops')).status).toBe(200);
  });

  it('连续输错验证码 5 次后会话作废，需要重新申请登录链接', async () => {
    await createOperator(OPS);
    const browser = await opsMagicLogin(app, OPS);
    const secret = await totpSecretOn(browser);
    const bad = totpCode(secret) === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) expect((await browser.post('/ops/totp', { code: bad })).status).toBe(400);
    const locked = await browser.post('/ops/totp', { code: bad });
    expect(locked.status).toBe(302);
    expect(locked.headers.get('Location')).toBe('/ops/login?reason=totp_locked');
    expect(await (await browser.get('/ops/login?reason=totp_locked')).text()).toContain('验证码错误次数过多');

    const res = await browser.post('/ops/totp', { code: totpCode(secret) });
    expect(res.headers.get('Location')).toBe('/ops/login');
    expect((await browser.get('/ops')).headers.get('Location')).toBe('/ops/login');
  });

  it('未登录访问运营后台跳转到运营者登录页', async () => {
    for (const path of ['/ops', '/ops/audit', '/ops/totp']) {
      const res = await app.client().get(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe('/ops/login');
    }
  });

  it('非运营者邮箱（包括租户管理员）收不到运营后台登录链接，答复与运营者相同', async () => {
    await createOperator(OPS);
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const strip = (html: string) => html.replace(/<script[\s\S]*?<\/script>/g, '');
    const known = strip(await (await app.client().post('/ops/login', { email: OPS })).text());
    await app.drain();
    app.outbox.length = 0;

    for (const email of ['admin@acme.com', 'stranger@evil.com']) {
      const res = await app.client().post('/ops/login', { email });
      expect(res.status).toBe(200);
      expect(strip(await res.text())).toBe(known);
    }
    await app.drain();
    expect(app.outbox).toHaveLength(0);
  });

  it('运营后台的登录链接只能使用一次，且不能用于成员登录', async () => {
    await createOperator(OPS);
    await app.client().post('/ops/login', { email: OPS });
    await app.drain();
    const link = extractOpsLink(app.outbox.at(-1)!);
    const token = new URL(link, 'http://x').searchParams.get('token')!;

    const member = app.client();
    expect(await (await member.post(`/auth/verify?token=${token}`, {})).text()).toContain('登录链接无效');
    expect((await app.client().post(link, {})).headers.get('Location')).toBe('/ops/totp');
    const reused = await app.client().post(link, {});
    expect(reused.status).toBe(200);
    expect(await reused.text()).toContain('登录链接无效、已过期或已被使用');
  });

  it('运营者会话 8 小时后失效', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { browser } = await operator();
    vi.setSystemTime(Date.now() + 8 * 60 * 60 * 1000 - 60_000);
    expect((await browser.get('/ops')).status).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await browser.get('/ops')).headers.get('Location')).toBe('/ops/login');
  });

  it('退出登录后运营者会话失效', async () => {
    const { browser } = await operator();
    const res = await browser.post('/ops/logout');
    expect(res.headers.get('Location')).toBe('/ops/login');
    expect((await browser.get('/ops')).headers.get('Location')).toBe('/ops/login');
  });
});

describe('运营命令：重置运营者的 TOTP', () => {
  it('重置后该运营者原有的会话失效，访问运营后台跳转到登录页', async () => {
    const { browser } = await operator();
    const cli = await runCli('scripts/reset-operator-totp.ts', ['--email', OPS]);
    expect(cli.code).toBe(0);
    expect(cli.stdout).toContain(OPS);
    const res = await browser.get('/ops');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/ops/login');
  });

  it('重置后再次登录进入首次绑定：给出新的密钥，旧密钥的验证码不再被接受', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { secret: old } = await operator();
    await resetOperatorTotp(OPS);

    vi.setSystemTime(Date.now() + 30_000);
    const browser = await opsMagicLogin(app, OPS);
    const secret = await totpSecretOn(browser);
    expect(secret).not.toBe(old);
    const stale = await browser.post('/ops/totp', { code: totpCode(old) });
    expect(stale.status).toBe(400);
    expect(await stale.text()).toContain('验证码不正确');

    expect((await browser.post('/ops/totp', { code: totpCode(secret) })).headers.get('Location')).toBe('/ops');
    expect((await browser.get('/ops')).status).toBe(200);
  });

  it('待验证的会话与未使用的登录链接一并作废', async () => {
    await operator();
    const pending = await opsMagicLogin(app, OPS);
    await app.client().post('/ops/login', { email: OPS });
    await app.drain();
    const link = extractOpsLink(app.outbox.at(-1)!);

    await resetOperatorTotp(OPS);
    expect((await pending.get('/ops/totp')).headers.get('Location')).toBe('/ops/login');
    expect(await (await app.client().post(link, {})).text()).toContain('登录链接无效、已过期或已被使用');
  });

  it('其他运营者的会话与 TOTP 不受影响', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await operator();
    const other = await operator(OTHER_OPS);
    await resetOperatorTotp(OPS);

    expect((await other.browser.get('/ops')).status).toBe(200);
    vi.setSystemTime(Date.now() + 30_000);
    const again = await opsMagicLogin(app, OTHER_OPS);
    expect(await (await again.get('/ops/totp')).text()).not.toContain('data-totp-secret');
    expect((await again.post('/ops/totp', { code: totpCode(other.secret) })).headers.get('Location')).toBe('/ops');
  });

  it('重置记为平台事件，操作者为运营命令，只在运营后台可见', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    await operator();
    const { browser } = await operator(OTHER_OPS);
    await resetOperatorTotp(OPS);

    const events = await (await browser.get('/ops/audit')).text();
    expect(auditActions(events)[0]).toBe('重置 TOTP');
    expect(events).toContain('运营者（运营命令）');
    const admin = await loginAs(app, 'admin@acme.com');
    expect(await (await admin.get('/audit')).text()).not.toContain('重置 TOTP');
  });

  it('邮箱不存在时报错并以非零状态退出', async () => {
    const cli = await runCli('scripts/reset-operator-totp.ts', ['--email', 'nobody@platform.com']);
    expect(cli.code).not.toBe(0);
    expect(cli.stderr).toContain('重置失败：运营者不存在');
  });
});

describe('成员会话与运营者会话互不通用', () => {
  it('成员会话（包括管理员）访问运营后台一律被拒绝', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const admin = await loginAs(app, 'admin@acme.com');
    for (const path of ['/ops', '/ops/audit', '/ops/totp']) {
      const res = await admin.get(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe('/ops/login');
    }
    const create = await admin.post('/ops?index', { intent: 'create-tenant', slug: 'evil', name: '恶意', adminEmail: 'x@evil.com' });
    expect(create.status).toBe(302);
    expect(create.headers.get('Location')).toBe('/ops/login');

    // 把成员会话令牌放进运营者 cookie 同样无效
    const forged = app.client();
    const res = await forged.get('/ops', { Cookie: `crm_ops_session=${admin.cookie('crm_session')}` });
    expect(res.headers.get('Location')).toBe('/ops/login');
  });

  it('运营者会话访问成员页面同样被拒绝', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const { browser } = await operator();
    for (const path of ['/', '/members', '/audit']) {
      const res = await browser.get(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('Location')).toBe('/login');
    }
    expect((await browser.post('/members', { intent: 'invite', email: 'x@acme.com', role: 'admin' })).headers.get('Location')).toBe('/login');

    const forged = await app.client().get('/', { Cookie: `crm_session=${browser.cookie('crm_ops_session')}` });
    expect(forged.headers.get('Location')).toBe('/login');
  });
});

describe('租户管理', () => {
  it('列出租户：名称、标识、开通时间、成员数与管理员邮箱，看不到其他成员', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const admin = await loginAs(app, 'admin@acme.com');
    await admin.post('/members', { intent: 'invite', email: 'ana@acme.com', role: 'analyst' });
    await admin.post('/members', { intent: 'invite', email: 'boss@acme.com', role: 'admin' });
    await createTenant('globex', '环球零售', 'admin@globex.com');

    const { browser } = await operator();
    const html = await (await browser.get('/ops')).text();
    expect(html).toContain('示例商贸');
    expect(html).toContain('环球零售');
    expect(html).toMatch(/data-tenant-slug="acme"[^>]*data-member-count="3"/);
    expect(html).toMatch(/data-tenant-slug="globex"[^>]*data-member-count="1"/);
    expect(html).toContain('admin@acme.com');
    expect(html).toContain('boss@acme.com');
    expect(html).not.toContain('ana@acme.com');

    const detail = await (await browser.get(`/ops/tenants/${await tenantIdOf(browser, 'acme')}`)).text();
    expect(detail).toContain('boss@acme.com');
    expect(detail).not.toContain('ana@acme.com');
    // 没有进入租户的入口
    expect(detail).not.toMatch(/href="\/(members|audit)?"/);
  });

  it('开通租户：首个管理员随即可以登录；租户审计日志显示运营者', async () => {
    const { browser } = await operator();
    const res = await browser.post('/ops?index', { intent: 'create-tenant', slug: 'acme', name: '示例商贸', adminEmail: 'Admin@Acme.com' });
    expect(res.status).toBe(302);
    expect(await (await browser.get('/ops')).text()).toContain('示例商贸');

    const admin = await loginAs(app, 'admin@acme.com');
    const home = await (await admin.get('/')).text();
    expect(home).toContain('示例商贸');
    expect(home).toContain('默认空间');
    const audit = await (await admin.get('/audit')).text();
    expect(auditActions(audit)).toEqual(['开通租户']);
    expect(audit).toContain(`运营者 ${OPS}`);
  });

  it('开通租户时拒绝重复标识与不合法的输入', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const { browser } = await operator();
    const cases: [Record<string, string>, string][] = [
      [{ slug: 'acme', name: '另一家', adminEmail: 'x@other.com' }, '租户标识已存在'],
      [{ slug: 'Bad Slug', name: '另一家', adminEmail: 'x@other.com' }, '租户标识不合法'],
      [{ slug: 'other', name: ' ', adminEmail: 'x@other.com' }, '租户名称不能为空'],
      [{ slug: 'other', name: '另一家', adminEmail: 'nope' }, '管理员邮箱不合法'],
    ];
    for (const [form, error] of cases) {
      const res = await browser.post('/ops?index', { intent: 'create-tenant', ...form });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(error);
    }
  });

  it('租户改名：成员看到新名称，租户审计日志记录运营者操作', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const { browser } = await operator();
    const id = await tenantIdOf(browser, 'acme');
    expect((await browser.post(`/ops/tenants/${id}`, { intent: 'rename', name: '示例集团' })).status).toBe(302);
    const blank = await browser.post(`/ops/tenants/${id}`, { intent: 'rename', name: '  ' });
    expect(blank.status).toBe(400);
    expect(await blank.text()).toContain('租户名称不能为空');

    const admin = await loginAs(app, 'admin@acme.com');
    expect(await (await admin.get('/')).text()).toContain('示例集团');
    const audit = await (await admin.get('/audit')).text();
    expect(auditActions(audit)).toEqual(['租户改名', '开通租户']);
    expect(audit).toContain('示例商贸 → 示例集团');
    expect(audit).toContain(`运营者 ${OPS}`);
  });

  it('为租户指定管理员：可提升已有成员，也可新增管理员邮箱', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const admin = await loginAs(app, 'admin@acme.com');
    await admin.post('/members', { intent: 'invite', email: 'ana@acme.com', role: 'analyst' });
    const { browser } = await operator();
    const id = await tenantIdOf(browser, 'acme');

    expect((await browser.post(`/ops/tenants/${id}`, { intent: 'assign-admin', email: 'Ana@Acme.com' })).status).toBe(302);
    expect((await browser.post(`/ops/tenants/${id}`, { intent: 'assign-admin', email: 'new-admin@acme.com' })).status).toBe(302);
    await app.drain();
    expect(app.outbox.some(m => m.to === 'new-admin@acme.com' && m.text.includes('示例商贸'))).toBe(true);

    for (const email of ['ana@acme.com', 'new-admin@acme.com']) {
      const b = await loginAs(app, email);
      expect(await (await b.get('/')).text()).toContain('管理员');
      expect((await b.get('/members')).status).toBe(200);
    }
    const html = await (await browser.get('/ops')).text();
    expect(html).toMatch(/data-tenant-slug="acme"[^>]*data-member-count="3"/);

    const audit = await (await admin.get('/audit')).text();
    expect(auditActions(audit)).toEqual(['指定管理员', '指定管理员', '邀请成员', '开通租户']);
    expect(audit).toContain('ana@acme.com（原角色：分析师）');
    expect(audit).toContain('new-admin@acme.com（新增）');

    const dup = await browser.post(`/ops/tenants/${id}`, { intent: 'assign-admin', email: 'admin@acme.com' });
    expect(dup.status).toBe(400);
    expect(await dup.text()).toContain('已是管理员');
    const bad = await browser.post(`/ops/tenants/${id}`, { intent: 'assign-admin', email: 'nope' });
    expect(bad.status).toBe(400);
  });

  it('不存在的租户返回 404', async () => {
    const { browser } = await operator();
    for (const id of ['not-a-uuid', '00000000-0000-0000-0000-000000000000']) {
      expect((await browser.get(`/ops/tenants/${id}`)).status).toBe(404);
      expect((await browser.post(`/ops/tenants/${id}`, { intent: 'rename', name: 'x' })).status).toBe(404);
    }
  });
});

describe('运营者切换租户混合检索', () => {
  it('关闭再打开各写一条审计；同值切换是 no-op、不写审计', async () => {
    const acme = await newTenant('acme');
    await createOperator('ops@platform.com');
    const { browser: ops } = await loginAsOperator(app, 'ops@platform.com');

    // 默认开启（#1534）：状态有文字，按钮是「关闭」，提交目标值 false
    const before = await (await ops.get(`/ops/tenants/${acme}`)).text();
    expect(before).toContain('data-hybrid-search="on"');
    expect(before).toContain('已开启');
    expect(before).toContain('name="enabled" value="false"');
    expect(before).toContain('>关闭</button>');

    const off = await ops.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'false' });
    expect(off.status).toBe(302);
    const offPage = await (await ops.get(`/ops/tenants/${acme}`)).text();
    expect(offPage).toContain('data-hybrid-search="off"');
    expect(offPage).toContain('已关闭');
    expect(offPage).toContain('name="enabled" value="true"');
    expect(offPage).toContain('>开启</button>');

    // 同值切换：不报错、不写审计
    expect((await ops.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'false' })).status).toBe(302);
    const on = await ops.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'true' });
    expect(on.status).toBe(302);
    expect(await (await ops.get(`/ops/tenants/${acme}`)).text()).toContain('data-hybrid-search="on"');

    const admin = await loginAs(app, 'admin@acme.com');
    const audit = await (await admin.get('/audit')).text();
    expect(auditActions(audit)).toEqual(['切换混合检索', '切换混合检索', '开通租户']);
    expect(audit).toContain('关 → 开');
    expect(audit).toContain('开 → 关');
    expect(audit).toContain(`运营者 ${OPS}`);
  });

  it('租户管理员（成员会话）直接 POST 被重定向到运营登录页，开关不变', async () => {
    const acme = await newTenant('acme');
    const admin = await loginAs(app, 'admin@acme.com');
    const res = await admin.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'true' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/ops/login');
    const [row] = await getDb().select({ hybridSearch: tenants.hybridSearch }).from(tenants).where(eq(tenants.id, acme));
    expect(row.hybridSearch).toBe(true); // 默认开（#1534），成员 POST 不改变开关
  });

  it('打开混合检索时配了 embedding 的租户提前排补算任务，关掉再开不重复入队（#824）', async () => {
    platformEmbedding(); // HTTP 测试的 env 与服务端共享，服务端同样解析得到平台端点
    const acme = await newTenant('acme');
    await getDb().update(tenants).set({ hybridSearch: false }).where(eq(tenants.id, acme)); // 默认开（#1534）：先关掉，提交 true 才是切开关
    await createOperator(OPS);
    const { browser: ops } = await loginAsOperator(app, OPS);
    const catalogTasks = () => getDb().select().from(tasks)
      .where(and(eq(tasks.tenantId, acme), inArray(tasks.kind, ['catalog.embed', 'catalog.projection'])));

    const on = await ops.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'true' });
    expect(on.status).toBe(302);
    expect((await catalogTasks()).map(t => `${t.kind}/${t.status}`)).toEqual(['catalog.embed/queued']); // 排上了一个补算

    // 关掉再开：投影已刷到最新、补算任务还排着队，不重复入队
    expect((await ops.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'false' })).status).toBe(302);
    expect((await ops.post(`/ops/tenants/${acme}`, { intent: 'set-hybrid-search', enabled: 'true' })).status).toBe(302);
    expect(await catalogTasks()).toHaveLength(1);
  });
});

describe('运营者设置租户知识多跳最大跳数', () => {
  it('新租户默认 3；改成 0 写一条审计带改前与改后，同值再提交不写审计', async () => {
    const acme = await newTenant('acme');
    await createOperator('ops@platform.com');
    const { browser: ops } = await loginAsOperator(app, 'ops@platform.com');

    const before = await (await ops.get(`/ops/tenants/${acme}`)).text();
    expect(before).toContain('data-knowledge-max-hops="3"');
    expect(before).toContain('知识多跳检索最远走几步，0 表示关闭');
    expect(before).toMatch(/name="maxHops"[^>]*value="3"|value="3"[^>]*name="maxHops"/);

    const off = await ops.post(`/ops/tenants/${acme}`, { intent: 'set-knowledge-max-hops', maxHops: '0' });
    expect(off.status).toBe(302);
    const after = await (await ops.get(`/ops/tenants/${acme}`)).text();
    expect(after).toContain('data-knowledge-max-hops="0"');
    expect(after).toMatch(/name="maxHops"[^>]*value="0"|value="0"[^>]*name="maxHops"/);

    // 同值提交：不报错、不写审计
    expect((await ops.post(`/ops/tenants/${acme}`, { intent: 'set-knowledge-max-hops', maxHops: '0' })).status).toBe(302);

    const admin = await loginAs(app, 'admin@acme.com');
    const audit = await (await admin.get('/audit')).text();
    expect(auditActions(audit)).toEqual(['修改知识多跳最大跳数', '开通租户']);
    expect(audit).toContain('3 → 0');
    expect(audit).toContain(`运营者 ${OPS}`);
  });

  it('越界与非整数被拒绝：400、值不变、不写审计', async () => {
    const acme = await newTenant('acme');
    await createOperator('ops@platform.com');
    const { browser: ops } = await loginAsOperator(app, 'ops@platform.com');

    for (const maxHops of ['6', '-1', '2.5', 'abc', '']) {
      const bad = await ops.post(`/ops/tenants/${acme}`, { intent: 'set-knowledge-max-hops', maxHops });
      expect(`${maxHops || '(空串)'}: ${bad.status}`).toBe(`${maxHops || '(空串)'}: 400`);
      expect(await bad.text()).toContain('最大跳数必须是 0 到 5 之间的整数');
    }

    // 漏了 maxHops 字段：form.get 得 null，不能被 Number(null) 当成 0 悄悄关掉多跳
    const missing = await ops.post(`/ops/tenants/${acme}`, { intent: 'set-knowledge-max-hops' });
    expect(missing.status).toBe(400);
    expect(await missing.text()).toContain('最大跳数必须是 0 到 5 之间的整数');

    const [row] = await getDb().select({ knowledgeMaxHops: tenants.knowledgeMaxHops }).from(tenants).where(eq(tenants.id, acme));
    expect(row.knowledgeMaxHops).toBe(3); // 默认值没有被改掉
    const admin = await loginAs(app, 'admin@acme.com');
    expect(auditActions(await (await admin.get('/audit')).text())).toEqual(['开通租户']);
  });

  it('租户管理员（成员会话）直接 POST 被重定向到运营登录页，跳数不变', async () => {
    const acme = await newTenant('acme');
    const admin = await loginAs(app, 'admin@acme.com');
    const res = await admin.post(`/ops/tenants/${acme}`, { intent: 'set-knowledge-max-hops', maxHops: '0' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/ops/login');
    const [row] = await getDb().select({ knowledgeMaxHops: tenants.knowledgeMaxHops }).from(tenants).where(eq(tenants.id, acme));
    expect(row.knowledgeMaxHops).toBe(3); // 默认 3，成员 POST 不改变跳数
  });
});

describe('审计', () => {
  it('平台级事件不会出现在任何租户的审计日志中，只在运营后台可见', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const { browser } = await operator();
    const id = await tenantIdOf(browser, 'acme');
    await browser.post(`/ops/tenants/${id}`, { intent: 'rename', name: '示例集团' });

    const admin = await loginAs(app, 'admin@acme.com');
    const audit = await (await admin.get('/audit')).text();
    expect(auditActions(audit)).toEqual(['租户改名', '开通租户']);
    for (const text of ['新增运营者', '运营者登录', '绑定 TOTP']) expect(audit).not.toContain(text);

    const events = await (await browser.get('/ops/audit')).text();
    expect(auditActions(events)).toEqual(expect.arrayContaining(['新增运营者', '绑定 TOTP', '运营者登录', '租户改名']));
    // 运营后台看不到成员自己的操作
    await admin.post('/members', { intent: 'invite', email: 'ana@acme.com', role: 'analyst' });
    const after = await (await browser.get('/ops/audit')).text();
    expect(after).not.toContain('ana@acme.com');
    expect(auditActions(after)).not.toContain('邀请成员');
  });
});

describe('IP 白名单（可选）', () => {
  it('配置 OPS_ALLOWED_CIDRS 后只允许白名单 IP 访问运营后台，成员页面不受影响', async () => {
    await createTenant('acme', '示例商贸', 'admin@acme.com');
    const { browser } = await operator();
    vi.stubEnv('OPS_ALLOWED_CIDRS', '10.0.0.0/8, 2001:db8::/32');

    expect((await browser.get('/ops', { 'X-Forwarded-For': '10.1.2.3' })).status).toBe(200);
    expect((await browser.get('/ops', { 'X-Forwarded-For': '203.0.113.9, 10.1.2.3' })).status).toBe(200);
    expect((await browser.get('/ops', { 'X-Forwarded-For': '2001:db8::1' })).status).toBe(200);
    for (const headers of [{ 'X-Forwarded-For': '203.0.113.9' }, { 'X-Forwarded-For': '10.1.2.3, 203.0.113.9' }, {}] as Record<string, string>[]) {
      expect((await browser.get('/ops', headers)).status).toBe(403);
      expect((await app.client().get('/ops/login', headers)).status).toBe(403);
      expect((await app.client().post('/ops/login', { email: OPS }, headers)).status).toBe(403);
    }

    const admin = await loginAs(app, 'admin@acme.com');
    expect((await admin.get('/', { 'X-Forwarded-For': '203.0.113.9' })).status).toBe(200);
  });
});
