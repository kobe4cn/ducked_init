// scripts/fmcg-seed/failed-tasks.ts —— setup.ts 的 drain 找失败任务用的查询，单独成模块：setup.ts 有顶层 await 和 parseArgs
// （缺 --tenant 直接 throw），测试 import 它就会执行整个脚本。比较的起点用数据库时间：finished_at 全部由数据库时钟写，
// 两边混用 JS 的 Date.now() 会因时钟偏差误报或漏报。
import { and, eq, gt, sql } from 'drizzle-orm';
import { getDb } from '../../app/.server/db/client';
import { tasks } from '../../app/.server/db/schema';

/** 数据库当前时间。now() 是事务开始时间，这里单独一条语句执行、不包在事务里 */
export async function dbNow(): Promise<Date> {
  const { rows } = await getDb().execute<{ now: Date }>(sql`SELECT now() AS now`);
  return new Date(rows[0]!.now);
}

/** 租户下 status = 'failed' 且 finishedAt 晚于 since 的任务：drain 开始前入队、drain 期间才失败的任务也在内 */
export async function failedTasksSince(tenantId: string, since: Date): Promise<{ kind: string; error: string | null }[]> {
  return getDb().select({ kind: tasks.kind, error: tasks.error }).from(tasks)
    .where(and(eq(tasks.tenantId, tenantId), eq(tasks.status, 'failed'), gt(tasks.finishedAt, since)));
}
