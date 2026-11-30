// 调度器续期与入队步骤的并发接缝：run() 的续期（tick → heartbeat）不排在入队步骤（scheduleSyncs）后面 →
// 入队步骤卡住超过 staleAfterMs 时运行中的任务照常续期、不被判「调度器失联」（#1412）；入队步骤每步单独计时，超过 syncCheckMs 打 warn
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../../app/.server/db/client';
import { createDispatcher } from '../../app/.server/pipeline/dispatcher';
import * as refreshModule from '../../app/.server/refresh';
import { enqueueTask, getTask } from '../../app/.server/tasks';
import * as tasksModule from '../../app/.server/tasks';
import { resetDb } from '../http/harness';
import { newTenant } from './fixtures';

afterAll(async () => { await closeDb(); });

describe('调度器续期不排在入队步骤后面', () => {
  beforeEach(async () => { await resetDb(); });

  it('scheduleSyncs 卡住超过 staleAfterMs 时运行中的任务照常续期，不被判失联', async () => {
    const acme = await newTenant('acme');
    const { id: taskId } = await enqueueTask(acme, 'lake.inventory', {});
    // 让任务停在「DB 里是 running、还在调度器的 running 表里」：工作进程退出后按住 finishTask，
    // 这期间调度器本该一直为它续期（spy 写法照 dispatcher-hooks 的 claimNextTask 一例）
    const originalFinish = tasksModule.finishTask;
    const originalFailStale = tasksModule.failStaleTasks;
    let inFinish = false;
    let releaseFinish!: () => void;
    const held = new Promise<void>(resolve => { releaseFinish = resolve; });
    vi.spyOn(tasksModule, 'finishTask').mockImplementation(async (id, outcome) => {
      inFinish = true;
      await held;
      return originalFinish(id, outcome);
    });
    // 注入的入队步骤（syncs 选项）：任务进 finishTask 前立刻返回，进了以后（只做一次）睡 2×staleAfterMs，
    // 再调原始的 failStaleTasks 模拟另一个调度器判失联（事故里判失败的是 setup.ts 的进程内调度器；
    // 单个调度器自己的 tick 总是先 heartbeat 再 failStaleTasks，自己判不到自己），记下当时的任务状态后放行
    let stalled = false;
    let seen: { status: string; errorMsg: unknown } | undefined;
    const syncs = async () => {
      if (!inFinish || stalled) return;
      stalled = true;
      await new Promise(resolve => setTimeout(resolve, 1000));
      await originalFailStale(500);
      const row = await getTask(taskId);
      seen = { status: row.status, errorMsg: row.errorMsg };
      releaseFinish();
    };
    try {
      const dispatcher = createDispatcher({ maxWorkers: 1, pollMs: 50, staleAfterMs: 500, syncs });
      const run = dispatcher.run();
      await held;
      dispatcher.stop();
      await run;
      // 只断言卡住期间的中间状态：finishTask 不看当前状态直接覆盖，旧代码下最终也会写成 succeeded
      expect(seen?.status).toBe('running');
      expect(seen?.errorMsg).not.toEqual({ key: '调度器失联，任务中断' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('scheduleSyncs 的某一步超过 syncCheckMs 时打一行 warn，带步骤名和耗时', async () => {
    await newTenant('acme');
    // 不注入 syncs，用默认的 scheduleSyncs，只把 enqueueDueRefreshes 放慢到 300 ms（syncCheckMs 的 3 倍）
    vi.spyOn(refreshModule, 'enqueueDueRefreshes').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 300));
      return [];
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dispatcher = createDispatcher({ maxWorkers: 1, pollMs: 50, syncCheckMs: 100 });
    const run = dispatcher.run();
    try {
      // 空库上别的步骤也可能偶发超过 100 ms，只要求有 enqueueDueRefreshes 这一条，不要求只有一条
      await expect.poll(() => warn.mock.calls.some(c => String(c[0]).includes('enqueueDueRefreshes')), { timeout: 5_000 }).toBe(true);
      const line = String(warn.mock.calls.map(c => c[0]).find(m => String(m).includes('enqueueDueRefreshes')));
      expect(line).toContain('入队步骤 enqueueDueRefreshes 耗时');
      expect(line).toMatch(/\d+ ms/);
    } finally {
      dispatcher.stop();
      await run;
      vi.restoreAllMocks();
    }
  });
});
