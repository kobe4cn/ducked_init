// 数据源的 HTTP 接缝：数据工程师在界面上登记、修改与轮换凭据、测试连接、选定同步范围、查看列统计并确认水位线；凭据在任何页面与接口里都不回显
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DuckDBInstance } from '@duckdb/node-api';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, sources, tasks } from '../../app/.server/db/schema';
import { lakeRow } from '../../app/.server/lake';
import { listLakeFiles } from '../../app/.server/lake-storage';
import { createDispatcher } from '../../app/.server/pipeline/dispatcher';
import { bronzeSchema } from '../../app/.server/pipeline/sync-engine';
import { ignoreColumn } from '../../app/.server/mappings';
import { registerSource, relistSource } from '../../app/.server/sources';
import { setTenantQuota } from '../../app/.server/tenants';
import { drain, memberOf, newTenant, onLake, publish, selectAllTables } from '../pipeline/fixtures';
import { GBK_SIGNUPS_CSV, grantOnSource, pgSourceInput, READER, WRITER } from '../pipeline/source-fixtures';
import { dbNameOf } from '../setup-env';
import { loginAs, resetDb, startApp, type Client, type TestApp } from './harness';

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { await app?.close(); await closeDb(); });
beforeEach(async () => { await resetDb(); app.outbox.length = 0; });

/** 开通租户并以数据工程师身份登录 */
async function engineerOf(slug: string) {
  const tenantId = await newTenant(slug);
  await memberOf(tenantId, `de@${slug}.com`, 'data_engineer');
  return { tenantId, browser: await loginAs(app, `de@${slug}.com`) };
}

/** 页面 HTML 与 loader 数据（单次请求的 .data 接口）拼在一起：两处都不能出现凭据 */
async function pageAndData(browser: Client, path: string) {
  const html = await (await browser.get(path)).text();
  const data = await (await browser.get(`${path}.data`)).text();
  return html + data;
}

async function register(browser: Client, form: Record<string, string>) {
  return browser.post('/sources', { intent: 'register', ...form });
}

const sourceIdOf = (res: Response) => res.headers.get('Location')!.match(/^\/sources\/([0-9a-f-]{36})$/)![1];

const PG_TABLES = ['customers', 'events', 'orders', 'regions'];

/** 在数据源页保存同步范围：页面列出 listed 这些表，勾选其中的 tables */
const saveScope = (browser: Client, id: string, tables: string[], listed = PG_TABLES) =>
  browser.post(`/sources/${id}`, { intent: 'scope', listed, table: tables });

/** 登记电商库并把可读的表全部选入同步范围，让调度器跑完采集 */
async function registerAndSelect(browser: Client, input: Record<string, string>, tables = PG_TABLES) {
  const id = sourceIdOf(await register(browser, input));
  expect((await saveScope(browser, id, tables)).status).toBe(302);
  await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
  return id;
}

describe('登记数据源', () => {
  it('数据工程师登记后跳到数据源页；页面与接口都不回显密码', async () => {
    const { browser } = await engineerOf('acme');
    const res = await register(browser, await pgSourceInput(READER));
    expect(res.status).toBe(302);
    const id = sourceIdOf(res);

    const list = await pageAndData(browser, '/sources');
    expect(list).toContain('电商库');
    expect(list).toContain(`href="/sources/${id}"`);
    expect(list).toMatch(/数据源数[\s\S]*?核对一致[\s\S]*?需要处理/);
    expect(list).toContain('登记新的数据源');
    const detail = await pageAndData(browser, `/sources/${id}`);
    expect(detail).toContain(READER.user);
    expect(detail).toContain(dbNameOf(process.env.TEST_SOURCE_DATABASE_URL!));
    expect(detail).not.toContain(READER.password);
    expect(detail).not.toContain(READER.password.replace(/'/g, '&#x27;'));
    // 登记后只列出表，所有表都不在同步范围内，不采集
    expect(detail).toContain('data-profile-status="none"');
    expect(detail).toContain('有 4 张新表未选');
  });

  it('可写账号被拒绝登记，页面说明哪些对象可写，表单里也不回显密码', async () => {
    const { browser } = await engineerOf('acme');
    const res = await register(browser, await pgSourceInput(WRITER));
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('对数据源可写');
    expect(html).toContain('shop.orders（INSERT、UPDATE）');
    expect(html).not.toContain(WRITER.password);
    expect(await (await browser.get('/sources')).text()).not.toContain('电商库');
  });

  it('分析师可以查看数据源但不能登记与修改；查看者看不到数据源', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const id = sourceIdOf(await register(browser, await pgSourceInput(READER)));
    await memberOf(tenantId, 'an@acme.com', 'analyst');
    await memberOf(tenantId, 'viewer@acme.com', 'viewer');

    const analyst = await loginAs(app, 'an@acme.com');
    const list = await (await analyst.get('/sources')).text();
    expect(list).toContain('电商库');
    expect(list).not.toContain('name="intent" value="register"');
    expect(list).not.toContain('登记新的数据源');
    expect(await (await analyst.get(`/sources/${id}`)).text()).not.toContain('name="intent" value="update"');
    expect((await register(analyst, await pgSourceInput(READER, '另一个'))).status).toBe(403);
    expect((await analyst.post(`/sources/${id}`, { intent: 'test' })).status).toBe(403);

    const viewer = await loginAs(app, 'viewer@acme.com');
    expect((await viewer.get('/sources')).status).toBe(403);
    expect(await (await viewer.get('/')).text()).not.toContain('href="/sources"');
  });

  it('看不到其他租户的数据源', async () => {
    const { browser } = await engineerOf('acme');
    const id = sourceIdOf(await register(browser, await pgSourceInput(READER)));
    const { browser: other } = await engineerOf('globex');
    expect((await other.get(`/sources/${id}`)).status).toBe(404);
    expect((await other.post(`/sources/${id}`, { intent: 'test' })).status).toBe(404);
  });

  it('有 sources:write 的成员上传 UTF-8 CSV 登记为文件上传数据源：文件存在数据湖 _uploads/<dir>/ 下，数据源页列出这张表', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const content = 'id,name\n1,张三\n2,李四\n';
    const res = await upload(browser, { name: '活动报名', table: 'signups' }, new File([content], 'signups.csv'));
    expect(res.status).toBe(302);
    const id = sourceIdOf(res);

    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    expect(source).toMatchObject({ kind: 'upload', config: { dir: expect.stringMatching(/^[0-9a-f-]{36}$/), table: 'signups' } });
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([{ path: `${source.config.dir}/signups.csv`, size: expect.any(Number) }]);
    const detail = await (await browser.get(`/sources/${id}`)).text();
    expect(detail).toContain('文件上传');
    expect(detail).toContain('signups');
    expect(await (await browser.get('/sources')).text()).toContain('活动报名');

    // 上传记审计，只记元数据，不含文件内容（ADR-0037）
    const audits = await getDb().select().from(auditLogs).where(eq(auditLogs.action, 'source.file_uploaded'));
    expect(audits).toHaveLength(1);
    expect(audits[0].targetId).toBe(id);
    expect(audits[0].detail).toEqual({ table: 'signups', file: 'signups.csv', bytes: new TextEncoder().encode(content).length, encoding: 'utf-8' });
    expect(JSON.stringify(audits[0].detail)).not.toContain('张三');
    await memberOf(tenantId, 'admin@acme.com', 'admin');
    const audit = await (await (await loginAs(app, 'admin@acme.com')).get('/audit')).text();
    expect(audit).toContain('上传文件');
    expect(audit).toContain('signups：signups.csv（');
    expect(audit).not.toContain('张三');
  });

  it('GBK 编码的 CSV 登记为文件上传数据源：湖里存的是转成 UTF-8 的内容，审计记原编码 gbk', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const res = await upload(browser, { name: '活动报名', table: 'signups' }, new File([GBK_SIGNUPS_CSV], 'signups.csv'));
    expect(res.status).toBe(302);
    const id = sourceIdOf(res);

    // 湖里的文件是转成 UTF-8 的文本（中文表头与名字都能直接读出来）
    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    const stored = await readFile(`${await uploadsOf(tenantId)}${source.config.dir}/signups.csv`, 'utf8');
    expect(stored).toContain('报名编号,姓名,手机,活动,报名时间,是否到场');
    expect(stored).toContain('1,张三,13800000001,秋季发布会,2026/9/1 14:05,是');

    // 审计记识别出的原编码，不含文件内容
    const audits = await getDb().select().from(auditLogs).where(eq(auditLogs.action, 'source.file_uploaded'));
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toEqual({ table: 'signups', file: 'signups.csv', bytes: GBK_SIGNUPS_CSV.length, encoding: 'gbk' });
  });

  it('config.options 记下这张表实际的编码：选项指定 gbk 时按 gbk 解码并记 gbk，不带选项上传时记自动识别出的编码', async () => {
    const { tenantId, browser } = await engineerOf('acme');

    // 选项指定 gbk：只按 GBK 解码（不先试 UTF-8），config.options 原样记 gbk
    const gbk = sourceIdOf(await upload(browser, { name: '活动报名', table: 'signups', options: '{"signups":{"encoding":"gbk"}}' },
      new File([GBK_SIGNUPS_CSV], 'signups.csv')));
    const [gbkSource] = await getDb().select().from(sources).where(eq(sources.id, gbk));
    expect(gbkSource.config.options).toBe('{"signups":{"encoding":"gbk"}}');

    // 不带选项上传 UTF-8 文件：config.options 也记下自动识别出的编码（含分隔符等选项时一并保留）
    const plain = sourceIdOf(await upload(browser, { name: '报名二', table: 'signups' }, new File(['id;amount\n001;12.50\n'], 'a.csv')));
    const [plainSource] = await getDb().select().from(sources).where(eq(sources.id, plain));
    expect(plainSource.config.options).toBe('{"signups":{"encoding":"utf-8"}}');
    const withDelim = sourceIdOf(await upload(browser, { name: '报名三', table: 'signups', options: '{"signups":{"delim":";"}}' },
      new File(['id;amount\n001;12.50\n'], 'a.csv')));
    const [delimSource] = await getDb().select().from(sources).where(eq(sources.id, withDelim));
    expect(delimSource.config.options).toBe('{"signups":{"delim":";","encoding":"utf-8"}}');
    // 给了 columns 但没给 delim：DuckDB 仍自动识别分隔符，; 分隔的文件按识别出的分隔符核对列数，照常登记
    const columnsOnly = sourceIdOf(await upload(browser,
      { name: '报名四', table: 'signups', options: '{"signups":{"columns":{"id":"VARCHAR","amount":"DECIMAL(10,2)"}}}' },
      new File(['id;amount\n001;12.50\n'], 'a.csv')));
    const [columnsSource] = await getDb().select().from(sources).where(eq(sources.id, columnsOnly));
    expect(JSON.parse(columnsSource.config.options!)).toEqual({ signups: { columns: { id: 'VARCHAR', amount: 'DECIMAL(10,2)' }, encoding: 'utf-8' } });
    expect(await listLakeFiles(await uploadsOf(tenantId))).toHaveLength(4);
  });

  it('工程师上传 Parquet 登记为文件上传数据源：302 到详情页，湖里字节与上传完全一致、config.options 记 format；同步后原始层列类型与文件一致；审计记 format 不记 encoding', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const bytes = await sampleBytes('parquet');
    const res = await upload(browser, { name: '上传的指标', table: 'metrics', options: '{"metrics":{"format":"parquet"}}' }, new File([bytes], 'metrics.parquet'));
    expect(res.status).toBe(302);
    const id = sourceIdOf(res);

    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    expect(source.config.options).toBe('{"metrics":{"format":"parquet"}}');
    // 二进制原样存湖，与上传的字节完全一致
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([{ path: `${source.config.dir}/metrics.parquet`, size: bytes.byteLength }]);
    expect(new Uint8Array(await readFile(`${await uploadsOf(tenantId)}${source.config.dir}/metrics.parquet`))).toEqual(bytes);

    // 上传审计记格式、不记编码，不含文件内容（ADR-0037）
    const audits = await getDb().select().from(auditLogs).where(eq(auditLogs.action, 'source.file_uploaded'));
    expect(audits).toHaveLength(1);
    expect(audits[0].targetId).toBe(id);
    expect(audits[0].detail).toEqual({ table: 'metrics', file: 'metrics.parquet', bytes: bytes.byteLength, format: 'parquet' });

    // 同步进原始层：列类型取文件自带的（BIGINT / VARCHAR / DATE）
    expect((await saveScope(browser, id, ['metrics'], ['metrics'])).status).toBe(302);
    await drain();
    await browser.post(`/sources/${id}`, { intent: 'sync' });
    await drain();
    const cols = await onLake<{ column_name: string; column_type: string }>(tenantId, `DESCRIBE "${bronzeSchema(id)}"."metrics"`);
    expect(Object.fromEntries(cols.map(c => [c.column_name, c.column_type]))).toMatchObject({ id: 'BIGINT', name: 'VARCHAR', d: 'DATE' });
    const rows = await onLake<{ id: string; name: string; d: string }>(tenantId,
      `SELECT id::VARCHAR AS id, name, d::VARCHAR AS d FROM "${bronzeSchema(id)}"."metrics" ORDER BY id`);
    expect(rows).toEqual([{ id: '1', name: '张三', d: '2026-10-01' }, { id: '2', name: '李四', d: '2026-10-02' }]);
  });

  it('工程师上传 xlsx 登记为文件上传数据源：config.options 记 format 与 header，同步后原始层有第一个工作表的行', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const bytes = await sampleBytes('xlsx');
    const res = await upload(browser, { name: '上传的销售', table: 'sales', options: '{"sales":{"format":"xlsx","header":true}}' }, new File([bytes], 'sales.xlsx'));
    expect(res.status).toBe(302);
    const id = sourceIdOf(res);

    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    expect(source.config.options).toBe('{"sales":{"format":"xlsx","header":true}}');
    expect(new Uint8Array(await readFile(`${await uploadsOf(tenantId)}${source.config.dir}/sales.xlsx`))).toEqual(bytes);
    const audits = await getDb().select().from(auditLogs).where(eq(auditLogs.action, 'source.file_uploaded'));
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toEqual({ table: 'sales', file: 'sales.xlsx', bytes: bytes.byteLength, format: 'xlsx' });

    // 同步进原始层：第一个工作表的行（read_xlsx 把数字推成 DOUBLE）
    expect((await saveScope(browser, id, ['sales'], ['sales'])).status).toBe(302);
    await drain();
    await browser.post(`/sources/${id}`, { intent: 'sync' });
    await drain();
    const rows = await onLake<{ region: string; amount: number }>(tenantId, `SELECT region, amount FROM "${bronzeSchema(id)}"."sales" ORDER BY amount`);
    expect(rows).toEqual([{ region: '乙', amount: 80 }, { region: '甲', amount: 120.5 }]);
  });

  it('上传前预览返回识别结果与前 20 行，改分隔符后结果随之变化；不建数据源、不写湖、不记审计；分析师 403，超上限 413', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const sourceCount = async () => (await getDb().select().from(sources).where(eq(sources.tenantId, tenantId))).length;
    const file = () => new File([GBK_SIGNUPS_CSV], 'signups.csv');

    const res = await preview(browser, { name: '活动报名', table: 'signups' }, file());
    expect(res.status).toBe(200);
    const text = await res.text();
    // 响应文档里带着序列化的识别结果：编码 gbk、中文表头、前几行（原始值不脱敏，文件是成员本人的，ADR-0037）
    expect(text).toContain('gbk');
    expect(text).toContain('报名编号');
    expect(text).toContain('张三');

    // 改分隔符为分号再预览：整行是一个字段，只剩一列（列名是整行表头）
    const semicolon = await preview(browser, { name: '活动报名', table: 'signups', options: '{"signups":{"delim":";"}}' }, file());
    expect(semicolon.status).toBe(200);
    expect(await semicolon.text()).toContain('报名编号,姓名,手机,活动,报名时间,是否到场');

    // 选项里带 columns 时同样核对列数：文件 6 列、选项给 3 列，400
    const mismatch = await preview(browser, { name: '活动报名', table: 'signups', options: '{"signups":{"columns":{"a":"VARCHAR","b":"VARCHAR","c":"VARCHAR"}}}' }, file());
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain('读取选项给了 3 列');

    // 预览不建数据源、不写湖、不记审计
    expect(await sourceCount()).toBe(0);
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([]);
    expect(await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, 'source.file_uploaded')))).toEqual([]);

    // 没有 sources:write 的角色 403
    await memberOf(tenantId, 'an@acme.com', 'analyst');
    expect((await preview(await loginAs(app, 'an@acme.com'), { name: '活动报名', table: 'signups' }, file())).status).toBe(403);

    // 预览受同样的上传大小上限约束
    await setTenantQuota(null, tenantId, { memoryLimitMb: 2048, threads: 2, maxConcurrentTasks: 1, maxUploadMb: 1, storageQuotaMb: 10240 });
    const MiB = 1024 * 1024;
    const over = await preview(browser, { name: '大文件', table: 'big' }, new File(['id\n' + '1\n'.repeat(MiB)], 'big.csv'));
    expect(over.status).toBe(413);
    expect(await over.text()).toContain('文件超过本租户上传上限 1 MiB');
  });

  it('上传前预览 Parquet 返回 format 与文件自带的列和前 20 行；options 的 format 与文件扩展名不一致 400', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    // 进程内 DuckDB 生成 Parquet 样本（预览不走 decodeUpload，二进制原样读）
    const tmp = await mkdtemp(join(tmpdir(), 'crm-http-parquet-'));
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const instance = await DuckDBInstance.create(':memory:');
      const con = await instance.connect();
      await con.run(`COPY (SELECT 1::BIGINT AS id, '张三' AS name UNION ALL SELECT 2::BIGINT, '李四') TO '${join(tmp, 'metrics.parquet')}' (FORMAT parquet)`);
      // new Uint8Array(buffer)：拷一份，得到 ArrayBuffer 视角（new File 的 BlobPart 要求）
      bytes = new Uint8Array(await readFile(join(tmp, 'metrics.parquet')));
      con.closeSync();
      instance.closeSync();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    const parquet = () => new File([bytes], 'metrics.parquet');

    const res = await preview(browser, { name: '上传的指标', table: 'metrics', options: '{"metrics":{"format":"parquet"}}' }, parquet());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('parquet');
    expect(text).toContain('张三');
    // parquet 没有可改的选项：csv 专有的识别结果（编码）不出现
    expect(text).not.toContain('gbk');

    // options 的 format 与文件扩展名不一致：400（parquet 文件配 xlsx、csv 文件配 parquet）
    const mismatch = await preview(browser, { name: '上传的指标', table: 'metrics', options: '{"metrics":{"format":"xlsx"}}' }, parquet());
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain('读取选项的格式与文件扩展名不一致');
    const csvMismatch = await preview(browser, { name: '活动报名', table: 'signups', options: '{"signups":{"format":"parquet"}}' }, new File([GBK_SIGNUPS_CSV], 'signups.csv'));
    expect(csvMismatch.status).toBe(400);
    expect(await csvMismatch.text()).toContain('读取选项的格式与文件扩展名不一致');

    // 预览不建数据源、不写湖
    expect((await getDb().select().from(sources).where(eq(sources.tenantId, tenantId))).length).toBe(0);
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([]);
  });

  it('上传登记失败（表名不合法、文件为空、不是 .csv / .parquet / .xlsx、既不是 UTF-8 也不是 GBK、读取选项不合法、名称为空）时 400，不留下数据源与文件；没有 sources:write 的角色 403', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const csv = (name = 'a.csv', body = 'id\n1\n') => new File([body], name);
    // 内容不会被读（这两条 400 都在读文件之前拦下），取 Parquet 魔数 PAR1 当占位
    const parquetFile = () => new File([new Uint8Array([0x50, 0x41, 0x52, 0x31])], 'a.parquet');
    for (const [name, table, file, message, options] of [
      ['活动报名', '../escape', csv(), '表名只能包含小写字母'],
      ['活动报名', 'signups', csv('a.csv', ''), '文件是空的'],
      ['活动报名', 'signups', csv('a.txt'), '.xlsx 文件'],
      // 0x81 是 GBK 双字节的首字节范围但单独出现不合法，UTF-8 与 GBK 都解不了
      ['活动报名', 'signups', new File([new Uint8Array([0x81])], 'a.csv'), '不是 UTF-8'],
      // 读取选项不合法：JSON 不合法、键不是本表名、分隔符两个字符、列类型不在白名单、列数与文件对不上（探测不读行，在路由里拦）
      ['活动报名', 'signups', csv(), '不是合法的 JSON', '{oops'],
      ['活动报名', 'signups', csv(), '表名', '{"other":{"delim":";"}}'],
      ['活动报名', 'signups', csv(), '分隔符必须是单个字符', '{"signups":{"delim":";;"}}'],
      ['活动报名', 'signups', csv(), '列类型只能', '{"signups":{"columns":{"id":"BLOB"}}}'],
      ['活动报名', 'signups', csv('a.csv', 'id,name\n1,zhang\n'), '读取选项给了 3 列', '{"signups":{"columns":{"id":"VARCHAR","name":"VARCHAR","age":"BIGINT"}}}'],
      // Parquet / xlsx 的读取选项：format 与扩展名不一致、parquet 带了它不支持的键
      ['活动报名', 'signups', parquetFile(), '读取选项的格式与文件扩展名不一致', '{"signups":{"format":"xlsx"}}'],
      ['活动报名', 'signups', parquetFile(), 'Parquet 文件不支持读取选项：delim', '{"signups":{"delim":";"}}'],
      // 选项指定 utf-8 而文件是 GBK：按指定编码严格解码失败，不退回自动识别
      ['活动报名', 'signups', new File([GBK_SIGNUPS_CSV], 'signups.csv'), '不是 UTF-8', '{"signups":{"encoding":"utf-8"}}'],
      // 通过前面的校验、文件已写进上传目录，registerSource 才失败：目录要删掉
      ['', 'signups', csv(), '请填写数据源名称'],
    ] as const) {
      const res = await upload(browser, { name, table, ...(options && { options }) }, file);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(message);
    }
    expect(await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, 'source.file_uploaded')))).toEqual([]);
    await memberOf(tenantId, 'an@acme.com', 'analyst');
    expect((await upload(await loginAs(app, 'an@acme.com'), { name: '活动报名', table: 'signups' }, csv())).status).toBe(403);

    expect(await getDb().select().from(sources).where(eq(sources.tenantId, tenantId))).toEqual([]);
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([]);
  });

  it('超过租户上传上限的文件 413：边读边计数与 Content-Length 预检都拒；上限改小后原来能传的文件被拒；被拒的不留数据源与文件', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const MiB = 1024 * 1024;
    const limit = (maxUploadMb: number) => setTenantQuota(null, tenantId, { memoryLimitMb: 2048, threads: 2, maxConcurrentTasks: 1, maxUploadMb, storageQuotaMb: 10240 });
    const csvOf = (bytes: number) => new File(['id\n' + '1\n'.repeat(Math.ceil((bytes - 3) / 2))], 'big.csv');
    const sourceCount = async () => (await getDb().select().from(sources).where(eq(sources.tenantId, tenantId))).length;
    const expectRejected = async (res: Response, mb: number) => {
      expect(res.status).toBe(413);
      expect(await res.text()).toContain(`文件超过本租户上传上限 ${mb} MiB`);
    };

    // 边读边计数：harness 用 FormData 作请求体时没有 Content-Length
    await limit(1);
    await expectRejected(await upload(browser, { name: '大文件', table: 'big' }, csvOf(2 * MiB)), 1);

    // Content-Length 预检：声明的长度超限，不读请求体
    const body = new FormData();
    for (const [k, v] of Object.entries({ intent: 'register', kind: 'upload', name: '小文件', table: 'small' })) body.set(k, v);
    body.set('file', new File(['id\n1\n'], 'small.csv'));
    await expectRejected(await browser.request('/sources', { method: 'POST', body, headers: { 'content-length': String(2 * MiB) } }), 1);
    expect(await sourceCount()).toBe(0);
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([]);

    // 上限 2 时 1.5 MiB 的文件能登记；改成 1 后同一份文件被拒
    const file = csvOf(1.5 * MiB);
    await limit(2);
    expect((await upload(browser, { name: '第一次', table: 'mid' }, file)).status).toBe(302);
    expect(await sourceCount()).toBe(1);
    const stored = await listLakeFiles(await uploadsOf(tenantId));
    expect(stored).toHaveLength(1);
    await limit(1);
    await expectRejected(await upload(browser, { name: '第二次', table: 'mid' }, file), 1);
    expect(await sourceCount()).toBe(1);
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual(stored);
  });

  it('租户存储超额时上传 413，报错写明已用与配额，不留数据源与文件；未统计（用量为空）时照常上传', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    await setTenantQuota(null, tenantId, { memoryLimitMb: 2048, threads: 2, maxConcurrentTasks: 1, maxUploadMb: 100, storageQuotaMb: 1 });
    // 模拟调度器统计写回的超额用量（已用 2 MB > 配额 1 MB，ADR-0008）
    const mark = (bytes: number | null) =>
      getDb().execute(sql`UPDATE platform.tenant_lakes SET storage_used_bytes = ${bytes}, storage_measured_at = now() WHERE tenant_id = ${tenantId}`);

    await mark(2 * 1048576);
    const res = await upload(browser, { name: '活动报名', table: 'signups' }, new File(['id\n1\n'], 'a.csv'));
    expect(res.status).toBe(413);
    expect(await res.text()).toContain('租户存储已超出配额（已用 2 MB / 配额 1 MB）');
    expect(await getDb().select().from(sources).where(eq(sources.tenantId, tenantId))).toEqual([]);
    expect(await listLakeFiles(await uploadsOf(tenantId))).toEqual([]);

    // 未统计时不拦：照常登记并跳转
    await mark(null);
    expect((await upload(browser, { name: '活动报名', table: 'signups' }, new File(['id\n1\n'], 'a.csv'))).status).toBe(302);
  });
});

/** multipart 提交登记表单，kind 为 upload，带上文件 */
function upload(browser: Client, fields: Record<string, string>, file: File) {
  const body = new FormData();
  for (const [k, v] of Object.entries({ intent: 'register', kind: 'upload', ...fields })) body.set(k, v);
  body.set('file', file);
  return browser.request('/sources', { method: 'POST', body });
}

/** multipart 提交上传预览（intent=preview）：识别编码、分隔符、表头与列类型，不登记 */
function preview(browser: Client, fields: Record<string, string>, file: File) {
  const body = new FormData();
  for (const [k, v] of Object.entries({ intent: 'preview', kind: 'upload', ...fields })) body.set(k, v);
  body.set('file', file);
  return browser.request('/sources', { method: 'POST', body });
}

/** 租户数据湖里的上传根目录 */
const uploadsOf = async (tenantId: string) => `${(await lakeRow(tenantId))!.dataPath}_uploads/`;

/** 进程内 DuckDB 生成登记用的 Parquet / xlsx 样本字节（与 pipeline 的样本同列；xlsx 要先装 excel 扩展，需联网） */
async function sampleBytes(format: 'parquet' | 'xlsx'): Promise<Uint8Array<ArrayBuffer>> {
  const file = format === 'parquet' ? 'metrics.parquet' : 'sales.xlsx';
  const tmp = await mkdtemp(join(tmpdir(), `crm-http-${format}-`));
  try {
    const instance = await DuckDBInstance.create(':memory:');
    const con = await instance.connect();
    if (format === 'xlsx') await con.run('INSTALL excel; LOAD excel;');
    await con.run(format === 'parquet'
      ? `COPY (SELECT 1::BIGINT AS id, '张三' AS name, DATE '2026-10-01' AS d UNION ALL
          SELECT 2::BIGINT, '李四', DATE '2026-10-02') TO '${join(tmp, file)}' (FORMAT parquet)`
      : `COPY (SELECT '甲' AS region, 120.5 AS amount UNION ALL SELECT '乙', 80 AS amount) TO '${join(tmp, file)}' (FORMAT xlsx, HEADER true)`);
    // new Uint8Array(buffer)：拷一份，得到 ArrayBuffer 视角（new File 的 BlobPart 要求）
    const bytes = new Uint8Array(await readFile(join(tmp, file)));
    con.closeSync();
    instance.closeSync();
    return bytes;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** multipart 提交再次上传表单（intent=reupload），带上文件 */
function reupload(browser: Client, id: string, fields: Record<string, string>, file: File) {
  const body = new FormData();
  for (const [k, v] of Object.entries({ intent: 'reupload', ...fields })) body.set(k, v);
  body.set('file', file);
  return browser.request(`/sources/${id}`, { method: 'POST', body });
}

describe('再次上传', () => {
  /** 登记一个上传数据源（2 行、没有主键）并把表选入同步范围、采集完成 */
  async function uploadSource() {
    const { tenantId, browser } = await engineerOf('acme');
    const res = await upload(browser, { name: '活动报名', table: 'signups' }, new File(['no,name\n1,张三\n2,李四\n'], 'signups.csv'));
    const id = sourceIdOf(res);
    expect((await browser.post(`/sources/${id}`, { intent: 'scope', listed: ['signups'], table: ['signups'] })).status).toBe(302);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    return { tenantId, browser, id };
  }

  it('详情页表行出现再次上传表单；没确认业务主键时选增量 400「先确认业务主键」，文件不动、无审计', async () => {
    const { tenantId, browser, id } = await uploadSource();
    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    const stored = async () => readFile(`${await uploadsOf(tenantId)}${source.config.dir}/signups.csv`, 'utf8');
    const before = await stored();

    const detail = await (await browser.get(`/sources/${id}`)).text();
    expect(detail).toContain('name="intent" value="reupload"');
    expect(detail).toContain('name="mode"');

    const res = await reupload(browser, id, { table: 'signups', mode: 'upsert' }, new File(['no,name\n1,张三丰\n'], 'x.csv'));
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain('操作未完成');
    expect(text).toContain('先确认业务主键');
    expect(await stored()).toBe(before);
    // 只有登记那一次上传的审计，再次上传没有记
    expect(await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, 'source.file_uploaded')))).toHaveLength(1);
  });

  it('整表替换 302：覆盖文件、审计 source.file_uploaded 带 mode、入队一次同步；超过租户上传上限 413 且文件不动', async () => {
    const { tenantId, browser, id } = await uploadSource();
    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    const stored = async () => readFile(`${await uploadsOf(tenantId)}${source.config.dir}/signups.csv`, 'utf8');

    // 请求体超过租户上传上限：413，文件与审计都不动
    await setTenantQuota(null, tenantId, { memoryLimitMb: 2048, threads: 2, maxConcurrentTasks: 1, maxUploadMb: 1, storageQuotaMb: 10240 });
    const big = new File(['no,name\n' + '1,zhang\n'.repeat(1024 * 1024)], 'big.csv');
    expect((await reupload(browser, id, { table: 'signups', mode: 'replace' }, big)).status).toBe(413);
    expect(await stored()).toBe('no,name\n1,张三\n2,李四\n');

    await setTenantQuota(null, tenantId, { memoryLimitMb: 2048, threads: 2, maxConcurrentTasks: 1, maxUploadMb: 100, storageQuotaMb: 10240 });
    const changed = 'no,name\n1,张三丰\n';
    expect((await reupload(browser, id, { table: 'signups', mode: 'replace' }, new File([changed], 'x.csv'))).status).toBe(302);
    expect(await stored()).toBe(changed);
    const audits = await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, 'source.file_uploaded'))).orderBy(auditLogs.createdAt);
    expect(audits).toHaveLength(2);
    expect(audits[1].detail).toEqual({ table: 'signups', file: 'x.csv', bytes: new TextEncoder().encode(changed).length, encoding: 'utf-8', mode: 'replace' });
    // 提交后入队一次同步（任务留在排队里，http 测试不派发）
    const [syncTask] = await getDb().select().from(tasks).where(and(eq(tasks.tenantId, tenantId), eq(tasks.kind, 'source.sync'), sql`${tasks.params}->>'sourceId' = ${id}`));
    expect(syncTask).toMatchObject({ status: 'queued' });
  });

  it('再次上传与登记时不同格式 400：文件不动、不入队、不记审计；表单 accept 收 csv / parquet / xlsx', async () => {
    const { tenantId, browser, id } = await uploadSource();
    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    const dir = `${await uploadsOf(tenantId)}${source.config.dir}`;
    const before = await readFile(`${dir}/signups.csv`, 'utf8');
    const uploadAudits = async () => (await getDb().select().from(auditLogs)
      .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.action, 'source.file_uploaded'))).orderBy(auditLogs.createdAt)).length;
    const auditsBefore = await uploadAudits();

    // 详情页表单的文件选择收三种格式（#1647）
    const detail = await (await browser.get(`/sources/${id}`)).text();
    expect(detail).toContain('accept=".csv,.parquet,.xlsx"');

    // CSV 数据源再次上传 .parquet：400、文件不动、没有 .parquet 文件、不记审计、不入队同步
    const res = await reupload(browser, id, { table: 'signups', mode: 'replace' }, new File(['no\n1\n'], 'x.parquet'));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('再次上传要用与登记时相同的格式（.csv）');
    expect(await readFile(`${dir}/signups.csv`, 'utf8')).toBe(before);
    expect(await listLakeFiles(`${dir}/`)).toEqual([{ path: 'signups.csv', size: expect.any(Number) }]);
    expect(await uploadAudits()).toBe(auditsBefore);
    expect(await getDb().select().from(tasks).where(and(eq(tasks.tenantId, tenantId), eq(tasks.kind, 'source.sync'), sql`${tasks.params}->>'sourceId' = ${id}`))).toEqual([]);
  });
});

describe('测试连接与轮换凭据', () => {
  it('测试连接列出表数；源端改密码后测试失败，填入新密码保存即恢复，审计记下轮换', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const input = await pgSourceInput(READER);
    const id = sourceIdOf(await register(browser, input));

    const ok = await browser.post(`/sources/${id}`, { intent: 'test' });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('连接正常：4 张表，账号只读');

    await grantOnSource(`ALTER ROLE ${READER.user} PASSWORD 'rotated-pass'`);
    const broken = await browser.post(`/sources/${id}`, { intent: 'test' });
    expect(broken.status).toBe(400);
    expect(await broken.text()).toContain('无法连接数据源');

    // 凭据留空表示沿用：原密码已失效，保存被拒绝
    const { password: _, ...withoutPassword } = input;
    expect((await browser.post(`/sources/${id}`, { intent: 'update', ...withoutPassword })).status).toBe(400);
    const saved = await browser.post(`/sources/${id}`, { intent: 'update', ...withoutPassword, password: 'rotated-pass' });
    expect(saved.status).toBe(302);
    expect(await (await browser.post(`/sources/${id}`, { intent: 'test' })).text()).toContain('连接正常');
    expect(await pageAndData(browser, `/sources/${id}`)).not.toContain('rotated-pass');

    await memberOf(tenantId, 'admin@acme.com', 'admin');
    const audit = await (await (await loginAs(app, 'admin@acme.com')).get('/audit')).text();
    expect(audit).toContain('登记数据源');
    expect(audit).toContain('「电商库」（PostgreSQL），4 张表');
    expect(audit).toContain('「电商库」，轮换凭据');
  });

  it('修改后的账号可写时拒绝保存，原有配置不变', async () => {
    const { browser } = await engineerOf('acme');
    const input = await pgSourceInput(READER);
    const id = sourceIdOf(await register(browser, input));
    const res = await browser.post(`/sources/${id}`, { intent: 'update', ...input, ...WRITER });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('对数据源可写');
    const detail = await (await browser.get(`/sources/${id}`)).text();
    expect(detail).toContain(READER.user);
    expect(detail).not.toContain(WRITER.user);
  });
});

describe('列统计与水位线', () => {
  it('采集完成后展示每张表的列统计、同步方式与频率：没有水位线的表全量比对，大表每天一次；确认水位线后按增量同步', async () => {
    const { browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER));

    const html = await (await browser.get(`/sources/${id}`)).text();
    expect(html).toContain('data-profile-status="succeeded"');
    expect(html).toMatch(/data-table="events"[^>]*data-sync-mode="full_compare"/);
    expect(html).not.toContain('未上线');
    expect(html).toMatch(/data-table="events"[\s\S]*?全量比对[\s\S]*?行数达到 1,000（大表）：每天全量比对一次/);
    expect(html).toMatch(/data-table="regions"[^>]*data-sync-mode="full_compare"[\s\S]*?每小时全量比对一次/);
    expect(html).toMatch(/data-table="customers"[^>]*data-sync-mode="needs_confirmation"/);
    expect(html).toMatch(/data-column="email"[\s\S]*?25(\.0)?%[\s\S]*?邮箱 100%/);
    expect(html).toMatch(/data-column="status"[\s\S]*?data-top[^>]*>paid（50），refunded（50）/);

    const res = await browser.post(`/sources/${id}`, { intent: 'confirm-watermark', table: 'customers', column: 'updated_at' });
    expect(res.status).toBe(302);
    const after = await (await browser.get(`/sources/${id}`)).text();
    expect(after).toMatch(/data-table="customers"[^>]*data-sync-mode="watermark"/);
    expect(after).toContain('按 updated_at 每小时增量同步');
  });

  it('展示各表的主键；没有主键的表说明按整行比对，成员可以声明多列业务主键（标出样本中唯一的列），全表检查不唯一时声明不生效', async () => {
    const { browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER));

    const html = await (await browser.get(`/sources/${id}`)).text();
    expect(html).toMatch(/data-table="customers"[\s\S]*?主键：customer_id/);
    expect(html).toMatch(/data-table="regions"[\s\S]*?data-no-key[^>]*>没有主键：按整行比对[\s\S]*?data-key-column="code"[\s\S]*?data-key-candidate="code"[\s\S]*?data-key-column="name"/);
    expect(html).toMatch(/data-table="events"[\s\S]*?data-no-key/);

    const res = await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'regions', column: ['code', 'name'] });
    expect(res.status).toBe(302);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    expect(await (await browser.get(`/sources/${id}`)).text()).toMatch(/data-declared-key="code,name"[\s\S]*?已确认（de@acme.com）/);
    const duplicated = await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'events', column: ['event_type'] });
    expect(duplicated.status).toBe(302);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    expect((await (await browser.get(`/sources/${id}`)).text()).match(/data-declared-key="[^"]*"/g)).toEqual(['data-declared-key="code,name"']);
    const rejected = await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'customers', column: 'email' });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('已有主键 customer_id');
  });

  it('声明业务主键后显示全表检查的进度，检查期间原有声明照旧生效；不通过时列出重复键与空值行数，任务页显示同样的结果', async () => {
    const { browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER));
    const page = async () => (await browser.get(`/sources/${id}`)).text();

    await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'regions', column: 'code' });
    expect(await page()).toMatch(/data-table="regions"[\s\S]*?data-no-key[\s\S]*?data-keycheck-status="running"[^>]*>正在全表检查新声明：code/);
    const again = await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'regions', column: 'name' });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('regions 已有一次业务主键检查在排队或运行中');
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    expect(await page()).not.toContain('data-keycheck-status=');

    await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'regions', column: 'name' });
    expect(await page()).toMatch(/data-declared-key="code"[\s\S]*?data-keycheck-status="running"[^>]*>正在全表检查新声明：name/);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    expect(await page()).toContain('data-declared-key="name"');

    await browser.post(`/sources/${id}`, { intent: 'confirm-key', table: 'events', column: 'customer_id' });
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    expect(await page()).toMatch(new RegExp([
      'data-table="events"[\\s\\S]*?data-no-key',
      'data-keycheck-status="failed"[^>]*>新声明 customer_id 未通过全表检查',
      'data-keycheck-null-rows[^>]*>空值 0 行',
      'data-keycheck-duplicate[^>]*>customer_id=1 出现 38 次',
    ].join('[\\s\\S]*?')));

    const tasksPage = await (await browser.get('/tasks')).text();
    expect(tasksPage).toMatch(/data-task-kind="source.keycheck"[\s\S]*?data-keycheck-result="events"[^>]*>events 的业务主键 customer_id：(?:<[^>]+>)*不通过[\s\S]*?空值 0 行[\s\S]*?customer_id=1 出现 38 次[\s\S]*?运行配额/);
    expect(tasksPage).toMatch(/data-keycheck-result="regions"[^>]*>regions 的业务主键 name：(?:<[^>]+>)*通过/);
  });

  it('账号读不了某些表时：测试连接与数据源页都列出这些表，采集跳过它们；一张都读不了时拒绝登记并给出授权语句', async () => {
    const { browser } = await engineerOf('acme');
    const input = await pgSourceInput(READER);
    await grantOnSource(`REVOKE SELECT ON shop.events FROM ${READER.user}`);
    const id = sourceIdOf(await register(browser, input));

    const tested = await (await browser.post(`/sources/${id}`, { intent: 'test' })).text();
    expect(tested).toContain('连接正常：3 张表，账号只读；1 张表没有读权限，不能选入同步范围：events');
    const refused = await saveScope(browser, id, PG_TABLES);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('账号没有表 events 的读权限');
    expect((await saveScope(browser, id, ['customers', 'orders', 'regions'])).status).toBe(302);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    const html = await (await browser.get(`/sources/${id}`)).text();
    expect(html).toContain('data-profile-status="succeeded"');
    expect(html).toContain('不能选入同步范围：events');
    expect(html).not.toContain('data-table="events"');
    expect(html).toMatch(/data-lake-coverage[^>]*>[\s\S]*?已进湖 0 张，未进湖 3 张[\s\S]*?账号没有读权限 1 张/);

    await grantOnSource(`REVOKE USAGE ON SCHEMA shop FROM ${READER.user}`);
    const rejected = await register(browser, { ...input, name: '电商库 2' });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain(`GRANT USAGE ON SCHEMA shop TO ${READER.user}`);
  });
});

describe('同步', () => {
  it('数据工程师手动触发同步；数据源页显示每张表的同步历史（批次、行数、耗时、水位线）；分析师只能查看', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER));

    const before = await (await browser.get(`/sources/${id}`)).text();
    expect(before).toMatch(/data-lake-coverage[^>]*>[\s\S]*?已进湖 0 张，未进湖 4 张/);
    expect(before).toMatch(/data-table="customers"[\s\S]*?data-in-lake="false"[^>]*>未进湖：待确认水位线/);
    expect(before).toMatch(/data-table="events"[\s\S]*?data-in-lake="false"[^>]*>未进湖：等待首次同步/);

    await browser.post(`/sources/${id}`, { intent: 'confirm-watermark', table: 'customers', column: 'updated_at' });
    expect((await browser.post(`/sources/${id}`, { intent: 'sync' })).status).toBe(302);
    expect(await (await browser.get(`/sources/${id}`)).text()).toContain('data-sync-status="queued"');
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();

    const html = await (await browser.get(`/sources/${id}`)).text();
    expect(html).toContain('data-sync-status="succeeded"');
    expect(html).toMatch(/data-sync-table="customers"[\s\S]*?data-batch="1"[\s\S]*?全表读取[\s\S]*?40[\s\S]*?ms[\s\S]*?2024-06-02 16:00:00/);
    // 没有水位线的表同一次同步里全量比对
    expect(html).toMatch(/data-sync-table="events"[\s\S]*?data-batch-mode="compare"[\s\S]*?全量比对[\s\S]*?1,500（新增 1,500[\s\S]*?没有水位线/);
    // 进湖情况：只有同步成功过的表算进湖，其余的说明原因
    expect(html).toMatch(/data-lake-coverage[^>]*>[\s\S]*?已进湖 3 张，未进湖 1 张：orders（待确认水位线）/);
    expect(html).toMatch(/data-table="customers"[\s\S]*?data-in-lake="true"[^>]*>已进湖/);
    expect(html).toMatch(/data-table="events"[\s\S]*?data-in-lake="true"[^>]*>已进湖/);

    await memberOf(tenantId, 'an@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an@acme.com');
    const seen = await (await analyst.get(`/sources/${id}`)).text();
    expect(seen).toContain('data-batch="1"');
    expect(seen).not.toContain('name="intent" value="sync"');
    expect((await analyst.post(`/sources/${id}`, { intent: 'sync' })).status).toBe(403);
  });

  it('源表结构变了之后，同步历史在那个批次下标出删除、改类型（红色）与新增的列；第一次同步不标', async () => {
    const { browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER));
    await browser.post(`/sources/${id}`, { intent: 'confirm-watermark', table: 'customers', column: 'updated_at' });
    await browser.post(`/sources/${id}`, { intent: 'sync' });
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    expect(await (await browser.get(`/sources/${id}`)).text()).not.toContain('data-schema-change');

    await grantOnSource(`
      ALTER TABLE shop.customers ADD COLUMN level text;
      ALTER TABLE shop.customers DROP COLUMN name;
      ALTER TABLE shop.customers ALTER COLUMN customer_id TYPE bigint;`);
    await browser.post(`/sources/${id}`, { intent: 'sync' });
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    const html = await (await browser.get(`/sources/${id}`)).text();
    const customers = html.slice(html.indexOf('data-sync-table="customers"'), html.indexOf('data-batch="1"', html.indexOf('data-sync-table="customers"')));
    expect(customers).toMatch(/data-batch="2"[\s\S]*?data-schema-change[\s\S]*?data-schema-removed[^>]*text-red-600[\s\S]*?name/);
    expect(customers).toMatch(/data-schema-type-changed[^>]*text-red-600[\s\S]*?customer_id（INTEGER → BIGINT，放宽）/);
    expect(customers).toMatch(/data-schema-added[\s\S]*?level/);
    expect(html.match(/data-schema-change/g)).toHaveLength(1);
  });
});

describe('同步范围', () => {
  it('登记后列出表与估算行数、都不在范围内；按表勾选保存后只采集选中的表，取消勾选即移出；分析师只能查看；修改记入审计', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const id = sourceIdOf(await register(browser, await pgSourceInput(READER)));
    const listed = await (await browser.get(`/sources/${id}`)).text();
    for (const name of PG_TABLES) expect(listed).toMatch(new RegExp(`data-listed="${name}"[^>]*data-in-scope="false"[\\s\\S]*?data-new`));
    expect(listed).toContain('保存同步范围');
    expect(listed).toMatch(/data-lake-coverage[^>]*>[\s\S]*?已进湖 0 张，未进湖 0 张；不在同步范围 4 张/);

    expect((await saveScope(browser, id, ['customers', 'regions'])).status).toBe(302);
    const selected = await (await browser.get(`/sources/${id}`)).text();
    expect(selected).toContain('data-profile-status="queued"');
    expect(selected).toMatch(/data-listed="customers"[^>]*data-in-scope="true"[\s\S]*?已选入（de@acme.com/);
    expect(selected).toMatch(/data-listed="events"[^>]*data-in-scope="false"/);
    expect(selected).not.toContain('张新表未选');
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    const profiled = await (await browser.get(`/sources/${id}`)).text();
    expect(profiled).toContain('data-table="customers"');
    expect(profiled).not.toContain('data-table="events"');
    // 范围内、有水位线候选未确认的表标为待确认水位线
    expect(profiled).toMatch(/data-lake-coverage[^>]*>[\s\S]*?未进湖 2 张：customers（待确认水位线）、regions（等待首次同步）；不在同步范围 2 张/);

    expect((await saveScope(browser, id, ['customers'])).status).toBe(302);
    expect(await (await browser.get(`/sources/${id}`)).text()).toMatch(/data-listed="regions"[^>]*data-in-scope="false"/);

    await memberOf(tenantId, 'an@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an@acme.com');
    const seen = await (await analyst.get(`/sources/${id}`)).text();
    expect(seen).toMatch(/data-listed="customers"[^>]*data-in-scope="true"/);
    expect(seen).not.toContain('保存同步范围');
    expect((await saveScope(analyst, id, PG_TABLES)).status).toBe(403);

    await memberOf(tenantId, 'admin@acme.com', 'admin');
    const audit = await (await (await loginAs(app, 'admin@acme.com')).get('/audit')).text();
    expect(audit).toContain('修改同步范围');
    expect(audit).toContain('「电商库」，选入 customers、regions');
    expect(audit).toContain('「电商库」，移出 regions');
  });

  it('源端删掉范围内的表后重新列出：页面标为源端已不存在；新出现的表提示未选', async () => {
    const { browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER), ['regions', 'orders']);
    await grantOnSource(`DROP TABLE shop.regions; CREATE TABLE shop.coupons (code text PRIMARY KEY); GRANT SELECT ON shop.coupons TO ${READER.user};`);
    expect((await browser.post(`/sources/${id}`, { intent: 'refresh' })).status).toBe(302);
    const html = await (await browser.get(`/sources/${id}`)).text();
    expect(html).toMatch(/data-listed="regions"[^>]*data-in-scope="true"[\s\S]*?data-gone[^>]*>源端已不存在/);
    expect(html).toMatch(/data-lake-coverage[^>]*>[\s\S]*?regions（源端已删除）/);
    expect(html).toContain('有 1 张新表未选');
    expect(html).toMatch(/data-listed="coupons"[^>]*data-in-scope="false"[\s\S]*?data-new/);
  });
});

describe('映射的列差异', () => {
  const ORDERS = `model: 1
entity: order
table: orders
fields:
  order_id: string(order_id)
  amount: amount
  status: { expr: status, dictionary: { paid: paid, refunded: refunded } }
`;
  /** 源表清单里某张表的行（到列统计行之前） */
  const tableRow = (html: string, table: string) => html.match(new RegExp(`<tr[^>]*data-table="${table}"[\\s\\S]*?</tr>`))![0];

  it('源表新增列、映射引用的列在源端被删除并重新采集后：表行标出新列未映射与源端已删除并链接到映射；新列忽略后不再标出，没有差异的表不标', async () => {
    const tenantId = await newTenant('acme');
    const author = await memberOf(tenantId, 'de@acme.com');
    const { id: sourceId } = await registerSource(author, await pgSourceInput(READER));
    await selectAllTables(author, sourceId);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    const mappingId = await publish(author, await memberOf(tenantId, 'de2@acme.com'), sourceId, ORDERS);
    const browser = await loginAs(app, 'de@acme.com');
    expect(await (await browser.get(`/sources/${sourceId}`)).text()).not.toContain('data-drift-');

    await grantOnSource(`ALTER TABLE shop.orders ADD COLUMN channel text, ADD COLUMN coupon text; ALTER TABLE shop.orders DROP COLUMN amount;`);
    await relistSource(author, sourceId);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();

    const html = await (await browser.get(`/sources/${sourceId}`)).text();
    const orders = tableRow(html, 'orders');
    expect(orders).toMatch(new RegExp(`href="/mappings/${mappingId}"[^>]*>[\\s\\S]*?data-drift-new="channel,coupon"[^>]*>order：2 个新列未映射`));
    expect(orders).toMatch(new RegExp(`href="/mappings/${mappingId}"[^>]*>[\\s\\S]*?data-drift-missing="amount"[^>]*>order：源端已删除 1 列`));
    expect(tableRow(html, 'customers')).not.toContain('data-drift-');

    await ignoreColumn(author, mappingId, 'channel');
    await ignoreColumn(author, mappingId, 'coupon');
    const ignored = tableRow(await (await browser.get(`/sources/${sourceId}`)).text(), 'orders');
    expect(ignored).not.toContain('data-drift-new');
    expect(ignored).toContain('data-drift-missing="amount"');
  });
});

describe('源端注释', () => {
  it('重新列出表后：概览页有「源端注释」区块，按表分组列出表注释与列注释（原文、版本、采集时间），带锚点；还没有注释时显示空状态；查看者打不开页面', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const author = await memberOf(tenantId, 'de@acme.com');
    const id = sourceIdOf(await register(browser, await pgSourceInput(READER)));
    // 登记时源库还没有任何注释：先看到空状态
    const empty = await (await browser.get(`/sources/${id}`)).text();
    expect(empty).toContain('源端注释');
    expect(empty).toContain('还没有采集到源端注释');

    await grantOnSource(`
      COMMENT ON TABLE shop.customers IS '消费者主档';
      COMMENT ON COLUMN shop.customers.city IS '客户常驻城市';
      COMMENT ON COLUMN shop.customers.email IS '登录邮箱';`);
    await relistSource(author, id);

    const html = await (await browser.get(`/sources/${id}`)).text();
    expect(html).not.toContain('还没有采集到源端注释');
    expect(html).toContain('消费者主档');
    expect(html).toContain('客户常驻城市');
    expect(html).toContain('（表注释）');
    expect(html).toContain('v1');
    // 组与列都有锚点（写原文），表注释行不带列锚点
    expect(html).toContain('id="comment-shop.customers"');
    expect(html).toContain('id="comment-shop.customers.city"');
    expect(html).toContain('id="comment-shop.customers.email"');

    // 源端删掉注释、原文变了：重新列出后删掉的不列出，变了的是 v2
    await grantOnSource(`COMMENT ON COLUMN shop.customers.email IS NULL; COMMENT ON COLUMN shop.customers.city IS '常驻城市';`);
    await relistSource(author, id);
    const changed = await (await browser.get(`/sources/${id}`)).text();
    expect(changed).toContain('常驻城市');
    expect(changed).toContain('v2');
    expect(changed).not.toContain('登录邮箱');
    expect(changed).not.toContain('id="comment-shop.customers.email"');

    await memberOf(tenantId, 'viewer@acme.com', 'viewer');
    const viewer = await loginAs(app, 'viewer@acme.com');
    expect((await viewer.get(`/sources/${id}`)).status).toBe(403);
  });
});

describe('湖中数据', () => {
  it('数据工程师触发核对；「湖中数据」标签页每表一行显示覆盖、位置与四项状态，汇总计入未进湖的表；有差异时可立即主键比对，列表标出有差异的数据源', async () => {
    const { tenantId, browser } = await engineerOf('acme');
    const id = await registerAndSelect(browser, await pgSourceInput(READER), ['customers', 'orders', 'regions']);
    await browser.post(`/sources/${id}`, { intent: 'confirm-watermark', table: 'orders', column: 'order_id' });
    await browser.post(`/sources/${id}`, { intent: 'sync' });
    await drain();

    const lake = `/sources/${id}?tab=lake`;
    expect(await (await browser.get(lake)).text()).toContain('data-verify-status="none"');
    // 没有成功核对记录（没核对过、核对失败、排队中）的数据源是「未核对」，不计入「核对一致」
    /** 列表页上该数据源卡片从开头到核对状态 <span> 结束的一段 */
    const card = (html: string) => html.match(new RegExp(`data-source-id="${id}"[\\s\\S]*?data-verify-state="(\\w+)"[^>]*>[\\s\\S]*?</span>`))![0];
    const consistent = (html: string) => Number(html.match(/核对一致<\/div><div[^>]*>(\d+)</)![1]);
    let list = await (await browser.get('/sources')).text();
    expect(card(list)).toMatch(/data-verify-state="none"[\s\S]*?未核对/);
    expect(consistent(list)).toBe(0);
    await getDb().insert(tasks).values({ tenantId, kind: 'source.verify', params: { sourceId: id }, status: 'failed', error: 'x' });
    expect(card(await (await browser.get('/sources')).text())).toContain('data-verify-state="none"');
    const triggered = await browser.post(lake, { intent: 'verify' });
    expect(triggered.status).toBe(302);
    expect(triggered.headers.get('Location')).toBe(lake);
    expect(await (await browser.get(lake)).text()).toContain('data-verify-status="queued"');
    expect(card(await (await browser.get('/sources')).text())).toContain('data-verify-state="none"');
    await drain();

    const html = await (await browser.get(lake)).text();
    expect(html).toContain('data-verify-status="succeeded"');
    expect(html).toMatch(/data-verify-summary[^>]*>源端 4 张表：已进湖 2 张，未进湖 2 张（不在同步范围 1 张、待确认水位线 1 张）；有差异 0 张/);
    expect(html).toMatch(/data-verify-table="orders"[^>]*data-coverage="in_lake"[\s\S]*?bronze_[0-9a-f]{32}\.orders[\s\S]*?data-check="files" data-ok="true"[\s\S]*?data-check="structure" data-ok="true"[\s\S]*?data-check="data" data-ok="true"/);
    expect(html).toMatch(/data-verify-table="events"[^>]*data-coverage="out_of_scope"[\s\S]*?不在同步范围[\s\S]*?1,500/);
    expect(html).toMatch(/data-verify-table="customers"[^>]*data-coverage="needs_watermark"/);
    expect(html).not.toContain('name="intent" value="reconcile"');
    list = await (await browser.get('/sources')).text();
    expect(list).not.toContain('data-verify-differences');
    expect(card(list)).toMatch(/data-verify-state="ok"[\s\S]*?一致/);
    expect(consistent(list)).toBe(1);

    await grantOnSource('DELETE FROM shop.orders WHERE order_id = 3');
    await browser.post(lake, { intent: 'verify' });
    await drain();
    const diff = await (await browser.get(lake)).text();
    expect(diff).toMatch(/data-verify-table="orders"[^>]*data-verify-ok="false"[\s\S]*?湖中多出（源端已删）1 个：3[\s\S]*?data-check="data" data-ok="false"[^>]*>湖中多出 1</);
    expect(diff).toContain('name="intent" value="reconcile"');
    list = await (await browser.get('/sources')).text();
    expect(card(list)).toMatch(/data-verify-state="diff"[^>]*data-verify-differences="1"/);
    expect(consistent(list)).toBe(0);
    // 最近一次核对失败时仍取最近一次成功核对的结果
    await getDb().insert(tasks).values({ tenantId, kind: 'source.verify', params: { sourceId: id }, status: 'failed', error: 'x' });
    expect(card(await (await browser.get('/sources')).text())).toContain('data-verify-state="diff"');

    await memberOf(tenantId, 'an@acme.com', 'analyst');
    const analyst = await loginAs(app, 'an@acme.com');
    const seen = await (await analyst.get(lake)).text();
    expect(seen).toContain('data-verify-table="orders"');
    expect(seen).not.toContain('name="intent" value="verify"');
    expect(seen).not.toContain('name="intent" value="reconcile"');
    expect((await analyst.post(lake, { intent: 'verify' })).status).toBe(403);
    expect((await analyst.post(lake, { intent: 'reconcile' })).status).toBe(403);
    await memberOf(tenantId, 'viewer@acme.com', 'viewer');
    expect((await (await loginAs(app, 'viewer@acme.com')).get(lake)).status).toBe(403);

    expect((await browser.post(lake, { intent: 'reconcile' })).headers.get('Location')).toBe(lake);
    // 主键比对在排队时不能再核对
    const busy = await browser.post(lake, { intent: 'verify' });
    expect(busy.status).toBe(400);
    expect(await busy.text()).toContain('已有一次同步在排队或运行中');
    await drain();
    await browser.post(lake, { intent: 'verify' });
    await drain();
    expect(await (await browser.get(lake)).text()).toMatch(/有差异 0 张/);
    expect(await (await browser.get('/sources')).text()).not.toContain('data-verify-differences');
  });
});

describe('删除数据源', () => {
  const ORDERS = `model: 1
entity: order
table: orders
fields:
  order_id: string(order_id)
  amount: amount
`;

  it('有已发布没停用的映射时按钮禁用、旁边列出原因，提交得到 400；可以删除时删除后跳到 /sources、列表里没有它；分析师看不到按钮、提交得到 403', async () => {
    const tenantId = await newTenant('acme');
    const author = await memberOf(tenantId, 'de@acme.com');
    const { id: blocked } = await registerSource(author, await pgSourceInput(READER));
    await selectAllTables(author, blocked);
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    await publish(author, await memberOf(tenantId, 'de2@acme.com'), blocked, ORDERS);
    const { id } = await registerSource(author, await pgSourceInput(READER, '旧电商库'));
    await createDispatcher({ maxWorkers: 2 }).runUntilIdle();
    await memberOf(tenantId, 'an@acme.com', 'analyst');
    const browser = await loginAs(app, 'de@acme.com');

    const blockedPage = await (await browser.get(`/sources/${blocked}`)).text();
    expect(blockedPage).toMatch(/<button[^>]*disabled=""[^>]*>.*?删除数据源<\/button>/);
    expect(blockedPage).not.toContain('name="intent" value="delete"');
    expect(blockedPage).toMatch(/data-delete-blockers[\s\S]*?有已发布且没停用的映射：orders → order，先停用它们/);
    const refused = await browser.post(`/sources/${blocked}`, { intent: 'delete' });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('不能删除数据源「电商库」');

    const analyst = await loginAs(app, 'an@acme.com');
    const analystPage = await (await analyst.get(`/sources/${id}`)).text();
    expect(analystPage).not.toContain('删除数据源');
    expect((await analyst.post(`/sources/${id}`, { intent: 'delete' })).status).toBe(403);

    const page = await (await browser.get(`/sources/${id}`)).text();
    expect(page).toContain('name="intent" value="delete"');
    expect(page).not.toContain('data-delete-blockers');
    const res = await browser.post(`/sources/${id}`, { intent: 'delete' });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/sources');
    const list = await (await browser.get('/sources')).text();
    expect(list).not.toContain('旧电商库');
    expect(list).toContain('电商库');
    expect((await browser.get(`/sources/${id}`)).status).toBe(404);
  });
});
