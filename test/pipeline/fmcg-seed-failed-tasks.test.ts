// scripts/fmcg-seed/failed-tasks.ts 的失败任务查询：setup.ts 的 drain 用它按数据库时钟的 finished_at > since 找这期间失败的任务，
// drain 开始前入队、期间才失败的任务（旧逻辑只看 created_at，会漏掉）也在内；drain 前就已失败、别的租户失败的不在内
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { tasks } from '../../app/.server/db/schema';
import { dbNow, failedTasksSince } from '../../scripts/fmcg-seed/failed-tasks';
import { resetDb } from '../http/harness';
import { newTenant } from './fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

/** 插一条已失败的任务行（数据库层不校验 kind），createdAt / finishedAt 显式给定 */
const insertFailed = (tenantId: string, error: string, createdAt: Date, finishedAt: Date) =>
  getDb().insert(tasks).values({ tenantId, kind: 'silver.merge', status: 'failed', error, createdAt, finishedAt });

describe('failedTasksSince', () => {
  it('按 finished_at > since 找失败任务：drain 前入队、期间才失败与期间新建并失败的都返回，drain 前就已失败的不返回', async () => {
    const acme = await newTenant('acme');
    const since = await dbNow();
    const before = new Date(since.getTime() - 60_000);
    const after = new Date(since.getTime() + 60_000);
    await insertFailed(acme, '期间失败（drain 前入队）', before, after);
    await insertFailed(acme, '期间新建并失败', after, after);
    await insertFailed(acme, 'drain 前就已失败', before, before);
    const errors = (await failedTasksSince(acme, since)).map(f => f.error);
    expect(errors).toHaveLength(2);
    expect(errors).toEqual(expect.arrayContaining(['期间失败（drain 前入队）', '期间新建并失败']));
  });

  it('只看本租户：别的租户这期间失败的任务不返回', async () => {
    const acme = await newTenant('acme');
    const globex = await newTenant('globex');
    const since = await dbNow();
    const after = new Date(since.getTime() + 60_000);
    await insertFailed(globex, '别的租户期间失败', since, after);
    await insertFailed(acme, '本租户期间失败', since, after);
    const errors = (await failedTasksSince(acme, since)).map(f => f.error);
    expect(errors).toEqual(['本租户期间失败']);
  });
});
