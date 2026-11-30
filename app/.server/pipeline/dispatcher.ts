// app/.server/pipeline/dispatcher.ts —— 调度器：从平台 PG 的队列领取任务，每个任务启动一个独立的工作进程（ADR-0001）。
// 本机同时运行的工作进程不超过 maxWorkers；各租户的并发上限与公平调度由 claimNextTask 保证，可以部署多个调度器。
// 数据湖迁移存储也由调度器执行（在本进程内，要用平台账号读旧前缀、写新前缀），同样占一个名额，先于任务领取。
// 常驻运行时还定期为到期的数据源入队同步与湖中数据核对，为有新变化的租户入队标准层合并，为有到期快照的租户入队快照过期、有到期沙箱表的入队沙箱表过期。
// 任务结束后的钩子（登记快照、告警、入队服务库构建等）登记在 task-hooks.ts（ADR-0052），在 finishTask 之后按表执行
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanupExpiredExports } from '../exports';
import { claimLakeMigration, heartbeatLakeMigrations, runLakeMigration } from '../lake-migration';
import { enqueueDueMerges } from '../merges';
import { enqueueDueRefreshes } from '../refresh';
import { enqueueDueSandboxExpiries } from '../sandbox';
import { enqueueDueExpiries } from '../snapshots';
import { enqueueDueSyncs } from '../source-sync';
import { enqueueDueVerifies } from '../source-verify';
import { refreshStorageUsage } from '../storage-quota';
import { claimNextTask, failStaleTasks, finishTask, heartbeatTasks, setWorkerPid, type ClaimedTask } from '../tasks';
import { runHooks, TASK_HOOKS, type TaskHookTable } from './task-hooks';
import type { WorkerInput, WorkerOutcome } from './worker';

const WORKER_ENTRY = fileURLToPath(new URL('./worker.ts', import.meta.url));

export interface DispatcherOptions {
  /** 本机同时运行的工作进程上限 */
  maxWorkers: number;
  /** 轮询队列、为运行中的任务续期的间隔 */
  pollMs?: number;
  /** 任务超过这个时间没有续期，就认为派发它的调度器已失联 */
  staleAfterMs?: number;
  /** 单个任务的运行时限，超时终止工作进程 */
  timeoutMs?: number;
  /** 常驻运行时检查哪些数据源到了同步或核对周期的间隔 */
  syncCheckMs?: number;
  /** 入队与清理步骤的整体入口：默认用内部的 scheduleSyncs；仅测试注入用（比如卡住超过 staleAfterMs 的入队步骤） */
  syncs?: () => Promise<void>;
  /** 任务结束后的钩子表：默认正式钩子表 TASK_HOOKS；传了就整张替换（缺的 kind 视为没有钩子），测试传假钩子用 */
  hooks?: Partial<TaskHookTable>;
}

// 工作进程只继承运行所需的环境变量（平台 PG 连接串等不在其中）；本租户数据湖的凭据经 IPC 单独传入
const WORKER_ENV_KEYS = [
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'NODE_ENV', 'SystemRoot',
  'SOURCE_SYNC_LOOKBACK_MINUTES', 'SOURCE_SYNC_LOOKBACK_IDS', 'SOURCE_RECONCILE_HOURS', 'SOURCE_CONNECT_TIMEOUT_SECONDS', 'SOURCE_CONNECT_RETRIES',
  'LAKE_CONNECT_TIMEOUT_SECONDS', 'LAKE_CONNECT_RETRIES',
  // 只给测试用的模板版本开关（templates/test-versions.ts）
  'TEMPLATE_TEST_VERSIONS',
];
const workerEnv = () => Object.fromEntries(WORKER_ENV_KEYS.flatMap(k => (process.env[k] === undefined ? [] : [[k, process.env[k]!]])));

interface RunningTask { child: ChildProcess; done: Promise<void>; abort(reason: string): void }

export function createDispatcher({
  maxWorkers, pollMs = 1000, staleAfterMs = 60_000, timeoutMs = 2 * 60 * 60_000, syncCheckMs = 60_000, syncs: injectedSyncs, hooks = TASK_HOOKS,
}: DispatcherOptions) {
  // 参数默认值在体内声明提升之前求值，取不到下面的 scheduleSyncs，所以入队步骤的默认值在体内接
  const syncs = injectedSyncs ?? scheduleSyncs;
  const running = new Map<string, RunningTask>();
  /** 本调度器执行中的数据湖迁移，按领取凭据（claim）索引；abort 让它就此放弃（已被其他调度器接手） */
  const migrations = new Map<string, { done: Promise<void>; abort: AbortController }>();
  const busy = () => running.size + migrations.size;
  let stopped = false;
  let wake: (() => void) | undefined;
  let lastHeartbeat = Date.now();
  /** 本调度器已收尾（.finally 已执行、名额已释放）的任务与迁移总数：runUntilIdle 用它发现 tick 期间释放的名额（#1141） */
  let finished = 0;

  /** 在独立进程中执行一个任务；进程异常退出、超时或被终止都折算成错误 */
  function start(task: ClaimedTask) {
    const child = fork(WORKER_ENTRY, [], { execArgv: ['--import', 'tsx'], env: workerEnv(), stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let outcome: WorkerOutcome | undefined;
    const abort = (reason: string) => {
      outcome ??= { error: reason };
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => abort(`任务超过运行时限（${Math.round(timeoutMs / 60_000)} 分钟），已终止`), timeoutMs);
    if (child.pid) setWorkerPid(task.id, child.pid).catch(e => console.error('[调度器] 记录工作进程失败', e));
    child.on('message', m => { outcome ??= m as WorkerOutcome; });
    child.on('error', e => { outcome ??= { error: `无法启动工作进程：${e.message}` }; });
    const exited = new Promise<void>(resolve => child.on('exit', (code, signal) => {
      clearTimeout(timer);
      outcome ??= { error: `工作进程异常退出（${signal ?? `退出码 ${code}`}）` };
      resolve();
    }));
    const input: WorkerInput = { taskId: task.id, kind: task.kind, params: task.params, lake: task.lake, limits: task.limits, source: task.source, piiSalt: task.piiSalt, servingKey: task.servingKey };
    child.send(input);
    const done = exited
      .then(async () => {
        // 错误已由工作进程抹掉凭据；记进调度器日志，便于在后台排查
        if ('error' in outcome!) console.warn(`[调度器] 任务 ${task.id}（${task.kind}）失败：${outcome.error}`);
        await finishTask(task.id, outcome!);
        // 结束后的钩子（登记快照、告警、入队服务库构建等，ADR-0052）在 finishTask 之后按表执行：registerSnapshot 等要回库读到最终状态
        await runHooks(hooks, task, outcome!);
      })
      .catch(e => console.error(`[调度器] 任务 ${task.id} 结束时出错`, e))
      .finally(() => { finished++; running.delete(task.id); wake?.(); });
    running.set(task.id, { child, done, abort });
  }

  // 领取任务串行进行：进程结束与定时轮询可能同时触发补位
  let filling = Promise.resolve();
  const fill = () => (filling = filling.then(async () => {
    while (!stopped && busy() < maxWorkers) {
      const migration = await claimLakeMigration(staleAfterMs);
      if (!migration) break;
      const abort = new AbortController();
      const done = runLakeMigration(migration, abort.signal)
        .catch(e => console.error(`[调度器] 数据湖迁移 ${migration.id} 出错`, e))
        .finally(() => { finished++; migrations.delete(migration.claim); wake?.(); });
      migrations.set(migration.claim, { done, abort });
    }
    while (!stopped && busy() < maxWorkers) {
      const task = await claimNextTask();
      if (!task) break;
      start(task);
    }
  }));

  /**
   * 续期并终止不该再运行的任务（租户已停用、已被判为失联）。
   * 与平台 PG 失联过久时，其他调度器已把这些任务判为失败：终止全部工作进程，免得超出租户的并发上限
   */
  async function heartbeat() {
    try {
      for (const id of await heartbeatTasks([...running.keys()])) running.get(id)?.abort('任务已终止');
      for (const claim of await heartbeatLakeMigrations([...migrations.keys()])) migrations.get(claim)?.abort.abort();
      lastHeartbeat = Date.now();
    } catch (e) {
      if (Date.now() - lastHeartbeat > staleAfterMs) {
        for (const t of running.values()) t.abort('调度器失联，任务中断');
        for (const m of migrations.values()) m.abort.abort();
      }
      throw e;
    }
  }

  async function tick() {
    await heartbeat();
    await failStaleTasks(staleAfterMs);
    await fill();
  }

  let lastSyncCheck = 0;
  /**
   * 为到期的数据源入队同步，再入队核对（有同步在排队时等下一次检查），然后为有新变化的租户入队合并，为有到期快照的租户入队快照过期、有到期沙箱表的入队沙箱表过期，
   * 再为依赖的实体有新合并的已发布指标、标签与模板入队当天的刷新，然后删掉过了保留期的人群导出文件与到期的下载链接，最后统计存储用量：
   * 每 syncCheckMs 一次，多个调度器同时检查也不会重复入队、重复统计。
   * 每步单独计时，超过 syncCheckMs 的打一行 warn（步骤名与耗时），下次出现时能直接定位；出错照旧抛给调用方
   */
  async function scheduleSyncs() {
    if (Date.now() - lastSyncCheck < syncCheckMs) return;
    lastSyncCheck = Date.now();
    const steps: [string, () => Promise<unknown>][] = [
      ['enqueueDueSyncs', enqueueDueSyncs],
      ['enqueueDueVerifies', enqueueDueVerifies],
      ['enqueueDueMerges', enqueueDueMerges],
      ['enqueueDueExpiries', enqueueDueExpiries],
      ['enqueueDueSandboxExpiries', enqueueDueSandboxExpiries],
      ['enqueueDueRefreshes', enqueueDueRefreshes],
      ['cleanupExpiredExports', cleanupExpiredExports],
      ['refreshStorageUsage', refreshStorageUsage],
    ];
    for (const [name, step] of steps) {
      const startedAt = Date.now();
      await step();
      const took = Date.now() - startedAt;
      if (took > syncCheckMs) console.warn(`[调度器] 入队步骤 ${name} 耗时 ${took} ms，超过 syncCheckMs`);
    }
  }

  /** 每隔 pollMs 或有工作进程结束时醒来 */
  const nap = () => new Promise<void>(resolve => {
    wake = resolve;
    setTimeout(resolve, pollMs);
  });

  return {
    /**
     * 派发到队列里没有可派发的任务、且本调度器派发的任务全部结束为止（测试与一次性运行时使用）。
     * #1141：tick 期间结束的任务会释放租户名额，它调的 wake 会丢（runUntilIdle 那时不在 nap 里），
     * 所以空闲判断除了 busy() 为 0 还要求 tick 期间没有任务结束，有就立刻再 tick 一次，不把排队的下一个任务留在 queued
     */
    async runUntilIdle() {
      for (;;) {
        const before = finished;
        await tick();
        if (busy()) { await nap(); continue; }
        if (finished === before) return;
      }
    },
    /** 持续运行，直到 stop()；之后等入队步骤与运行中的任务结束再返回 */
    async run() {
      // 入队步骤与续期各跑一条循环：入队步骤卡住时续期（tick → heartbeat）不被推迟，运行中的任务不会因此被判「调度器失联」（#1412）。
      // 这条循环睡 pollMs 用裸 setTimeout，不复用 nap()——nap 会覆盖共享的 wake，两条循环抢一个 wake 会丢唤醒
      const syncLoop = (async () => {
        while (!stopped) {
          await syncs().catch(e => console.error('[调度器] 入队到期的同步、核对、合并、快照过期、结果层刷新、清理人群导出或统计存储用量出错', e));
          if (stopped) break;
          await new Promise<void>(resolve => setTimeout(resolve, pollMs));
        }
      })();
      while (!stopped) {
        await tick().catch(e => console.error('[调度器] 轮询出错', e));
        await nap();
      }
      await syncLoop;
      await Promise.all([...[...running.values()].map(t => t.done), ...[...migrations.values()].map(m => m.done)]);
    },
    /** 不再领取新任务 */
    stop() {
      stopped = true;
      wake?.();
    },
  };
}
