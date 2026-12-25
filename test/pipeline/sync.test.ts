// 同步的流水线接缝：确认水位线（没有水位线的表全量比对）→ 手动触发或按周期入队同步任务 → 调度器派发 → 变更批次追加到原始层 → 查看每张表的同步历史
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { MongoClient } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { auditLogs, sourceTables, tenants } from '../../app/.server/db/schema';
import { lakeRow, lakeSpecOf } from '../../app/.server/lake';
import { openTenantLake } from '../../app/.server/pipeline/lake-engine';
import { bronzeSchema } from '../../app/.server/pipeline/sync-engine';
import { enqueueDueSyncs, getSyncStatus, reuploadTable, syncSource } from '../../app/.server/source-sync';
import { verifySource } from '../../app/.server/source-verify';
import { getKeyChecks } from '../../app/.server/source-key-check';
import { confirmKey, confirmSoftDelete, confirmWatermark, getSource, registerSource, SourceError } from '../../app/.server/sources';
import { listAuditLogs } from '../../app/.server/audit';
import { getTask, listTasks } from '../../app/.server/tasks';
import { storeUpload } from '../../app/.server/uploads';
import { resetDb } from '../http/harness';
import { drain, memberOf, newTenant, selectAllTables } from './fixtures';
import { DuckDBInstance } from '@duckdb/node-api';
import { drainUntilSucceeded, duckdbSourceFile, grantOnSource, MONGO_USERS, pgSourceInput, READER, s3SourceFiles, seedMongoSource, seedMysqlSource } from './source-fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

/** 声明业务主键并等全表检查结束，返回这张表最近一次检查的结果 */
async function declareKey(engineer: Parameters<typeof getSource>[0], id: string, table: string, columns: string[]) {
  await confirmKey(engineer, id, table, columns);
  await drain();
  return (await getKeyChecks(engineer, id)).get(table)!;
}
const keyOf = async (engineer: Parameters<typeof getSource>[0], id: string, table: string) =>
  (await getSource(engineer, id)).tables.find(t => t.name === table)!.key;

/** 读取本租户数据湖里某个数据源某张表的原始层（按批次与主键排序）；时间按 UTC 显示 */
async function bronze(tenantId: string, sourceId: string, table: string, orderBy: string) {
  const session = await openTenantLake(lakeSpecOf((await lakeRow(tenantId))!), { memoryLimitMb: 256, threads: 1 });
  try {
    const reader = await session.con.runAndReadAll(`SELECT * REPLACE (_batch::INT AS _batch, _commit_ts::VARCHAR AS _commit_ts, _synced_at::VARCHAR AS _synced_at)
      FROM "${bronzeSchema(sourceId)}"."${table}" ORDER BY _batch, ${orderBy}`);
    return reader.getRowObjectsJson() as Record<string, unknown>[];
  } finally {
    session.close();
  }
}

/** 登记 PostgreSQL 数据源、采集，并确认 customers 按更新时间、orders 按自增主键同步。prepare 在登记前对源库执行 */
async function pgSourceWithWatermarks(prepare?: string) {
  const acme = await newTenant('acme');
  const engineer = await memberOf(acme, 'de@acme.com');
  const input = await pgSourceInput(READER);
  if (prepare) await grantOnSource(prepare);
  const { id } = await registerSource(engineer, input);
  await selectAllTables(engineer, id);
  await drain();
  await confirmWatermark(engineer, id, 'customers', 'updated_at');
  await confirmWatermark(engineer, id, 'orders', 'order_id');
  return { acme, engineer, id };
}

const historyOf = async (engineer: Parameters<typeof getSource>[0], id: string, table: string) =>
  (await getSyncStatus(engineer, id)).history[table] ?? [];

/**
 * 上传数据源：登记 3 行（no 唯一、无水位线）→ 选表采集 → 确认业务主键 no → 同步一次（批次 1）。
 * 返回 stored()：读当前湖里的上传文件内容
 */
async function uploadSourceWithKey() {
  const acme = await newTenant('acme');
  const engineer = await memberOf(acme, 'de@acme.com');
  const dir = randomUUID();
  await storeUpload(acme, dir, 'signups', 'no,name\n1,张三\n2,李四\n3,王五\n');
  const { id } = await registerSource(engineer, { kind: 'upload', name: '活动报名', dir, table: 'signups' });
  await selectAllTables(engineer, id);
  await drain();
  expect((await declareKey(engineer, id, 'signups', ['no'])).result).toMatchObject({ ok: true });
  await sync(engineer, id);
  const stored = async () => readFile(`${(await lakeRow(acme))!.dataPath}_uploads/${dir}/signups.csv`, 'utf8');
  return { acme, engineer, id, stored };
}

/** 在 fn 执行期间设置环境变量（调度器派发的工作进程继承它） */
async function withEnv(vars: Record<string, string>, fn: () => Promise<void>) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const sync = async (engineer: Parameters<typeof getSource>[0], id: string) => { await syncSource(engineer, id); await drain(); };

describe('水位线增量同步到原始层', () => {
  it('首次同步为全量；之后按水位线增量，源端的新增与更新都以变更批次追加到原始层', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks();
    await syncSource(engineer, id);
    await drain();

    const first = await bronze(acme, id, 'customers', 'customer_id');
    expect(first).toHaveLength(40);
    expect(new Set(first.map(r => `${r._op}/${r._batch}`))).toEqual(new Set(['insert/1']));
    // 更新时间水位线：源端提交时间取自该字段
    expect(first[0]).toMatchObject({ customer_id: 1, name: '消费者1', _commit_ts: '2024-06-01 01:00:00+00' });
    expect(await bronze(acme, id, 'orders', 'order_id')).toHaveLength(100);
    // 没有水位线字段的表同一次同步里全量比对
    expect(await historyOf(engineer, id, 'regions')).toMatchObject([{ batch: 1, mode: 'compare', rows: 2 }]);

    await grantOnSource(`
      INSERT INTO shop.customers (name, email, phone, city, created_at, updated_at)
        VALUES ('新客', 'new@example.com', '13900000041', '杭州', '2024-07-01', '2024-07-01 09:00:00');
      UPDATE shop.customers SET city = '成都', updated_at = '2024-07-01 10:00:00' WHERE customer_id = 5;
      INSERT INTO shop.orders (customer_id, amount, status, created_at) VALUES (5, 99, 'paid', '2024-07-01'), (41, 5, 'paid', '2024-07-01');`);
    await syncSource(engineer, id);
    await drain();

    const customers = await bronze(acme, id, 'customers', 'customer_id');
    const second = customers.filter(r => r._batch === 2);
    expect(second.map(r => [r.customer_id, r._op, r.city])).toEqual([[5, 'update', '成都'], [41, 'insert', '杭州']]);
    // 历史批次保留：按批次回放、每个主键取最后一版即为源表当前状态
    expect(customers.filter(r => r.customer_id === 5).map(r => [r._batch, r.city])).toEqual([[1, '上海'], [2, '成都']]);
    const orders = (await bronze(acme, id, 'orders', 'order_id')).filter(r => r._batch === 2);
    expect(orders.map(r => [r.order_id, r._op])).toEqual([['101', 'insert'], ['102', 'insert']]);

    const history = await historyOf(engineer, id, 'customers');
    expect(history.map(({ table: _t, taskId: _id, startedAt: _s, durationMs: _d, ...h }) => h)).toMatchObject([
      { batch: 2, mode: 'incremental', rows: 2, inserted: 1, updated: 1 },
      { batch: 1, mode: 'full', rows: 40, inserted: 40, updated: 0 },
    ]);
    expect(history[1]).toMatchObject({ watermarkColumn: 'updated_at', watermarkFrom: null, watermarkTo: '2024-06-02 16:00:00' });
    expect(history[0]).toMatchObject({ watermarkFrom: '2024-06-02 16:00:00', watermarkTo: '2024-07-01 10:00:00' });
    expect(history[0].durationMs).toBeGreaterThanOrEqual(0);
    expect((await historyOf(engineer, id, 'orders'))[0]).toMatchObject({ batch: 2, rows: 2, watermarkFrom: '100', watermarkTo: '102' });
  });

  it('没有变化时产出空批次，水位线不变；与水位线相同时刻后到的行不会漏，已同步的不会重复', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks();
    await syncSource(engineer, id);
    await drain();
    await syncSource(engineer, id);
    await drain();
    expect((await historyOf(engineer, id, 'customers'))[0]).toMatchObject({
      batch: 2, rows: 0, watermarkFrom: '2024-06-02 16:00:00', watermarkTo: '2024-06-02 16:00:00',
    });

    await grantOnSource(`INSERT INTO shop.customers (name, created_at, updated_at) VALUES ('同一时刻', '2024-06-02', '2024-06-02 16:00:00')`);
    await syncSource(engineer, id);
    await drain();
    const third = (await bronze(acme, id, 'customers', 'customer_id')).filter(r => r._batch === 3);
    expect(third.map(r => [r.customer_id, r._op])).toEqual([[41, 'insert']]);
  });

  it('从水位线往回多读一个回看窗口：长事务晚提交的行、晚提交的小自增主键不会漏，回看范围内没变的行不重复写入', async () => {
    // 95 号订单“分配在前、提交在后”：首次同步时源端还没有它
    const { acme, engineer, id } = await pgSourceWithWatermarks('DELETE FROM shop.orders WHERE order_id = 95');
    await sync(engineer, id);
    await grantOnSource(`
      INSERT INTO shop.customers (name, created_at, updated_at) VALUES ('晚提交', '2024-06-02', '2024-06-02 15:50:00');
      INSERT INTO shop.orders (order_id, customer_id, amount, status, created_at) OVERRIDING SYSTEM VALUE VALUES (95, 1, 1, 'paid', '2024-05-01');`);
    await sync(engineer, id);

    const customers = (await bronze(acme, id, 'customers', 'customer_id')).filter(r => r._batch === 2);
    expect(customers.map(r => [r.name, r._op])).toEqual([['晚提交', 'insert']]);
    expect((await historyOf(engineer, id, 'customers'))[0]).toMatchObject({
      batch: 2, mode: 'incremental', rows: 1, watermarkFrom: '2024-06-02 16:00:00', readFrom: '2024-06-02 15:45:00', watermarkTo: '2024-06-02 16:00:00',
    });
    const orders = (await bronze(acme, id, 'orders', 'order_id')).filter(r => r._batch === 2);
    expect(orders.map(r => [r.order_id, r._op])).toEqual([['95', 'insert']]);
    expect((await historyOf(engineer, id, 'orders'))[0]).toMatchObject({ rows: 1, watermarkFrom: '100', readFrom: '0', watermarkTo: '100' });
  });

  it('到了比对周期时比对主键全集：源端删除的主键记为删除，水位线漏掉的行补为新增；之后的更新照常识别', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks();
      await sync(engineer, id);
      // 更新时间早于回看窗口的新行（如直接改库补录的历史数据）增量读不到
      await grantOnSource(`
        DELETE FROM shop.customers WHERE customer_id = 7;
        INSERT INTO shop.customers (name, created_at, updated_at) VALUES ('补录', '2024-01-01', '2024-01-01');
        DELETE FROM shop.orders WHERE order_id = 3;`);
      await sync(engineer, id);

      const history = await historyOf(engineer, id, 'customers');
      expect(history.map(h => 'batch' in h && [h.batch, h.mode, h.rows])).toEqual([[3, 'reconcile', 2], [2, 'incremental', 0], [1, 'full', 40]]);
      expect(history[0]).toMatchObject({ inserted: 1, deleted: 1, watermarkTo: '2024-06-02 16:00:00' });
      const reconciled = (await bronze(acme, id, 'customers', 'customer_id')).filter(r => r._batch === 3);
      // 删除记录只带主键
      expect(reconciled.map(r => [r.customer_id, r._op, r.name])).toEqual([[7, 'delete', null], [41, 'insert', '补录']]);
      const orders = (await bronze(acme, id, 'orders', 'order_id')).filter(r => r._batch === 3);
      expect(orders.map(r => [r.order_id, r._op])).toEqual([['3', 'delete']]);

      await grantOnSource(`UPDATE shop.customers SET city = '成都', updated_at = '2024-07-01' WHERE customer_id = 41`);
      await sync(engineer, id);
      const later = (await bronze(acme, id, 'customers', 'customer_id')).filter(r => Number(r._batch) >= 4);
      expect(later.map(r => [r._batch, r.customer_id, r._op])).toEqual([[4, 41, 'update']]);
    });
  });

  it('没有主键的表可以确认业务主键：据此区分新增与更新、发现删除；主键不唯一时这张表同步失败', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks(`
        CREATE TABLE shop.subscriptions (email text NOT NULL, plan text NOT NULL, updated_at timestamp NOT NULL);
        INSERT INTO shop.subscriptions SELECT 'user' || i || '@example.com', 'basic', TIMESTAMP '2024-06-01' + i * INTERVAL '1 hour' FROM generate_series(1, 10) i;
        GRANT SELECT ON shop.subscriptions TO ${READER.user};`);
      const table = (await getSource(engineer, id)).tables.find(t => t.name === 'subscriptions')!;
      expect(table).toMatchObject({ primaryKey: [], keyCandidates: ['email'], key: null });
      await expect(confirmKey(engineer, id, 'subscriptions', ['nope'])).rejects.toBeInstanceOf(SourceError);
      await expect(confirmKey(engineer, id, 'customers', ['email'])).rejects.toThrow(/已有主键/);
      await confirmWatermark(engineer, id, 'subscriptions', 'updated_at');
      // 不唯一时声明不生效；email 像敏感信息，重复键只给次数
      expect((await declareKey(engineer, id, 'subscriptions', ['plan'])).result).toMatchObject({
        tableName: 'subscriptions', keyColumns: ['plan'], ok: false, nullRows: 0, duplicates: [{ key: ['basic'], count: 10 }],
      });
      expect(await keyOf(engineer, id, 'subscriptions')).toBeNull();
      await grantOnSource(`INSERT INTO shop.subscriptions VALUES ('user1@example.com', 'pro', '2024-05-01')`);
      expect((await declareKey(engineer, id, 'subscriptions', ['email'])).result).toMatchObject({ ok: false, duplicates: [{ key: null, count: 2 }] });
      await grantOnSource(`DELETE FROM shop.subscriptions WHERE plan = 'pro'`);
      expect((await declareKey(engineer, id, 'subscriptions', ['email'])).result).toMatchObject({ ok: true, nullRows: 0, duplicates: [] });
      expect(await keyOf(engineer, id, 'subscriptions')).toEqual(['email']);
      expect((await listAuditLogs(acme)).filter(l => l.action === '确认业务主键').map(l => l.summary)).toEqual([expect.stringContaining('subscriptions：email')]);
      await sync(engineer, id);

      await grantOnSource(`
        UPDATE shop.subscriptions SET plan = 'pro', updated_at = '2024-07-01' WHERE email = 'user2@example.com';
        DELETE FROM shop.subscriptions WHERE email = 'user3@example.com';`);
      await sync(engineer, id);
      const rows = (await bronze(acme, id, 'subscriptions', 'email')).filter(r => Number(r._batch) > 1);
      expect(rows.map(r => [r._batch, r.email, r._op])).toEqual([[2, 'user2@example.com', 'update'], [3, 'user3@example.com', 'delete']]);

      await grantOnSource(`INSERT INTO shop.subscriptions VALUES ('user2@example.com', 'basic', '2024-07-02')`);
      await syncSource(engineer, id);
      await drain();
      const [failed] = (await getSyncStatus(engineer, id)).history.subscriptions;
      expect(failed).toMatchObject({ error: expect.stringContaining('不唯一') });
    });
  });

  it('标记 upsert_only 的表同步时只新增与更新、不发现删除；改回 false 或没有主键时照旧发现删除', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks(`
        CREATE TABLE shop.subscriptions (email text NOT NULL, plan text NOT NULL, updated_at timestamp NOT NULL);
        INSERT INTO shop.subscriptions SELECT 'user' || i || '@example.com', 'basic', TIMESTAMP '2024-06-01' + i * INTERVAL '1 hour' FROM generate_series(1, 10) i;
        GRANT SELECT ON shop.subscriptions TO ${READER.user};`);
      await confirmWatermark(engineer, id, 'subscriptions', 'updated_at');
      await declareKey(engineer, id, 'subscriptions', ['email']);
      await sync(engineer, id);
      // 「再次上传」的开关页面在 #247 的第二张子票里，这里直接改库
      await getDb().update(sourceTables).set({ upsertOnly: true })
        .where(and(eq(sourceTables.sourceId, id), eq(sourceTables.tableName, 'subscriptions')));
      await grantOnSource(`
        UPDATE shop.subscriptions SET plan = 'pro', updated_at = '2024-07-01' WHERE email = 'user2@example.com';
        DELETE FROM shop.subscriptions WHERE email = 'user3@example.com';
        INSERT INTO shop.subscriptions VALUES ('user11@example.com', 'basic', '2024-07-02');`);
      await sync(engineer, id);
      // 增量批次记下新增与更新；随后的核对主键比对不记删除（0 行批次），原始层里那行还在
      const all = await bronze(acme, id, 'subscriptions', 'email');
      expect(all.filter(r => r._batch === 2).map(r => [r.email, r._op])).toEqual([['user11@example.com', 'insert'], ['user2@example.com', 'update']]);
      expect(all.filter(r => r.email === 'user3@example.com').map(r => r._op)).toEqual(['insert']);
      const history = (await historyOf(engineer, id, 'subscriptions')).map(h => 'batch' in h && [h.batch, h.mode, h.rows, h.deleted]);
      expect(history).toEqual([[3, 'reconcile', 0, 0], [2, 'incremental', 2, 0], [1, 'full', 10, 0]]);

      // 改回 false 后照旧发现删除
      await getDb().update(sourceTables).set({ upsertOnly: false })
        .where(and(eq(sourceTables.sourceId, id), eq(sourceTables.tableName, 'subscriptions')));
      await sync(engineer, id);
      expect((await bronze(acme, id, 'subscriptions', 'email')).filter(r => r._batch === 5).map(r => [r.email, r._op]))
        .toEqual([['user3@example.com', 'delete']]);
      const later = (await historyOf(engineer, id, 'subscriptions')).map(h => 'batch' in h && [h.batch, h.mode, h.rows, h.deleted]);
      expect(later).toEqual([[5, 'reconcile', 1, 1], [4, 'incremental', 0, 0], [3, 'reconcile', 0, 0], [2, 'incremental', 2, 0], [1, 'full', 10, 0]]);

      // 没有主键的表标了 upsert_only 仍发现删除：param 不带 upsertOnly，照旧整行比对
      await getDb().update(sourceTables).set({ upsertOnly: true })
        .where(and(eq(sourceTables.sourceId, id), eq(sourceTables.tableName, 'regions')));
      await grantOnSource(`DELETE FROM shop.regions WHERE code = 'S'`);
      await sync(engineer, id);
      expect((await bronze(acme, id, 'regions', 'code')).filter(r => Number(r._batch) > 1).map(r => [r.code, r._op]))
        .toEqual([['S', 'delete']]);
    });
  });

  it('标记 upsert_only、有主键没有水位线的表每次全量比对时只新增与更新、不发现删除；改回 false 后照旧发现删除', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks(`
      CREATE TABLE shop.legacy_orders (order_no text PRIMARY KEY, customer_id int NOT NULL, amount int NOT NULL);
      INSERT INTO shop.legacy_orders SELECT 'L' || i, i % 5, i * 10 FROM generate_series(1, 6) i;
      GRANT SELECT ON shop.legacy_orders TO ${READER.user};`);
    expect((await getSource(engineer, id)).tables.find(t => t.name === 'legacy_orders')).toMatchObject({ syncMode: 'full_compare' });
    await sync(engineer, id);
    await getDb().update(sourceTables).set({ upsertOnly: true })
      .where(and(eq(sourceTables.sourceId, id), eq(sourceTables.tableName, 'legacy_orders')));
    await grantOnSource(`
      INSERT INTO shop.legacy_orders VALUES ('L7', 1, 70);
      UPDATE shop.legacy_orders SET amount = 99 WHERE order_no = 'L2';
      DELETE FROM shop.legacy_orders WHERE order_no = 'L3';`);
    await sync(engineer, id);
    // 全量比对（不是增量）也不找源端已不见的主键：1 新增 1 更新 0 删除，L3 只留着第一批的新增
    const all = await bronze(acme, id, 'legacy_orders', 'order_no');
    expect(ops(all.filter(r => r._batch === 2), 'order_no', 'amount')).toEqual([['L2', 99, 'update'], ['L7', 70, 'insert']]);
    expect(all.filter(r => r.order_no === 'L3').map(r => [r._batch, r._op])).toEqual([[1, 'insert']]);
    expect((await historyOf(engineer, id, 'legacy_orders'))[0]).toMatchObject({ batch: 2, mode: 'compare', inserted: 1, updated: 1, deleted: 0 });

    // 改回 false 后照旧发现删除
    await getDb().update(sourceTables).set({ upsertOnly: false })
      .where(and(eq(sourceTables.sourceId, id), eq(sourceTables.tableName, 'legacy_orders')));
    await sync(engineer, id);
    expect(ops((await bronze(acme, id, 'legacy_orders', 'order_no')).filter(r => r._batch === 3), 'order_no', 'amount'))
      .toEqual([['L3', null, 'delete']]);
    expect((await historyOf(engineer, id, 'legacy_orders'))[0]).toMatchObject({ batch: 3, mode: 'compare', deleted: 1 });
  });

  it('再次上传同名文件按业务主键增量只新增与更新、不发现删除；整表替换发现删除；审计带 mode', async () => {
    const { acme, engineer, id, stored } = await uploadSourceWithKey();
    // 改一行、加一行、删一行
    const changed = 'no,name\n1,张三丰\n3,王五\n4,赵六\n';
    const task = await reuploadTable(engineer, id, 'signups', 'upsert', new File([changed], 'x.csv'));
    await drainUntilSucceeded('同步', task, () => syncSource(engineer, id));
    // 增量（upsert_only）：批次 2 只有 1 更新 1 新增，0 删除；被删的 no=2 只留第一批的新增
    expect(ops((await bronze(acme, id, 'signups', 'no')).filter(r => r._batch === 2), 'no', 'name'))
      .toEqual([['1', '张三丰', 'update'], ['4', '赵六', 'insert']]);
    expect((await bronze(acme, id, 'signups', 'no')).filter(r => r.no === '2').map(r => [r._batch, r._op])).toEqual([[1, 'insert']]);
    expect((await historyOf(engineer, id, 'signups'))[0]).toMatchObject({ batch: 2, mode: 'compare', inserted: 1, updated: 1, deleted: 0 });

    // 同一份文件整表替换：发现删除
    const task2 = await reuploadTable(engineer, id, 'signups', 'replace', new File([changed], 'x.csv'));
    await drainUntilSucceeded('同步', task2, () => syncSource(engineer, id));
    expect(ops((await bronze(acme, id, 'signups', 'no')).filter(r => r._batch === 3), 'no')).toEqual([['2', 'delete']]);
    expect((await historyOf(engineer, id, 'signups'))[0]).toMatchObject({ batch: 3, mode: 'compare', inserted: 0, updated: 0, deleted: 1 });

    // 两次再次上传各记一条 source.file_uploaded，detail 带 mode；文件按登记时的读取选项转码后覆盖
    expect((await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'source.file_uploaded')))).map(l => l.detail))
      .toEqual([
        expect.objectContaining({ table: 'signups', mode: 'upsert' }),
        expect.objectContaining({ table: 'signups', mode: 'replace' }),
      ]);
    expect(await stored()).toBe(changed);
  });

  it('没确认业务主键时按增量再次上传 400 且文件不动；有同步在排队或运行时 400，文件与库都不动', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const dir = randomUUID();
    await storeUpload(acme, dir, 'signups', 'no,name\n1,张三\n');
    const { id } = await registerSource(engineer, { kind: 'upload', name: '活动报名', dir, table: 'signups' });
    await selectAllTables(engineer, id);
    await drain();
    const stored = async () => readFile(`${(await lakeRow(acme))!.dataPath}_uploads/${dir}/signups.csv`, 'utf8');

    // 没有源端主键也没确认业务主键：增量 400「先确认业务主键」，文件不动；整表替换照常
    const before = await stored();
    await expect(reuploadTable(engineer, id, 'signups', 'upsert', new File(['no,name\n1,张三丰\n'], 'x.csv')))
      .rejects.toThrow('先确认业务主键');
    expect(await stored()).toBe(before);
    const task = await reuploadTable(engineer, id, 'signups', 'replace', new File(['no,name\n1,张三丰\n'], 'x.csv'));
    await drainUntilSucceeded('同步', task, () => syncSource(engineer, id));

    // 有同步在排队（入队后不 drain）时再次上传 400，文件与 upsert_only 都不动
    const before2 = await stored();
    const uploadAudits = async () => (await getDb().select().from(auditLogs)
      .where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'source.file_uploaded')))).length;
    const auditsBefore = await uploadAudits();
    await syncSource(engineer, id);
    await expect(reuploadTable(engineer, id, 'signups', 'replace', new File(['no,name\n9,新人\n'], 'x.csv')))
      .rejects.toThrow('已有一次同步在排队或运行中');
    expect(await stored()).toBe(before2);
    expect(await uploadAudits()).toBe(auditsBefore);
    expect((await getDb().select({ upsertOnly: sourceTables.upsertOnly }).from(sourceTables).where(eq(sourceTables.sourceId, id)))).toEqual([{ upsertOnly: false }]);
  });

  /** 内存 DuckDB 生成 parquet 字节（no 唯一、name），读成 Buffer */
  async function parquetBytes(rows: string) {
    const tmp = await mkdtemp(join(tmpdir(), 'crm-reupload-parquet-'));
    try {
      const instance = await DuckDBInstance.create(':memory:');
      const con = await instance.connect();
      await con.run(`COPY (SELECT ${rows}) TO '${join(tmp, 't.parquet')}' (FORMAT parquet)`);
      const bytes = await readFile(join(tmp, 't.parquet'));
      con.closeSync();
      instance.closeSync();
      return bytes;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /** Parquet 上传数据源：storeUpload 原样写湖、options 登记 format: 'parquet'，选表采集、确认业务主键 no、同步一次（批次 1） */
  async function parquetUploadSource() {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const dir = randomUUID();
    await storeUpload(acme, dir, 'signups', await parquetBytes("1::BIGINT AS no, '张三' AS name UNION ALL SELECT 2::BIGINT, '李四'"), 'parquet');
    const options = JSON.stringify({ signups: { format: 'parquet' } });
    const { id } = await registerSource(engineer, { kind: 'upload', name: '活动报名', dir, table: 'signups', options });
    await selectAllTables(engineer, id);
    await drain();
    expect((await declareKey(engineer, id, 'signups', ['no'])).result).toMatchObject({ ok: true });
    await sync(engineer, id);
    const storedBytes = async () => readFile(`${(await lakeRow(acme))!.dataPath}_uploads/${dir}/signups.parquet`);
    const uploadAudits = async () => (await getDb().select().from(auditLogs)
      .where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'source.file_uploaded')))).length;
    return { acme, engineer, id, dir, storedBytes, uploadAudits };
  }

  it('Parquet 数据源再次上传 .parquet（整表替换）：湖里文件原样换成新字节、同步后原始层是新内容，审计带 format 不带 encoding；换格式 400 且文件不动、不记审计', async () => {
    const { acme, engineer, id, dir, storedBytes, uploadAudits } = await parquetUploadSource();
    // 改一行、加一行、删一行（no=2 不见了）
    const changed = await parquetBytes("1::BIGINT AS no, '张三丰' AS name UNION ALL SELECT 3::BIGINT, '王五' UNION ALL SELECT 4::BIGINT, '赵六'");
    const task = await reuploadTable(engineer, id, 'signups', 'replace', new File([changed], 'x.parquet'));
    await drainUntilSucceeded('同步', task, () => syncSource(engineer, id));
    // 湖里的 <表名>.parquet 原样换成新文件（二进制不转码），原始层批次 2 是新内容
    expect(await storedBytes()).toEqual(changed);
    expect((await bronze(acme, id, 'signups', 'no')).map(r => [r.no, r.name, r._op, r._batch]))
      .toEqual([['1', '张三', 'insert', 1], ['2', '李四', 'insert', 1], ['1', '张三丰', 'update', 2], ['2', null, 'delete', 2], ['3', '王五', 'insert', 2], ['4', '赵六', 'insert', 2]]);

    // 审计只有再次上传那一条：detail 带 format: 'parquet'、不带 encoding，describe 显示 parquet
    const audits = await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'source.file_uploaded')));
    expect(audits).toHaveLength(1);
    expect(audits[0].detail).toEqual({ table: 'signups', file: 'x.parquet', bytes: changed.byteLength, format: 'parquet', mode: 'replace' });
    expect((await listAuditLogs(acme, 'source.file_uploaded'))[0]?.summary).toContain('parquet');

    // 再次上传换格式（.csv）：400「再次上传要用与登记时相同的格式（.parquet）」，目录里没有 .csv，不记审计
    const before = await storedBytes();
    await expect(reuploadTable(engineer, id, 'signups', 'replace', new File(['no,name\n1,张三\n'], 'x.csv')))
      .rejects.toThrow('再次上传要用与登记时相同的格式（.parquet）');
    expect(await storedBytes()).toEqual(before);
    expect(await uploadAudits()).toBe(1);
    const lakePath = (await lakeRow(acme))!.dataPath;
    expect(await readdir(`${lakePath}_uploads`)).toEqual([dir]);
    expect(await readdir(`${lakePath}_uploads/${dir}`)).toEqual(['signups.parquet']);
  });

  it('源表新增字段后照常同步，原始层随之加列', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks();
    await syncSource(engineer, id);
    await drain();
    await grantOnSource(`
      ALTER TABLE shop.customers ADD COLUMN level text;
      UPDATE shop.customers SET level = 'gold', updated_at = '2024-07-01' WHERE customer_id = 1;`);
    await syncSource(engineer, id);
    await drain();
    const rows = await bronze(acme, id, 'customers', 'customer_id');
    expect(rows.filter(r => r._batch === 2).map(r => [r.customer_id, r._op, r.level])).toEqual([[1, 'update', 'gold']]);
    expect(rows[0].level).toBeNull();
  });

  it('每次同步记下源表结构：第一次只存不算变化，之后列出新增、删除与改类型的列，结构存在 _schemas', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks();
    await sync(engineer, id);
    const [first] = await historyOf(engineer, id, 'customers');
    expect(first).toMatchObject({ batch: 1, schema: { changed: false, added: [], removed: [], typeChanged: [] } });

    await grantOnSource(`
      ALTER TABLE shop.customers ADD COLUMN level text;
      ALTER TABLE shop.customers DROP COLUMN name;
      ALTER TABLE shop.customers ALTER COLUMN customer_id TYPE bigint;
      UPDATE shop.customers SET level = 'gold', updated_at = '2024-07-01' WHERE customer_id = 1;`);
    await sync(engineer, id);
    const [second] = await historyOf(engineer, id, 'customers');
    expect(second).toMatchObject({
      batch: 2,
      schema: { changed: true, added: ['level'], removed: ['name'], typeChanged: [{ name: 'customer_id', from: 'INTEGER', to: 'BIGINT', widened: true }] },
    });
    // 原始层只加不删：name 列还在，但下一次同步与上一次的源表结构比，不再报删除
    await sync(engineer, id);
    const [third] = await historyOf(engineer, id, 'customers');
    expect(third).toMatchObject({ batch: 3, schema: { changed: false } });

    const session = await openTenantLake(lakeSpecOf((await lakeRow(acme))!), { memoryLimitMb: 256, threads: 1 });
    try {
      const stored = (await session.con.runAndReadAll(`SELECT batch::INT AS batch, columns::VARCHAR AS columns, changed::VARCHAR AS changed
        FROM "${bronzeSchema(id)}"._schemas WHERE table_name = 'customers' ORDER BY batch`)).getRowObjectsJson() as Record<string, string | null>[];
      expect(stored.map(r => r.batch)).toEqual([1, 2, 3]);
      expect(stored[0].changed).toBeNull();
      expect(JSON.parse(stored[1].columns!)).toContainEqual({ name: 'level', type: 'VARCHAR' });
      expect(JSON.parse(stored[1].changed!)).toMatchObject({ removed: ['name'] });
    } finally {
      session.close();
    }
  });

  it('DuckDB 文件数据源按自增主键增量同步', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    await duckdbSourceFile(acme);
    const { id } = await registerSource(engineer, { kind: 'duckdb', name: '会员文件', path: 'shop.duckdb' });
    await selectAllTables(engineer, id);
    await drain();
    await confirmWatermark(engineer, id, 'members', 'member_id');
    await syncSource(engineer, id);
    await drain();
    const [record] = await historyOf(engineer, id, 'members');
    expect(record).toMatchObject({ batch: 1, mode: 'full', rows: 30, watermarkTo: '30' });
    // 自增主键水位线拿不到源端提交时间，用同步时间代替
    const [row] = await bronze(acme, id, 'members', 'member_id');
    expect(row._commit_ts).toBe(row._synced_at);
  });
});

/** 各行的 [列…, _op]，按原始层里的顺序 */
const ops = (rows: Record<string, unknown>[], ...columns: string[]) => rows.map(r => [...columns.map(c => r[c]), r._op]);

describe('全量比对（没有水位线的表）', () => {
  it('有主键的表每次同步全量比对，产出新增、更新与删除：源端物理删除一笔订单后，原始层出现它的删除记录；没有变化时为空批次', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks(`
      CREATE TABLE shop.legacy_orders (order_no text PRIMARY KEY, customer_id int NOT NULL, amount int NOT NULL);
      INSERT INTO shop.legacy_orders SELECT 'L' || i, i % 5, i * 10 FROM generate_series(1, 6) i;
      GRANT SELECT ON shop.legacy_orders TO ${READER.user};`);
    expect((await getSource(engineer, id)).tables.find(t => t.name === 'legacy_orders')).toMatchObject({ syncMode: 'full_compare' });
    await sync(engineer, id);
    const first = await bronze(acme, id, 'legacy_orders', 'order_no');
    expect(first).toHaveLength(6);
    expect(new Set(first.map(r => `${r._op}/${r._batch}`))).toEqual(new Set(['insert/1']));
    // 拿不到源端提交时间，用同步时间代替
    expect(first[0]._commit_ts).toBe(first[0]._synced_at);
    expect((await historyOf(engineer, id, 'legacy_orders'))[0]).toMatchObject({
      batch: 1, mode: 'compare', rows: 6, inserted: 6, watermarkColumn: null, watermarkTo: null,
    });

    await grantOnSource(`
      INSERT INTO shop.legacy_orders VALUES ('L7', 1, 70);
      UPDATE shop.legacy_orders SET amount = 99 WHERE order_no = 'L2';
      DELETE FROM shop.legacy_orders WHERE order_no = 'L3';`);
    await sync(engineer, id);
    const second = (await bronze(acme, id, 'legacy_orders', 'order_no')).filter(r => r._batch === 2);
    // 删除记录只带主键
    expect(ops(second, 'order_no', 'amount')).toEqual([['L2', 99, 'update'], ['L3', null, 'delete'], ['L7', 70, 'insert']]);
    expect((await historyOf(engineer, id, 'legacy_orders'))[0]).toMatchObject({ batch: 2, mode: 'compare', inserted: 1, updated: 1, deleted: 1 });

    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'legacy_orders'))[0]).toMatchObject({ batch: 3, rows: 0 });

    // 源端去掉主键后按整行比对：镜像由主键状态里各主键的最新一版接续，删除记录带整行
    await grantOnSource(`ALTER TABLE shop.legacy_orders DROP CONSTRAINT legacy_orders_pkey; DELETE FROM shop.legacy_orders WHERE order_no = 'L4'`);
    await sync(engineer, id);
    const fourth = (await bronze(acme, id, 'legacy_orders', 'order_no')).filter(r => r._batch === 4);
    expect(ops(fourth, 'order_no', 'amount')).toEqual([['L4', 40, 'delete']]);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'legacy_orders'))[0]).toMatchObject({ batch: 5, rows: 0 });
  });

  it('没有唯一主键、含完全相同重复行的表按整行多重集比对：增删一条重复行恰好产出一条记录，修改一行产出一删一增', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks(`
      CREATE TABLE shop.order_items (order_id int NOT NULL, sku text NOT NULL, qty int NOT NULL);
      INSERT INTO shop.order_items VALUES (1, 'A', 1), (1, 'A', 1), (1, 'B', 2), (2, 'A', 1), (2, 'C', 3);
      GRANT SELECT ON shop.order_items TO ${READER.user};`);
    expect((await getSource(engineer, id)).tables.find(t => t.name === 'order_items')).toMatchObject({ primaryKey: [], key: null });
    await sync(engineer, id);
    expect(ops(await bronze(acme, id, 'order_items', 'order_id, sku'), 'order_id', 'sku', 'qty')).toEqual([
      [1, 'A', 1, 'insert'], [1, 'A', 1, 'insert'], [1, 'B', 2, 'insert'], [2, 'A', 1, 'insert'], [2, 'C', 3, 'insert'],
    ]);

    await grantOnSource(`
      DELETE FROM shop.order_items WHERE ctid = (SELECT ctid FROM shop.order_items WHERE order_id = 1 AND sku = 'A' LIMIT 1);
      INSERT INTO shop.order_items VALUES (2, 'A', 1);
      UPDATE shop.order_items SET qty = 4 WHERE order_id = 2 AND sku = 'C';`);
    await sync(engineer, id);
    const all = await bronze(acme, id, 'order_items', 'order_id, sku, _op');
    // 删除记录带整行，才能知道删的是哪一行
    expect(ops(all.filter(r => r._batch === 2), 'order_id', 'sku', 'qty')).toEqual([
      [1, 'A', 1, 'delete'], [2, 'A', 1, 'insert'], [2, 'C', 3, 'delete'], [2, 'C', 4, 'insert'],
    ]);
    expect((await historyOf(engineer, id, 'order_items'))[0]).toMatchObject({ batch: 2, mode: 'compare', inserted: 2, updated: 0, deleted: 2 });

    // 按批次回放（新增加一次、删除减一次）即为源表当前的多重集
    const replay = new Map<string, number>();
    for (const r of all) {
      const row = `${r.order_id}/${r.sku}/${r.qty}`;
      replay.set(row, (replay.get(row) ?? 0) + (r._op === 'delete' ? -1 : 1));
    }
    expect(Object.fromEntries([...replay].filter(([, n]) => n))).toEqual({ '1/A/1': 1, '1/B/2': 1, '2/A/1': 2, '2/C/4': 1 });

    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'order_items'))[0]).toMatchObject({ batch: 3, rows: 0 });
  });

  it('成员可以声明多列业务主键：组合在源端有空值或不唯一时拒绝并给出样例；声明后修改一行产出一条更新', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks(`
      CREATE TABLE shop.order_items (order_id int, sku text, qty int NOT NULL);
      INSERT INTO shop.order_items VALUES (1, 'A', 1), (1, 'A', 1), (1, 'B', 2), (2, 'A', 1), (2, NULL, 3);
      GRANT SELECT ON shop.order_items TO ${READER.user};`);
    // 请求立即返回、入队一次检查；同一张表已在排队时拒绝
    const task = await confirmKey(engineer, id, 'order_items', ['order_id', 'sku']);
    expect(task).toMatchObject({ kind: 'source.keycheck', status: 'queued' });
    await expect(confirmKey(engineer, id, 'order_items', ['order_id', 'sku'])).rejects.toThrow(/已有一次业务主键检查在排队或运行中/);
    await drain();
    const checked = await getTask(task.id);
    expect(checked).toMatchObject({
      status: 'succeeded',
      result: { ok: false, nullRows: 1, duplicates: [{ key: ['1', 'A'], count: 2 }], engine: { memoryLimit: '2.0 GiB', threads: expect.any(Number) } },
    });
    expect(await keyOf(engineer, id, 'order_items')).toBeNull();
    await grantOnSource(`DELETE FROM shop.order_items WHERE sku IS NULL`);
    expect((await declareKey(engineer, id, 'order_items', ['order_id', 'sku'])).result).toMatchObject({ ok: false, nullRows: 0, duplicates: [{ key: ['1', 'A'], count: 2 }] });
    await expect(confirmKey(engineer, id, 'order_items', ['order_id', 'nope'])).rejects.toBeInstanceOf(SourceError);
    await expect(confirmKey(engineer, id, 'order_items', [])).rejects.toBeInstanceOf(SourceError);
    await grantOnSource(`DELETE FROM shop.order_items WHERE ctid = (SELECT ctid FROM shop.order_items WHERE order_id = 1 AND sku = 'A' LIMIT 1)`);
    expect((await declareKey(engineer, id, 'order_items', ['order_id', 'sku'])).result).toMatchObject({ ok: true });
    expect((await getSource(engineer, id)).tables.find(t => t.name === 'order_items')).toMatchObject({ key: ['order_id', 'sku'], keyConfirmedBy: 'de@acme.com' });
    // 改声明时检查不通过：原有声明保持
    expect((await declareKey(engineer, id, 'order_items', ['sku'])).result).toMatchObject({ ok: false, duplicates: [{ key: ['A'], count: 2 }] });
    expect(await keyOf(engineer, id, 'order_items')).toEqual(['order_id', 'sku']);
    await sync(engineer, id);

    await grantOnSource(`
      UPDATE shop.order_items SET qty = 5 WHERE order_id = 1 AND sku = 'B';
      DELETE FROM shop.order_items WHERE order_id = 2;`);
    await sync(engineer, id);
    const second = (await bronze(acme, id, 'order_items', 'order_id, sku')).filter(r => r._batch === 2);
    expect(ops(second, 'order_id', 'sku', 'qty')).toEqual([[1, 'B', 5, 'update'], [2, 'A', null, 'delete']]);

    // 同步前在读到的行上再校验一次
    await grantOnSource(`INSERT INTO shop.order_items VALUES (1, 'B', 6)`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'order_items'))[0]).toMatchObject({ error: expect.stringContaining('order_id=1, sku=B 出现 2 次') });
  });

  it('租户配额很小时业务主键检查按哈希分多桶：全表的重复键与空值仍都检出，取出现次数最多的 5 个', async () => {
    // 8 MiB 每桶放 65536 个键，约 20 万行分 4 桶；原有 1500 行里 customer_id 每个出现 37–38 次，另造 6 个出现更多次的键
    const { acme, engineer, id } = await pgSourceWithWatermarks(`
      INSERT INTO shop.events SELECT 'click', 1000000 + i, TIMESTAMPTZ '2024-04-01' FROM generate_series(1, 200000) i;
      INSERT INTO shop.events SELECT 'buy', k, TIMESTAMPTZ '2024-05-01' FROM generate_series(1, 6) k, generate_series(1, 100 - k * 10) n;
      UPDATE shop.events SET customer_id = NULL WHERE event_type = 'view' AND occurred_at < TIMESTAMPTZ '2024-03-01 00:08';`);
    await getDb().update(tenants).set({ memoryLimitMb: 8, threads: 1 }).where(eq(tenants.id, acme));
    const check = await declareKey(engineer, id, 'events', ['customer_id']);
    expect(check).toMatchObject({ status: 'succeeded', error: null });
    expect(check.result).toMatchObject({
      ok: false,
      nullRows: 7,
      duplicates: [{ key: ['1'], count: 127 }, { key: ['2'], count: 117 }, { key: ['3'], count: 107 }, { key: ['4'], count: 97 }, { key: ['5'], count: 87 }],
      engine: { memoryLimit: '8.0 MiB', threads: 1 },
    });
    expect(await keyOf(engineer, id, 'events')).toBeNull();
  });

  it('按整行比对同步过的表之后再声明业务主键：由当前镜像接续，之后的修改记为更新', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks(`
        CREATE TABLE shop.visits (visitor text NOT NULL, page text NOT NULL, updated_at timestamp NOT NULL);
        INSERT INTO shop.visits SELECT 'v' || i, '/home', TIMESTAMP '2024-06-01' + i * INTERVAL '1 hour' FROM generate_series(1, 5) i;
        GRANT SELECT ON shop.visits TO ${READER.user};`);
      await confirmWatermark(engineer, id, 'visits', 'updated_at');
      await sync(engineer, id);
      // 修改先作为新增增量写入，旧版本到下一个比对批次才记为删除
      await grantOnSource(`UPDATE shop.visits SET page = '/cart', updated_at = '2024-07-01' WHERE visitor = 'v2'`);
      await sync(engineer, id);
      await confirmKey(engineer, id, 'visits', ['visitor']);
      await drain();
      await grantOnSource(`UPDATE shop.visits SET page = '/pay', updated_at = '2024-07-02' WHERE visitor = 'v2'`);
      await sync(engineer, id);
      const later = (await bronze(acme, id, 'visits', 'visitor')).filter(r => Number(r._batch) >= 4);
      expect(ops(later, '_batch', 'visitor', 'page')).toEqual([[4, 'v2', '/pay', 'update']]);
    });
  });

  it('有水位线、没有主键的表到了比对周期时整行全量比对：源端物理删除的行与增量期间多记的旧版本都出现删除记录', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks(`
        CREATE TABLE shop.visits (visitor text NOT NULL, page text NOT NULL, updated_at timestamp NOT NULL);
        INSERT INTO shop.visits SELECT 'v' || i, '/home', TIMESTAMP '2024-06-01' + i * INTERVAL '1 hour' FROM generate_series(1, 5) i;
        GRANT SELECT ON shop.visits TO ${READER.user};`);
      await confirmWatermark(engineer, id, 'visits', 'updated_at');
      await sync(engineer, id);
      await grantOnSource(`
        UPDATE shop.visits SET page = '/cart', updated_at = '2024-07-01' WHERE visitor = 'v2';
        DELETE FROM shop.visits WHERE visitor = 'v3';`);
      await sync(engineer, id);

      const history = await historyOf(engineer, id, 'visits');
      expect(history.map(h => 'batch' in h && [h.batch, h.mode, h.inserted, h.deleted])).toEqual([
        [3, 'compare', 0, 2], [2, 'incremental', 1, 0], [1, 'full', 5, 0],
      ]);
      // 比对批次不让水位线后退
      expect(history[0]).toMatchObject({ watermarkColumn: 'updated_at', watermarkTo: '2024-07-01 00:00:00' });
      const rows = (await bronze(acme, id, 'visits', 'visitor, _op')).filter(r => Number(r._batch) > 1);
      expect(ops(rows, '_batch', 'visitor', 'page')).toEqual([[2, 'v2', '/cart', 'insert'], [3, 'v2', '/home', 'delete'], [3, 'v3', '/home', 'delete']]);

      await sync(engineer, id);
      expect((await historyOf(engineer, id, 'visits')).slice(0, 2).map(h => 'batch' in h && [h.batch, h.mode, h.rows])).toEqual([
        [5, 'compare', 0], [4, 'incremental', 0],
      ]);
    });
  });

  it('还没有镜像的表（加入整行比对之前同步过的）第一次比对时由原始层回放出镜像', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks(`
        CREATE TABLE shop.visits (visitor text NOT NULL, page text NOT NULL, updated_at timestamp NOT NULL);
        INSERT INTO shop.visits SELECT 'v' || i, '/home', TIMESTAMP '2024-06-01' + i * INTERVAL '1 hour' FROM generate_series(1, 5) i;
        INSERT INTO shop.visits SELECT 'v1', '/home', TIMESTAMP '2024-06-01 01:00';
        GRANT SELECT ON shop.visits TO ${READER.user};`);
      await confirmWatermark(engineer, id, 'visits', 'updated_at');
      await sync(engineer, id);
      const session = await openTenantLake(lakeSpecOf((await lakeRow(acme))!), { memoryLimitMb: 256, threads: 1 });
      await session.con.run(`DROP TABLE "${bronzeSchema(id)}_mirror".visits`);
      session.close();

      await grantOnSource(`DELETE FROM shop.visits WHERE ctid = (SELECT min(ctid) FROM shop.visits WHERE visitor = 'v1')`);
      await sync(engineer, id);
      expect((await historyOf(engineer, id, 'visits')).slice(0, 2).map(h => 'batch' in h && [h.batch, h.mode, h.inserted, h.deleted])).toEqual([
        [3, 'compare', 0, 1], [2, 'incremental', 0, 0],
      ]);
    });
  });

  it('声明了软删除字段的表按该字段产出删除；比对主键全集时不把已标记删除的行补回来', async () => {
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      const { acme, engineer, id } = await pgSourceWithWatermarks('ALTER TABLE shop.customers ADD COLUMN deleted_at timestamp');
      expect((await getSource(engineer, id)).tables.find(t => t.name === 'customers')).toMatchObject({ softDeleteCandidates: ['deleted_at'] });
      await expect(confirmSoftDelete(engineer, id, 'regions', 'code')).rejects.toThrow(/主键/);
      await expect(confirmSoftDelete(engineer, id, 'customers', 'name')).rejects.toBeInstanceOf(SourceError);
      await confirmSoftDelete(engineer, id, 'customers', 'deleted_at');
      expect((await getSource(engineer, id)).tables.find(t => t.name === 'customers')).toMatchObject({ softDelete: 'deleted_at', softDeleteConfirmedBy: 'de@acme.com' });
      await sync(engineer, id);

      await grantOnSource(`UPDATE shop.customers SET deleted_at = '2024-07-01', updated_at = '2024-07-01' WHERE customer_id = 3`);
      await sync(engineer, id);
      const rows = (await bronze(acme, id, 'customers', 'customer_id')).filter(r => Number(r._batch) > 1);
      // 软删除的记录带整行，提交时间取更新时间
      expect(ops(rows, '_batch', 'customer_id', 'name')).toEqual([[2, 3, '消费者3', 'delete']]);
      expect(rows[0]._commit_ts).toBe('2024-07-01 00:00:00+00');
      expect((await historyOf(engineer, id, 'customers'))[0]).toMatchObject({ batch: 3, mode: 'reconcile', rows: 0 });
    });
  });
});

describe('全量比对超出内存上限', () => {
  it('比对超出租户的内存配额时溢写到任务的临时目录，照常完成', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const path = await duckdbSourceFile(acme);
    const onSource = async (sql: string) => {
      const instance = await DuckDBInstance.create(path);
      const con = await instance.connect();
      await con.run(sql);
      con.closeSync();
      instance.closeSync();
    };
    // 200 万行、没有主键：整行哈希的分组与比对放不进 64 MB（关掉溢写时报内存不足）
    await onSource(`CREATE TABLE lines AS SELECT i // 3 AS order_id, 'SKU' || lpad((i % 7919)::VARCHAR, 6, '0') AS sku, i % 5 AS qty FROM range(2000000) t(i)`);
    const { id } = await registerSource(engineer, { kind: 'duckdb', name: '明细文件', path: 'shop.duckdb' });
    await selectAllTables(engineer, id);
    await drain();
    await getDb().update(tenants).set({ memoryLimitMb: 64, threads: 1 }).where(eq(tenants.id, acme));
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 1, mode: 'compare', inserted: 2_000_000 });

    await onSource(`DELETE FROM lines WHERE order_id < 10; INSERT INTO lines SELECT * FROM lines WHERE order_id = 10`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 2, inserted: 3, deleted: 30 });
  });

  it('源表远大于溢写配额时也能比对：读到的行暂存在本机文件里，按整行哈希分桶比对', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const path = await duckdbSourceFile(acme);
    const onSource = async (sql: string) => {
      const instance = await DuckDBInstance.create(path);
      const con = await instance.connect();
      await con.run(sql);
      con.closeSync();
      instance.closeSync();
    };
    // 2000 万行、没有主键：不压缩地放在临时表里就超过 64 MB 内存配额对应的 640 MB 溢写上限
    await onSource(`CREATE TABLE lines AS SELECT i // 5000 AS order_id, 'SKU' || lpad((i % 70001)::VARCHAR, 6, '0') AS sku, (i % 4) + 1 AS qty FROM range(20000000) t(i)`);
    const { id } = await registerSource(engineer, { kind: 'duckdb', name: '明细文件', path: 'shop.duckdb' });
    await selectAllTables(engineer, id);
    await drain();
    await getDb().update(tenants).set({ memoryLimitMb: 64, threads: 1 }).where(eq(tenants.id, acme));
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 1, mode: 'compare', inserted: 20_000_000 });

    await onSource(`DELETE FROM lines WHERE order_id = 0; UPDATE lines SET qty = 9 WHERE order_id = 1 AND qty = 1`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 2, inserted: 1250, deleted: 6250 });

    // 没有镜像时由原始层回放：同样按整行哈希分桶
    const session = await openTenantLake(lakeSpecOf((await lakeRow(acme))!), { memoryLimitMb: 256, threads: 1 });
    await session.con.run(`DROP TABLE "${bronzeSchema(id)}_mirror".lines`);
    session.close();
    await onSource(`DELETE FROM lines WHERE order_id = 2`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 3, inserted: 0, deleted: 5000 });
  }, 900_000);

  it('有主键的大表全量比对、重建主键状态时按主键的哈希分桶，不超出溢写配额', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const path = await duckdbSourceFile(acme);
    const onSource = async (sql: string) => {
      const instance = await DuckDBInstance.create(path);
      const con = await instance.connect();
      await con.run(sql);
      con.closeSync();
      instance.closeSync();
    };
    await onSource(`CREATE TABLE lines AS SELECT i AS line_id, i // 5000 AS order_id, 'SKU' || lpad((i % 70001)::VARCHAR, 6, '0') AS sku, (i % 4) + 1 AS qty FROM range(20000000) t(i)`);
    const { id } = await registerSource(engineer, { kind: 'duckdb', name: '明细文件', path: 'shop.duckdb' });
    await selectAllTables(engineer, id);
    await drain();
    await confirmKey(engineer, id, 'lines', ['line_id']);
    await drain();
    await getDb().update(tenants).set({ memoryLimitMb: 64, threads: 1 }).where(eq(tenants.id, acme));
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 1, mode: 'compare', inserted: 20_000_000 });

    await onSource(`DELETE FROM lines WHERE line_id < 1000; UPDATE lines SET qty = 9 WHERE line_id BETWEEN 1000 AND 1999;
      INSERT INTO lines SELECT 20000000 + i, 4000, 'NEW', 1 FROM range(500) t(i)`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 2, inserted: 500, updated: 1000, deleted: 1000 });

    // 主键状态没有时由原始层重建
    const session = await openTenantLake(lakeSpecOf((await lakeRow(acme))!), { memoryLimitMb: 256, threads: 1 });
    await session.con.run(`DROP TABLE "${bronzeSchema(id)}_keys".lines`);
    session.close();
    await onSource(`UPDATE lines SET qty = 8 WHERE line_id = 5000`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'lines'))[0]).toMatchObject({ batch: 3, inserted: 0, updated: 1, deleted: 0 });
  }, 900_000);
});

describe('手动触发同步', () => {
  it('数据工程师可以触发；已有同步在排队时不重复提交；只有待确认水位线的表时不能同步；分析师不能触发', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const input = await pgSourceInput(READER);
    // 只剩有水位线候选的 customers 与 orders
    await grantOnSource(`REVOKE SELECT ON shop.events, shop.regions FROM ${READER.user}`);
    const { id } = await registerSource(engineer, input);
    await selectAllTables(engineer, id);
    await drain();
    await expect(syncSource(engineer, id)).rejects.toThrow(/没有可同步的表/);

    await confirmWatermark(engineer, id, 'orders', 'order_id');
    const task = await syncSource(engineer, id);
    expect(task.params).toEqual({ sourceId: id, tables: [{ name: 'orders', column: 'order_id', kind: 'increment' }] });
    await expect(syncSource(engineer, id)).rejects.toBeInstanceOf(SourceError);
    expect(await getSyncStatus(engineer, id)).toMatchObject({ status: 'queued' });

    const analyst = await memberOf(acme, 'an@acme.com', 'analyst');
    await expect(syncSource(analyst, id)).rejects.toMatchObject({ init: { status: 403 } });
  });

  it('某张表同步失败时其余表照常同步，任务记为失败并说明失败的表', async () => {
    const { engineer, id } = await pgSourceWithWatermarks();
    await grantOnSource(`REVOKE SELECT ON shop.orders FROM ${READER.user}`);
    await syncSource(engineer, id);
    await drain();

    const sync = await getSyncStatus(engineer, id);
    expect(sync).toMatchObject({ status: 'failed', error: expect.stringContaining('orders') });
    expect(sync.history.customers[0]).toMatchObject({ batch: 1, rows: 40 });
    expect(sync.history.orders[0]).toMatchObject({ error: expect.stringContaining('读权限') });
  });
});

describe('按周期同步', () => {
  it('有要同步的表的数据源每个周期入队一次同步，周期内不重复入队', async () => {
    const { acme, id } = await pgSourceWithWatermarks();
    // 另一个租户的数据源只有待确认水位线的表
    const other = await newTenant('globex');
    await duckdbSourceFile(other);
    await registerSource(await memberOf(other, 'de@globex.com'), { kind: 'duckdb', name: '会员文件', path: 'shop.duckdb' });
    await drain();

    expect(await enqueueDueSyncs()).toEqual([id]);
    expect(await enqueueDueSyncs()).toEqual([]);
    await drain();
    expect(await enqueueDueSyncs()).toEqual([]);
    expect((await listTasks(acme)).filter(t => t.kind === 'source.sync').map(t => t.status)).toEqual(['succeeded']);
    // 周期过去之后再次入队
    expect(await enqueueDueSyncs(new Date(Date.now() + 61 * 60_000))).toEqual([id]);
  });

  it('全量比对的大表默认每天同步一次，其余表随数据源每小时一次；手动触发时一并同步', async () => {
    const { acme, engineer, id } = await pgSourceWithWatermarks();
    const hour = 3_600_000;
    /** 最近一次入队的同步带了哪些表 */
    const tablesOf = async () => {
      const [latest] = (await listTasks(acme)).filter(t => t.kind === 'source.sync');
      return (latest.params.tables as { name: string }[]).map(t => t.name).sort();
    };
    expect((await getSource(engineer, id)).tables.find(t => t.name === 'events')).toMatchObject({
      syncMode: 'full_compare', syncModeNote: expect.stringContaining('每天全量比对一次'),
    });
    expect(await enqueueDueSyncs()).toEqual([id]);
    expect(await tablesOf()).toEqual(['customers', 'events', 'orders', 'regions']);
    await drain();

    expect(await enqueueDueSyncs(new Date(Date.now() + 1.1 * hour))).toEqual([id]);
    expect(await tablesOf()).toEqual(['customers', 'orders', 'regions']);
    await drain();
    await syncSource(engineer, id);
    expect(await tablesOf()).toEqual(['customers', 'events', 'orders', 'regions']);
    await drain();

    expect(await enqueueDueSyncs(new Date(Date.now() + 25 * hour))).toEqual([id]);
    expect(await tablesOf()).toEqual(['customers', 'events', 'orders', 'regions']);
  });

  it('只有创建时间候选、未确认的表照常全量比对（不带水位线列），大表仍默认每天一次；进湖核对不算待确认水位线（#1404）', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const input = await pgSourceInput(READER);
    await grantOnSource(`
      CREATE TABLE shop.scan_log (id VARCHAR PRIMARY KEY, store text, created_at TIMESTAMP NOT NULL);
      INSERT INTO shop.scan_log SELECT 'S' || i, '门店' || (i % 3), TIMESTAMP '2024-06-01' + i * INTERVAL '1 minute' FROM generate_series(1, 20) i;
      CREATE TABLE shop.scan_big (id VARCHAR PRIMARY KEY, created_at TIMESTAMP NOT NULL);
      INSERT INTO shop.scan_big SELECT 'B' || i, TIMESTAMP '2024-06-01' + i * INTERVAL '1 minute' FROM generate_series(1, 1200) i;
      GRANT SELECT ON shop.scan_log, shop.scan_big TO ${READER.user};`);
    const { id } = await registerSource(engineer, input);
    await selectAllTables(engineer, id);
    await drain();

    const byName = Object.fromEntries((await getSource(engineer, id)).tables.map(t => [t.name, t]));
    expect(byName.scan_log.syncMode).toBe('full_compare');
    expect(byName.scan_log.syncModeNote).toBe('确认前每小时全量比对一次；可确认创建时间作水位线（只能发现新增）');
    // 行数达到大表阈值：仍是全量比对的大表，默认每天一次
    expect(byName.scan_big.syncModeNote).toBe(
      '只有创建时间候选，行数达到 1,000（大表）：确认前每天全量比对一次；可确认创建时间作水位线（只能发现新增）');

    // 进湖核对不把它算作待确认水位线；只有更新时间 / 自增主键候选、未确认的表仍算
    const verifyTask = await verifySource(engineer, id);
    const verifyBy = Object.fromEntries((verifyTask.params.tables as { name: string; reason: string }[]).map(t => [t.name, t]));
    expect(verifyBy.scan_log.reason).toBe('pending_sync');
    expect(verifyBy.scan_big.reason).toBe('pending_sync');
    expect(verifyBy.customers.reason).toBe('needs_watermark');
    expect(verifyBy.orders.reason).toBe('needs_watermark');
    await drain();

    // 手动同步照常带上它：不带 column，全量比对；待确认水位线的 customers / orders 仍不同步
    const task = await syncSource(engineer, id);
    expect(task.params).toMatchObject({
      sourceId: id,
      tables: [
        { name: 'events' }, { name: 'regions' },
        { name: 'scan_big' }, { name: 'scan_log' },
      ],
    });
    expect(JSON.stringify(task.params.tables)).not.toContain('column');
    await drain();
    expect((await historyOf(engineer, id, 'scan_log'))[0]).toMatchObject({ batch: 1, rows: 20, inserted: 20, updated: 0, deleted: 0 });

    const hour = 3_600_000;
    /** 最近一次入队的同步带了哪些表 */
    const tablesOf = async () => {
      const [latest] = (await listTasks(acme)).filter(t => t.kind === 'source.sync');
      return (latest.params.tables as { name: string }[]).map(t => t.name).sort();
    };
    expect(await enqueueDueSyncs(new Date(Date.now() + 1.1 * hour))).toEqual([id]);
    expect(await tablesOf()).toEqual(['regions', 'scan_log']);
    await drain();
    // 大表（scan_big、events）到 24 小时才再次带上
    expect(await enqueueDueSyncs(new Date(Date.now() + 25 * hour))).toEqual([id]);
    expect(await tablesOf()).toEqual(['events', 'regions', 'scan_big', 'scan_log']);
  });

  it('确认创建时间水位线后增量同步：第一次整表读，第二次起空批次、只读回看窗口，比对周期记删除（#1404）', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const input = await pgSourceInput(READER);
    await grantOnSource(`
      CREATE TABLE shop.scan_log (id VARCHAR PRIMARY KEY, store text, created_at TIMESTAMP NOT NULL);
      INSERT INTO shop.scan_log SELECT 'S' || i, '门店' || (i % 3), TIMESTAMP '2024-06-01' + i * INTERVAL '1 minute' FROM generate_series(1, 20) i;
      GRANT SELECT ON shop.scan_log TO ${READER.user};`);
    const { id } = await registerSource(engineer, input);
    await selectAllTables(engineer, id);
    await drain();
    await confirmWatermark(engineer, id, 'scan_log', 'created_at');
    expect((await getSource(engineer, id)).tables.find(t => t.name === 'scan_log')!.syncModeNote).toBe('按 created_at 每小时增量同步');

    // 确认后的第一次同步：水位线字段变了（上一批没有），整表读一次
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'scan_log'))[0]).toMatchObject({
      batch: 1, mode: 'full', rows: 20, inserted: 20, watermarkColumn: 'created_at', watermarkFrom: null, watermarkTo: '2024-06-01 00:20:00',
    });

    // 第二次起按水位线增量：数据没变时产出空批次、只读回看窗口，水位线不变
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'scan_log'))[0]).toMatchObject({
      batch: 2, mode: 'incremental', rows: 0, watermarkFrom: '2024-06-01 00:20:00', readFrom: '2024-06-01 00:05:00', watermarkTo: '2024-06-01 00:20:00',
    });

    // 插一行后增量只多一行
    await grantOnSource(`INSERT INTO shop.scan_log VALUES ('S21', '门店1', TIMESTAMP '2024-07-01 09:00:00')`);
    await sync(engineer, id);
    expect((await historyOf(engineer, id, 'scan_log'))[0]).toMatchObject({ batch: 3, mode: 'incremental', rows: 1, inserted: 1 });
    expect((await bronze(acme, id, 'scan_log', 'id')).filter(r => r._batch === 3).map(r => [r.id, r._op, r.store])).toEqual([['S21', 'insert', '门店1']]);

    // 删一行后到了比对周期：比对主键全集（不再整表比对），源端删除的主键记为删除
    await withEnv({ SOURCE_RECONCILE_HOURS: '0' }, async () => {
      await grantOnSource(`DELETE FROM shop.scan_log WHERE id = 'S3'`);
      await sync(engineer, id);
    });
    const history = await historyOf(engineer, id, 'scan_log');
    expect(history.map(h => 'batch' in h && [h.batch, h.mode, h.rows])).toEqual([[5, 'reconcile', 1], [4, 'incremental', 0], [3, 'incremental', 1], [2, 'incremental', 0], [1, 'full', 20]]);
    expect(history[0]).toMatchObject({ deleted: 1, watermarkTo: '2024-07-01 09:00:00' });
    expect((await bronze(acme, id, 'scan_log', 'id')).filter(r => r._batch === 5).map(r => [r.id, r._op])).toEqual([['S3', 'delete']]);
  });
});

describe.skipIf(!process.env.TEST_MYSQL_URL)('MySQL 数据源同步', () => {
  it('按更新时间增量同步，条件在源端执行', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const { id } = await registerSource(engineer, { ...(await seedMysqlSource()), name: '订单库', ...READER });
    await selectAllTables(engineer, id);
    await drain();
    await confirmWatermark(engineer, id, 'orders', 'updated_at');
    await syncSource(engineer, id);
    await drain();
    expect((await historyOf(engineer, id, 'orders'))[0]).toMatchObject({ batch: 1, rows: 3, watermarkTo: '2024-06-03 10:00:00' });
  });
});

describe.skipIf(!process.env.TEST_MONGO_URL)('MongoDB 数据源同步', () => {
  it('按更新时间与 ObjectId 增量同步；嵌套字段展开成列，已有 _id 的文档记为更新', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const { id } = await registerSource(engineer, { ...(await seedMongoSource()), name: '商城', ...MONGO_USERS.reader });
    await selectAllTables(engineer, id);
    await drain();
    await confirmWatermark(engineer, id, 'customers', 'updated_at');
    await confirmWatermark(engineer, id, 'orders', '_id');
    await syncSource(engineer, id);
    await drain();
    expect((await historyOf(engineer, id, 'customers'))[0]).toMatchObject({ batch: 1, rows: 40 });
    expect((await historyOf(engineer, id, 'orders'))[0]).toMatchObject({ batch: 1, rows: 100 });

    const client = new MongoClient(process.env.TEST_MONGO_URL!);
    try {
      const db = client.db();
      await db.collection('customers').updateOne({ name: '消费者3' }, { $set: { 'address.city': '成都', updated_at: new Date(Date.UTC(2024, 6, 1)) } });
      await db.collection('orders').insertOne({ customer: 3, amount: 1, status: 'paid' });
    } finally {
      await client.close();
    }
    await syncSource(engineer, id);
    await drain();
    const customers = (await bronze(acme, id, 'customers', 'name')).filter(r => r._batch === 2);
    expect(customers.map(r => [r.name, r._op, r.address_city])).toEqual([['消费者3', 'update', '成都']]);
    const orders = (await bronze(acme, id, 'orders', '_id')).filter(r => r._batch === 2);
    expect(orders.map(r => [r.customer, r._op])).toEqual([['3', 'insert']]);
  });
});

describe.skipIf(!process.env.TEST_S3_LAKE_URI)('对象存储上的数据源与数据湖', () => {
  const defaultLakeUri = process.env.PLATFORM_LAKE_URI;
  beforeAll(() => { process.env.PLATFORM_LAKE_URI = process.env.TEST_S3_LAKE_URI; });
  afterAll(() => { process.env.PLATFORM_LAKE_URI = defaultLakeUri; });

  it('源文件与数据湖都在对象存储上时各用各的账号；没有主键的表增量行一律记为新增', async () => {
    const acme = await newTenant('acme');
    const engineer = await memberOf(acme, 'de@acme.com');
    const files = await s3SourceFiles(acme);
    try {
      const { id } = await registerSource(engineer, { ...files.base, name: '文件', ...files.reader });
      await selectAllTables(engineer, id);
      await drain();
      await confirmWatermark(engineer, id, 'customers', 'updated_at');
      await syncSource(engineer, id);
      await drain();
      expect((await historyOf(engineer, id, 'customers'))[0]).toMatchObject({ batch: 1, rows: 20, watermarkTo: '2024-06-01 19:00:00' });

      // 源端重写文件：0 号更新、新增 20 号
      const c = { key: process.env.S3_ACCESS_KEY!, secret: process.env.S3_SECRET_KEY! };
      const instance = await DuckDBInstance.create(':memory:');
      const con = await instance.connect();
      await con.run(`INSTALL httpfs; LOAD httpfs;
        CREATE SECRET (TYPE s3, KEY_ID '${c.key}', SECRET '${c.secret}', REGION '${files.base.region}', ENDPOINT '${files.base.endpoint}', URL_STYLE 'path', USE_SSL false);
        COPY (SELECT i AS customer_id, 'user' || i || '@example.com' AS email,
                     CASE WHEN i = 0 THEN TIMESTAMP '2024-07-01' ELSE TIMESTAMP '2024-06-01' + to_hours(i) END AS updated_at
              FROM range(21) t(i)) TO '${files.base.path}customers.parquet';`);
      con.closeSync();
      instance.closeSync();
      await syncSource(engineer, id);
      await drain();
      const second = (await bronze(acme, id, 'customers', 'customer_id')).filter(r => r._batch === 2);
      expect(second.map(r => [r.customer_id, r._op])).toEqual([['0', 'insert'], ['20', 'insert']]);
    } finally {
      await files.cleanup();
    }
  });
});
