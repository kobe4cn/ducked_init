// app/.server/workbench.ts —— 数据查询工作台：分析师、数据工程师在 web 请求内对本租户只读挂载的数据湖执行一条只读 SQL（ADR-0036）。
// 只能读标准层 silver、结果层 gold、成员自己的沙箱与别人分享给他的沙箱表（白名单见 pipeline/workbench-engine.ts），最多给出 WORKBENCH_ROWS 行、不导出。
// 查询的挂载用本租户的只读数据库角色与只读对象存储账号，凭据本身写不进 catalog 与存储；
// 把查询结果保存为个人沙箱表时用可写挂载，CREATE 语句由平台拼出、只写进成员自己的 sandbox_<成员>，并在平台库登记（保存后 SANDBOX_TTL_DAYS 天过期）。
// 表的主人可以把沙箱表只读分享给本租户有沙箱权限的成员；每次查询都按被分享人当前的角色与分享登记重新算能读的表，不缓存。
// 表的主人也可以提前删除自己的沙箱表（dropSandboxTable）：在与查询同一把并发锁、可写挂载下把湖里的表改名成保留名（_d 加 8 位十六进制，
// 不再列出、读不到），撤销分享、登记行标记 expiredAt，并按改名后的名字入队 sandbox.expire 清理湖里的表与旧文件，删除后马上可以同名再存（#970、#981）。
// 目录树（listCatalog）用同一套只读凭据挂载、按同一个允许集合列出表与字段，由平台查询，不拿并发锁、不记审计。
// 原始层只给回放后的当前状态：每次挂载都按此刻的数据源名现建内存 catalog 与视图（数据源改名后别名随之变化），敏感列是加盐哈希，
// 采集时像敏感信息的列取自数据源的列统计（与源视图预览同一套规则，ADR-0005）；报错里抹掉盐。
// 每个租户同时只有一个交互查询（PG 事务级 advisory lock，持有到查询结束），不经任务队列、不占正式任务名额；
// 超时或客户端中止请求时 interrupt 本进程里的这个查询。每次查询都记审计（SQL、耗时、行数，失败时加原因），不记查询结果
import { randomBytes } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { DuckDBPreparedStatement } from '@duckdb/node-api';
import { assertCan, can } from './access';
import { recordAudit, type AuditAction, type Tx } from './audit';
import type { CurrentMember } from './auth';
import { getDb, type Db } from './db/client';
import { members, SANDBOX_TTL_DAYS, sandboxShares, sandboxTables, sources, type tenantLakes } from './db/schema';
import { ensureReadOnlyLakeAccess, lakeReady, lakeRow, lakeSpecOf, readOnlyAccessReady, readOnlyLakeSpecOf } from './lake';
import { openTenantLake, redactLakeSecrets, type LakeSpec, type TenantLakeSession } from './pipeline/lake-engine';
import {
  checkWorkbenchSql, listRawTables, listReadableTables, mountRawSources, normalizeWorkbenchSql, runWorkbenchQuery, sandboxSchema, saveSandboxTable,
  WorkbenchSqlError, type CatalogTable, type RawMount, type RawSource, type SandboxAccess, type WorkbenchResult,
} from './pipeline/workbench-engine';
import { enqueueSandboxDrop, lockForSave, sandboxLakeName } from './sandbox';
import { tenantPiiSalt } from './secrets';
import { confirmedTables } from './sources';
import { normalizeEmail } from './tenants';
import { cmpName } from '../lib/compare';
import { looksSensitive } from '../lib/sensitive';

export { SANDBOX_TTL_DAYS } from './db/schema';
export { sandboxSchema } from './pipeline/workbench-engine';

/** 可以展示给成员的错误；删除别人的或已删的沙箱表是 404（不泄露表在与不在），本租户已有查询在运行是 429，其余是 400 */
export class WorkbenchError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 429 = 400) { super(message); }
}

/** 最多给出的行数、默认超时与所用的计算资源 */
export const WORKBENCH_ROWS = 10_000;
export const WORKBENCH_TIMEOUT_MS = 60_000;
const WORKBENCH_LIMITS = { memoryLimitMb: 1024, threads: 2 };

type TenantLake = typeof tenantLakes.$inferSelect;

export interface QueryOutcome extends WorkbenchResult { durationMs: number }

/** 查询被打断的原因与报给成员的说法 */
type Stop = 'timeout' | 'cancel';
/** 拿不到工作台并发锁时报给成员的话（429）：查询、保存与删除共用 */
const WORKBENCH_BUSY = '本租户已有查询在运行，请等它结束后再试';

const STOP_MESSAGES: Record<Stop, (timeoutMs: number) => string> = {
  timeout: timeoutMs => `查询超过 ${timeoutMs / 1000} 秒，已中断`,
  cancel: () => '查询已取消',
};

/**
 * 在本租户只读挂载的数据湖上执行 SQL（还能读成员自己的沙箱与分享给他的表），返回列、前 WORKBENCH_ROWS 行、是否截断与耗时。
 * 本租户已有查询在运行时抛出 429；SQL 不合规、执行出错、超时（timeoutMs）或 signal 中止时抛出 WorkbenchError（报错里抹掉凭据）
 */
export async function runQuery(
  actor: CurrentMember, rawSql: string, signal?: AbortSignal, { timeoutMs = WORKBENCH_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<QueryOutcome> {
  const query = normalizeWorkbenchSql(rawSql);
  return inWorkbench(actor, { signal, timeoutMs, readOnly: true }, async ({ session, throwIfStopped, started, mountAccess }) => {
    const checked = await checkWorkbenchSql(session.con, query, await mountAccess());
    throwIfStopped();
    const read = await runWorkbenchQuery(session.con, checked, { limit: WORKBENCH_ROWS });
    return { ...read, durationMs: Date.now() - started };
  }, (result, durationMs, error) => ({
    action: 'workbench.query',
    detail: { sql: query, durationMs: result?.durationMs ?? durationMs, rows: result?.rows.length ?? 0, truncated: result?.truncated ?? false, ...(error && { error }) },
  }));
}

/**
 * 校验 AI 起草的 SQL（ADR-0043）：与 runQuery 同一套只读挂载、并发锁与白名单，白名单通过后再用 prepare 绑定一次（不执行，
 * 拦下 DuckDB 里没有的函数、不存在的列这类只有绑定才报的错），记审计 workbench.ai_drafted { sql, valid }（不记需求原文；挂载等出错时另带 error），不记 workbench.query。
 * 返回规范化后的 SQL 与没通过白名单或绑定失败的原因（通过时为 null）；挂载出错、超时或已有查询在运行时与 runQuery 一样抛出 WorkbenchError
 */
export async function checkDraftedSql(actor: CurrentMember, rawSql: string): Promise<{ sql: string; problem: string | null }> {
  const query = normalizeWorkbenchSql(rawSql);
  const problem = await inWorkbench(actor, { timeoutMs: WORKBENCH_TIMEOUT_MS, readOnly: true }, async ({ session, mountAccess, redact: redactMessage }) => {
    try {
      const checked = await checkWorkbenchSql(session.con, query, await mountAccess());
      // prepare 只绑定、不执行（绑定不算执行）：对任何语句都成立，包括成员自己写的 EXPLAIN ANALYZE，不用特判前缀
      let stmt: DuckDBPreparedStatement | undefined;
      try {
        stmt = await session.con.prepare(checked.sql);
        return null;
      } finally {
        stmt?.destroySync();
      }
    } catch (e) {
      if (e instanceof WorkbenchSqlError) return e.message;
      // 绑定错误（函数、列不存在等）：转成 problem 让模型换 DuckDB 写法重写；只取第一行，不带 LINE 与插入符
      const message = (e as Error).message;
      if (/^(Parser|Binder|Catalog) Error:/.test(message)) return `SQL 在数据湖上绑定失败：${redactMessage(message.split('\n')[0])}`;
      throw e;
    }
  }, (result, _, error) => ({ action: 'workbench.ai_drafted', detail: { sql: query, valid: result === null, ...(error && { error }) } }));
  return { sql: query, problem };
}

/** 保存好的沙箱表 */
export interface SandboxTable { name: string; rowCount: number; createdAt: Date; expiresAt: Date }
/** 「我的沙箱表」里的一行：另带分享给了谁（邮箱，按字母排序） */
export interface ListedSandboxTable extends SandboxTable { sharedWith: string[] }

/** 别人分享给成员的沙箱表：主人的邮箱、主人的沙箱 schema、表名与过期时间 */
export interface SharedWithMe { owner: string; schema: string; name: string; expiresAt: Date }

/**
 * 把一条 SELECT 的结果存为成员沙箱里的表 name（湖里的 sandbox_<成员>.name；同名表覆盖，过期时间重新从现在算起），返回登记的表。
 * 在本租户可写挂载的数据湖上、与工作台查询同一把并发锁下执行：先按工作台白名单校验（可以读分享来的表），再由平台拼出 CREATE 语句，
 * 目标永远是成员自己的沙箱。
 * 同名表已到期或正在过期清理时拒绝（lockForSave）；主人删除的表入队用的是改名后的名字，删除后马上可以同名再存。
 * 成功、失败都记审计 sandbox.save；出错时与 runQuery 一样抛出 WorkbenchError
 */
export async function saveAsSandbox(
  actor: CurrentMember, name: string, rawSql: string, signal?: AbortSignal, { timeoutMs = WORKBENCH_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<SandboxTable> {
  const query = normalizeWorkbenchSql(rawSql);
  const schema = sandboxSchema(actor.memberId);
  return inWorkbench(actor, { signal, timeoutMs, readOnly: false }, async ({ session, throwIfStopped, tx, mountAccess }) => {
    if (!await lockForSave(tx, actor.tenant.id, actor.memberId, name)) throw new WorkbenchSqlError('这张沙箱表正在删除或清理，请稍后再保存或换个表名');
    const checked = await checkWorkbenchSql(session.con, query, await mountAccess());
    throwIfStopped();
    const rowCount = await saveSandboxTable(session.con, schema, name, checked);
    const now = new Date();
    const values = { rowCount, createdAt: now, expiresAt: new Date(now.getTime() + SANDBOX_TTL_DAYS * 86_400_000), expiredAt: null };
    await tx.insert(sandboxTables).values({ tenantId: actor.tenant.id, memberId: actor.memberId, name, ...values })
      .onConflictDoUpdate({ target: [sandboxTables.tenantId, sandboxTables.memberId, sandboxTables.name], set: values });
    return { name, ...values };
  }, (result, durationMs, error) => ({
    action: 'sandbox.save',
    detail: { name, sql: query, durationMs, rows: result?.rowCount ?? 0, ...(error && { error }) },
  }));
}

/** 成员自己的沙箱表与各自分享给了谁，按表名排序；已过期（到期或主人删除、还没清理完）的不列 */
export async function listSandboxTables(actor: CurrentMember): Promise<ListedSandboxTable[]> {
  assertCan(actor, 'sandbox');
  const db = getDb();
  const tables = await db.select({
    id: sandboxTables.id, name: sandboxTables.name, rowCount: sandboxTables.rowCount, createdAt: sandboxTables.createdAt, expiresAt: sandboxTables.expiresAt,
  }).from(sandboxTables)
    .where(and(eq(sandboxTables.tenantId, actor.tenant.id), eq(sandboxTables.memberId, actor.memberId), isNull(sandboxTables.expiredAt), gt(sandboxTables.expiresAt, new Date())))
    .orderBy(asc(sandboxTables.name));
  const shares = tables.length ? await db.select({ tableId: sandboxShares.tableId, email: members.email }).from(sandboxShares)
    .innerJoin(members, eq(members.id, sandboxShares.memberId))
    .where(inArray(sandboxShares.tableId, tables.map(t => t.id))).orderBy(asc(members.email)) : [];
  return tables.map(({ id, ...t }) => ({ ...t, sharedWith: shares.filter(s => s.tableId === id).map(s => s.email) }));
}

/**
 * 别人分享给成员、还没过期的沙箱表，按主人与表名排序。按当前的成员关系算：成员被移出租户时分享随之删除，
 * 主人与表都限定在本租户；查看者没有沙箱权限，到不了这里
 */
async function sharedToMember(db: Tx | Db, actor: CurrentMember): Promise<SharedWithMe[]> {
  const rows = await db.select({ owner: members.email, ownerId: sandboxTables.memberId, name: sandboxTables.name, expiresAt: sandboxTables.expiresAt })
    .from(sandboxShares)
    .innerJoin(sandboxTables, eq(sandboxTables.id, sandboxShares.tableId))
    .innerJoin(members, and(eq(members.id, sandboxTables.memberId), eq(members.tenantId, actor.tenant.id)))
    .where(and(eq(sandboxShares.memberId, actor.memberId), eq(sandboxTables.tenantId, actor.tenant.id), isNull(sandboxTables.expiredAt)))
    .orderBy(asc(members.email), asc(sandboxTables.name));
  return rows.map(({ ownerId, ...r }) => ({ ...r, schema: sandboxSchema(ownerId) }));
}

/** 别人分享给成员、还没过期的沙箱表（工作台「分享给我的」） */
export async function listSharedWithMe(actor: CurrentMember): Promise<SharedWithMe[]> {
  assertCan(actor, 'sandbox');
  return sharedToMember(getDb(), actor);
}

/** 目录树里的一张表：另带插进 SQL 的引用 lake.<schema>."<表>" 与数据文件在存储前缀下的目录 */
export interface CatalogEntry extends CatalogTable { ref: string; location: string }
/** 目录树里一个数据源的原始层视图：引用是 "<数据源名>"."<表>"；没挂载时 error 是原因、没有表 */
export interface RawCatalogSource { name: string; tables: { name: string; ref: string; columns: { name: string; type: string }[] }[]; error?: string }
/** 工作台目录树：标准层、结果层、我的沙箱、分享给我的，与按数据源名的原始层视图 */
export interface WorkbenchCatalog { silver: CatalogEntry[]; gold: CatalogEntry[]; mine: CatalogEntry[]; shared: CatalogEntry[]; raw: RawCatalogSource[] }

const quoted = (s: string) => `"${s.replaceAll('"', '""')}"`;

/**
 * 成员此刻能读的表与字段、行数、位置（工作台目录树）：用查询同一套只读凭据挂载，按查询同一个允许集合列出，不经白名单。
 * 不拿并发锁、不记审计（不执行成员写的 SQL）。数据湖没初始化或读取出错时抛出 WorkbenchError（报错里抹掉凭据）
 */
export async function listCatalog(actor: CurrentMember): Promise<WorkbenchCatalog> {
  assertCan(actor, 'sandbox');
  const lake = await lakeRow(actor.tenant.id);
  if (!lake || !lakeReady(lake)) throw new WorkbenchError('本租户的数据湖还没有初始化');
  const access = await sandboxAccess(getDb(), actor);
  const salt = await tenantPiiSalt(actor.tenant.id);
  let spec: LakeSpec | undefined;
  let session: TenantLakeSession | undefined;
  try {
    spec = await readOnlySpec(lake);
    session = await openTenantLake(spec, WORKBENCH_LIMITS, undefined, { readOnly: true });
    const raw = await mountRaw(session.con, actor.tenant.id, salt);
    const catalog: WorkbenchCatalog = { silver: [], gold: [], mine: [], shared: [], raw: [] };
    for (const t of await listReadableTables(session.con, access)) {
      const section = t.schema === 'silver' || t.schema === 'gold' ? t.schema : t.schema === access.sandbox ? 'mine' : 'shared';
      catalog[section].push({ ...t, ref: `lake.${t.schema}.${quoted(t.name)}`, location: `${spec.dataPath}${t.schema}/${t.name}/` });
    }
    const views = await listRawTables(session.con, raw.mounted);
    catalog.raw = [
      ...raw.mounted.map(name => ({
        name, tables: views.filter(v => v.catalog === name).map(v => ({ name: v.name, ref: `${quoted(name)}.${quoted(v.name)}`, columns: v.columns })),
      })),
      ...raw.skipped.map(({ name, reason }) => ({ name, tables: [], error: redact(reason, spec, salt) })),
    ].sort((a, b) => cmpName(a.name, b.name));
    return catalog;
  } catch (e) {
    throw new WorkbenchError(`目录读取出错：${redact((e as Error).message, spec, salt)}`);
  } finally {
    session?.close();
  }
}

/** 这次查询能读的沙箱：自己的沙箱 schema 与此刻分享给自己的表 */
async function sandboxAccess(tx: Tx | Db, actor: CurrentMember): Promise<SandboxAccess> {
  const shared = (await sharedToMember(tx, actor)).map(t => ({ schema: t.schema, table: t.name }));
  return { sandbox: sandboxSchema(actor.memberId), shared };
}

/**
 * 在会话 con 里按本租户此刻的数据源名挂上原始层视图（mountRawSources）。每个数据源只给同步范围内、采集过的表：
 * 敏感列清单来自采集的列统计（列名或取值像敏感信息），没采集过的表不知道哪些列敏感，不建视图
 */
async function mountRaw(con: TenantLakeSession['con'], tenantId: string, salt: string): Promise<RawMount> {
  const rows = await getDb().select({ id: sources.id, name: sources.name }).from(sources)
    .where(and(eq(sources.tenantId, tenantId), isNull(sources.deletedAt))).orderBy(asc(sources.name));
  const raw: RawSource[] = await Promise.all(rows.map(async ({ id, name }) => ({
    name,
    sourceId: id,
    tables: (await confirmedTables(tenantId, id)).tables.map(({ table }) => ({
      name: table.name, sensitive: table.columns.filter(c => looksSensitive(c)).map(c => c.name),
    })),
  })));
  return mountRawSources(con, raw, salt);
}

/** 报给成员、写进审计的出错原因：抹掉本租户的凭据与盐 */
const redact = (message: string, spec: LakeSpec | undefined, salt: string) =>
  (spec ? redactLakeSecrets(message, spec) : message).replaceAll(salt, '***');

/**
 * 把自己的沙箱表 name 只读分享给本租户的成员 email（已分享过时不变），记审计 sandbox.share，返回规范化后的邮箱。
 * 没有这张表、表已到期、对方不是本租户成员、没有沙箱权限（查看者）或是自己时抛出 WorkbenchError，不记审计
 */
export async function shareSandboxTable(actor: CurrentMember, name: string, email: string) {
  assertCan(actor, 'sandbox');
  const target = normalizeEmail(email);
  await getDb().transaction(async tx => {
    const table = await ownTable(tx, actor, name);
    if (table.expiresAt <= new Date()) throw new WorkbenchError(`沙箱表 ${name} 已到期，不能分享`);
    const member = await memberByEmail(tx, actor, target);
    if (member.id === actor.memberId) throw new WorkbenchError('不用分享给自己');
    if (!can(member.role, 'sandbox')) throw new WorkbenchError(`${target} 没有沙箱权限，不能分享给他们`);
    await tx.insert(sandboxShares).values({ tableId: table.id, memberId: member.id }).onConflictDoNothing();
    await recordAudit(tx, { tenantId: actor.tenant.id, actor, action: 'sandbox.share', targetType: 'sandbox_table', targetId: table.id, detail: { name, member: target } });
  });
  return target;
}

/** 撤销把自己的沙箱表 name 分享给成员 email，记审计 sandbox.unshare，返回规范化后的邮箱；没有这张表或没有分享给对方时抛出 WorkbenchError */
export async function unshareSandboxTable(actor: CurrentMember, name: string, email: string) {
  assertCan(actor, 'sandbox');
  const target = normalizeEmail(email);
  await getDb().transaction(async tx => {
    const table = await ownTable(tx, actor, name);
    const member = await memberByEmail(tx, actor, target);
    const deleted = await tx.delete(sandboxShares).where(and(eq(sandboxShares.tableId, table.id), eq(sandboxShares.memberId, member.id))).returning();
    if (!deleted.length) throw new WorkbenchError(`沙箱表 ${name} 没有分享给 ${target}`);
    await recordAudit(tx, { tenantId: actor.tenant.id, actor, action: 'sandbox.unshare', targetType: 'sandbox_table', targetId: table.id, detail: { name, member: target } });
  });
  return target;
}

/**
 * 表的主人提前删除自己的沙箱表 name：在与工作台查询同一把并发锁、可写挂载下，把湖里的表改名成保留名（DROPPED_TABLE_NAME：_d 加 8 位十六进制，
 * SHOW TABLES、目录树与查询都不再列出），撤销它的全部分享、登记行直接标记 expiredAt（工作台列表不再列出），
 * 并入队一个 sandbox.expire 按改名后的名字删表、清理湖里的旧文件（ADR-0020）——同名重新保存的新表不受影响；记审计 sandbox.dropped。
 * 只有主人能删（ownTable 只认自己的表）：别人的表（管理员、被分享人也一样）与已删或已到期的表都抛 404，不泄露表在与不在。
 * 工作台忙时与查询一样抛 429
 */
export async function dropSandboxTable(actor: CurrentMember, name: string) {
  const outcome = await inLockedLake(actor, { readOnly: false }, async ({ open, tx }) => {
    const table = await ownTableOr404(tx, actor, name);
    const { session } = await open();
    // 湖里的改名不在 PG 事务里回滚：放在所有可能失败的检查之后、入队与审计之前，改名失败就抛错回滚 PG；
    // PG 提交时失败会留下一张读不到、也没人删的保留名表，可以接受。湖里没有这张表时 IF EXISTS 跳过改名，入队照样用改名后的名字（handler 是 DROP TABLE IF EXISTS）
    const renamed = `${name.slice(0, 53)}_d${randomBytes(4).toString('hex')}`;
    await session.con.run(`ALTER TABLE IF EXISTS lake."${sandboxSchema(actor.memberId)}"."${name}" RENAME TO "${renamed}"`);
    await tx.update(sandboxTables).set({ expiredAt: new Date() }).where(eq(sandboxTables.id, table.id));
    await tx.delete(sandboxShares).where(eq(sandboxShares.tableId, table.id));
    await enqueueSandboxDrop(tx, actor.tenant.id, sandboxLakeName({ memberId: actor.memberId, name: renamed }));
    await recordAudit(tx, { tenantId: actor.tenant.id, actor, action: 'sandbox.dropped', targetType: 'sandbox_table', targetId: table.id, detail: { name } });
  });
  if (outcome.kind === 'busy') throw new WorkbenchError(WORKBENCH_BUSY, 429);
}

/** ownTable 的 404 版本，只在删除时用：没有这张表（或已删、已到期）时抛 404，与不存在报同一句话 */
async function ownTableOr404(tx: Tx, actor: CurrentMember, name: string) {
  const table = await ownTable(tx, actor, name).catch((e: unknown) => {
    throw e instanceof WorkbenchError ? new WorkbenchError(`没有沙箱表 ${name}`, 404) : e;
  });
  if (table.expiresAt <= new Date()) throw new WorkbenchError(`没有沙箱表 ${name}`, 404);
  return table;
}

/** 成员自己还没过期的沙箱表 name 的登记（锁住这一行，与过期标记互斥）；没有时抛出 WorkbenchError */
async function ownTable(tx: Tx, actor: CurrentMember, name: string) {
  const [table] = await tx.select({ id: sandboxTables.id, expiresAt: sandboxTables.expiresAt }).from(sandboxTables)
    .where(and(eq(sandboxTables.tenantId, actor.tenant.id), eq(sandboxTables.memberId, actor.memberId), eq(sandboxTables.name, name), isNull(sandboxTables.expiredAt)))
    .for('update');
  if (!table) throw new WorkbenchError(`没有沙箱表 ${name}`);
  return table;
}

/** 本租户邮箱为 email 的成员；没有时抛出 WorkbenchError（其他租户的成员也一样） */
async function memberByEmail(tx: Tx, actor: CurrentMember, email: string) {
  const [member] = await tx.select({ id: members.id, role: members.role }).from(members)
    .where(and(eq(members.tenantId, actor.tenant.id), eq(members.email, email)));
  if (!member) throw new WorkbenchError(`本租户没有成员 ${email}`);
  return member;
}

/**
 * 工作台并发锁下的一次操作外壳：本租户的数据湖没初始化时抛 WorkbenchError；在一个 PG 事务里拿 pg_try_advisory_xact_lock
 * （拿不到返回 busy，由调用方报 429），work 在锁内执行，open() 按 readOnly 打开本租户的数据湖会话（只读时用只读凭据；
 * 打开与否、何时打开都由 work 决定，打开失败照常抛出，报错里的湖凭据已抹掉），打开过的会话由这里负责关闭。
 * inWorkbench 在这之上加超时、中止与审计；dropSandboxTable 直接用它，不套 workbench 的那层审计
 */
async function inLockedLake<T>(
  actor: CurrentMember,
  { readOnly }: { readOnly: boolean },
  work: (ctx: { open: () => Promise<{ session: TenantLakeSession; spec: LakeSpec }>; tx: Tx }) => Promise<T>,
): Promise<{ kind: 'busy' } | { kind: 'ok'; value: T }> {
  assertCan(actor, 'sandbox');
  const tenantId = actor.tenant.id;
  const lake = await lakeRow(tenantId);
  if (!lake || !lakeReady(lake)) throw new WorkbenchError('本租户的数据湖还没有初始化');
  return getDb().transaction(async tx => {
    const { rows: [{ locked }] } = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtext(${`workbench:${tenantId}`})) AS locked`);
    if (!locked) return { kind: 'busy' as const };
    let session: TenantLakeSession | undefined;
    try {
      const open = async () => {
        const spec = readOnly ? await readOnlySpec(lake) : lakeSpecOf(lake);
        // 挂载失败的报错可能带着湖的凭据（catalog 连接串、对象存储密钥）：在这里抹掉，调用方拿不到 spec 也不会泄露
        session = await openTenantLake(spec, WORKBENCH_LIMITS, undefined, { readOnly })
          .catch((e: unknown) => { throw new Error(redactLakeSecrets((e as Error).message, spec)); });
        return { session, spec };
      };
      return { kind: 'ok' as const, value: await work({ open, tx }) };
    } finally {
      session?.close();
    }
  });
}

/**
 * 工作台的一次操作：拿本租户的并发锁（拿不到抛 429，见 inLockedLake），挂载数据湖（readOnly 时用只读凭据），执行 work，
 * 超时或 signal 中止时 interrupt；work 在两步之间调 throwIfStopped()，挂载或上一步期间已被打断时就此停下。
 * mountAccess() 在会话里挂上原始层视图并给出这次能读的范围（每次操作只调一次）；redact() 遮掉湖凭据与 PII 盐，work 自己把 DuckDB 报错交出去时用。
 * 不论成败都在同一事务里按 audit 给出的动作与详情记审计（error 是展示给成员的原因），失败时抛出 WorkbenchError
 */
async function inWorkbench<T>(
  actor: CurrentMember,
  { signal, timeoutMs, readOnly }: { signal?: AbortSignal; timeoutMs: number; readOnly: boolean },
  work: (ctx: { session: TenantLakeSession; throwIfStopped: () => void; started: number; tx: Tx; mountAccess: () => Promise<SandboxAccess>; redact: (message: string) => string }) => Promise<T>,
  audit: (result: T | undefined, durationMs: number, error: string | undefined) => { action: AuditAction; detail: Record<string, unknown> },
): Promise<T> {
  const tenantId = actor.tenant.id;
  const salt = await tenantPiiSalt(tenantId);
  const outcome = await inLockedLake(actor, { readOnly }, async ({ open, tx }) => {
    const started = Date.now();
    let result: { value: T } | undefined;
    let error: string | undefined;
    let stopped: Stop | undefined;
    let mounted: { session: TenantLakeSession; spec: LakeSpec } | undefined;
    const interrupt = (why: Stop) => { stopped ??= why; mounted?.session.con.interrupt(); };
    const onAbort = () => interrupt('cancel');
    const timer = setTimeout(() => interrupt('timeout'), timeoutMs);
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted) onAbort();
    // 挂载或校验期间到了超时、被中止：interrupt 打断不到还没开始的查询，在这里停下
    const throwIfStopped = () => { if (stopped) throw new Error(stopped); };
    try {
      mounted = await open();
      throwIfStopped();
      const con = mounted.session.con;
      const mountAccess = async () => ({ ...await sandboxAccess(tx, actor), raw: (await mountRaw(con, tenantId, salt)).mounted });
      const spec = mounted.spec;
      result = { value: await work({ session: mounted.session, throwIfStopped, started, tx, mountAccess, redact: message => redact(message, spec, salt) }) };
    } catch (e) {
      error = stopped ? STOP_MESSAGES[stopped](timeoutMs)
        : e instanceof WorkbenchSqlError ? e.message
          : `查询出错：${redact((e as Error).message, mounted?.spec, salt)}`;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    const { action, detail } = audit(result?.value, Date.now() - started, error);
    await recordAudit(tx, { tenantId, actor, action, targetType: 'workbench', detail });
    return result ? { kind: 'ok' as const, value: result.value } : { kind: 'failed' as const, error: error! };
  });
  if (outcome.kind === 'busy') throw new WorkbenchError(WORKBENCH_BUSY, 429);
  const run = outcome.value;
  if (run.kind === 'failed') throw new WorkbenchError(run.error);
  return run.value;
}

/**
 * 只读凭据给出的挂载信息：即使白名单被绕过，写入也会被数据库与存储服务拒绝。
 * 本功能上线前开通的租户还没有只读凭据，在这里补建（出错照常记审计）
 */
async function readOnlySpec(lake: TenantLake) {
  if (readOnlyAccessReady(lake)) return readOnlyLakeSpecOf(lake);
  await ensureReadOnlyLakeAccess(lake.tenantId);
  return readOnlyLakeSpecOf((await lakeRow(lake.tenantId))!);
}
