// scripts/eval-answers.ts —— 结果评测驱动（#1557）：对话评测量「算出来的数对不对」的第二步，在 fmcglab 测试租户（真实目录、
// 真实湖）上逐题跑助手（每题 3 次），取它 draft_query 计划填进工作台的 SQL 在租户湖上执行，和真值库（scripts/fmcg-seed/out/truth.duckdb，
// 与湖同一轮造数）算出的期望比对，记录 选对条目 / SQL 能执行 / 结果与真值一致 三项并写 JSON 报告。
// --entry=workbench（#1597）改走工作台 AI 起草（draftWorkbenchSql，ADR-0043）：同样的题起草 → 执行 → 与真值比对，默认跑
// WORKBENCH_CASE_IDS 的 4 道；工作台没有对话、没选过条目，不统计「选对条目」（打印与 JSON 都不出这一项），模型判断做不到（422）
// 记成失败原因，不中断整轮。报告写明 entry；不给 --entry 时与原来完全一样。
// 用法：pnpm eval:answers [--entry=assistant|workbench] --models=qwen4-max [--cases=id1,id2]。缺模型环境变量、真值库或租户时
// 打一句提示后退出（退出码 0）。
// 每题每次的步骤（助手入口）：assistantTurn 提问 → 本轮出了 valid 的 draft_query 计划但没调 prefill_workbench 时，像成员那样追一句
// 「填入工作台」（priorPlan 带上，最多 1 次，报告记 followUp）→ runQuery 在湖上执行 → compareResult 与真值比 → goldHit 判选对条目；
// 工作台入口没有追问这一步：draftWorkbenchSql 起草 → 执行与比对同一段共用。
// 模型服务瞬时错误（#1508）原样重跑，最多再跑 2 次，仍失败记 infraError 不进分母。
// 不能 import scripts/eval-requirements/conversation.ts：它的第一个 import 是 conversation-env，会把库切到测试库、湖切到临时目录
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { assistantTurn, AssistantError } from '../app/.server/assistant/loop';
import type { CurrentMember } from '../app/.server/auth';
import { closeDb } from '../app/.server/db/client';
import { LlmError } from '../app/.server/llm';
import { tenantIdBySlug } from '../app/.server/tenants';
import { runQuery, WorkbenchError } from '../app/.server/workbench';
import { draftWorkbenchSql, WorkbenchAiError } from '../app/.server/workbench-ai';
import { memberOf } from '../test/pipeline/fixtures';
import { parseArgs } from './eval-answers/args';
import { ANSWER_CASES, WORKBENCH_CASE_IDS, type AnswerCase } from './eval-answers/cases';
import { compareResult } from './eval-answers/compare';
import { goldHit } from './eval-requirements/gold';

const ARGS = process.argv.slice(2);
/** 每题每个模型跑几次 */
const RUNS = 3;
/** 碰上模型服务瞬时错误时的原样重跑次数（连这次在内 3 次尝试都失败才记基础设施错误），与对话评测一致 */
const INFRA_RETRIES = 2;
const TENANT = 'fmcglab';
const TRUTH = join(import.meta.dirname, 'fmcg-seed', 'out', 'truth.duckdb');
/** 发问用的页面（与产品一致，systemPrompt 只把它拼进提示） */
const PAGE = { path: '/app/metrics', title: '指标' };

/** 一次运行的记录（JSON 报告里每题一个数组；infraError 的运行不进分母）。selected 与 followUp 只有助手入口有
 *  （工作台没有对话、没选过条目，#1597），没参与时不出现在 JSON 里 */
interface RunRecord {
  selected?: string[];
  sql: string | null;
  executed: boolean;
  error: string | null;
  matched: boolean;
  reason: string | null;
  followUp?: boolean;
  infraError?: string;
  failed?: string;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** 一次运行的打印用状态（每题每次运行打一行） */
function statusOf(r: RunRecord): string {
  if (r.infraError) return `基础设施错误：${r.infraError}`;
  if (r.failed) return `失败：${r.failed}`;
  if (r.error === 'no_sql') return '没有 SQL';
  if (!r.executed) return `不能执行（${r.error}）`;
  return r.matched ? '一致' : `不一致（${r.reason}）`;
}

/** 执行与比对（两个入口共用，#1597）：runQuery 在湖上执行 → compareResult 与真值比；WorkbenchError 记进 error 不往上抛 */
async function executeAndCompare(actor: CurrentMember, sql: string, c: AnswerCase, truthRows: Record<string, unknown>[]) {
  try {
    const outcome = await runQuery(actor, sql, undefined, { timeoutMs: 120_000 });
    const verdict = compareResult({ rows: truthRows, dims: c.dims, measures: c.measures }, { columns: outcome.columns, rows: outcome.rows });
    return { executed: true, error: null, matched: verdict.ok, reason: verdict.reason ?? null };
  } catch (e) {
    if (e instanceof WorkbenchError) return { executed: false, error: e.message, matched: false, reason: null };
    throw e;
  }
}

/** 跑一次助手入口：提问（必要时追问「填入工作台」）→ 执行 → 比对 → 判选对条目 */
async function runOnceAssistant(c: AnswerCase, actor: CurrentMember, truthRows: Record<string, unknown>[]): Promise<RunRecord> {
  try {
    let turn = await assistantTurn(actor, [{ role: 'user', content: c.question }], PAGE);
    let followUp = false;
    // 本轮出了 valid 的 draft_query 计划但没调 prefill_workbench（决议 #1557 sandcastle:decided）：像成员那样再追一句
    // 「填入工作台」（带上 priorPlan），最多 1 次；产品里一轮出计划、下一轮填 SQL 是正常路径
    if (turn.plan?.mode === 'draft_query' && turn.planStatus === 'valid' && !turn.workbenchSql) {
      followUp = true;
      turn = await assistantTurn(actor, [
        { role: 'user', content: c.question },
        { role: 'assistant', content: turn.reply },
        { role: 'user', content: '填入工作台' },
      ], PAGE, turn.plan);
    }
    const r: RunRecord = {
      selected: turn.plan?.selected.map(s => s.id) ?? [],
      sql: turn.workbenchSql ?? null,
      executed: false,
      error: null,
      matched: false,
      reason: null,
      followUp,
    };
    // ERROR_REPLY 的 modelError 是 transient 的 LlmError 时是模型服务瞬时错误（#1508）：交给驱动重跑，不按半截结果判
    if (turn.modelError?.transient) return { ...r, infraError: turn.modelError.message };
    if (!turn.workbenchSql) {
      r.error = 'no_sql';
      return r;
    }
    return { ...r, ...await executeAndCompare(actor, turn.workbenchSql, c, truthRows) };
  } catch (e) {
    if (e instanceof AssistantError) {
      // 422 的 cause 是 transient 的 LlmError 时同样是瞬时错误（#1508）：记 infraError 交给驱动重跑；其余记 failed
      const cause = e.cause;
      const base = { selected: [] as string[], sql: null, executed: false, error: null as string | null, matched: false, reason: null, followUp: false };
      if (cause instanceof LlmError && cause.transient) return { ...base, infraError: cause.message };
      return { ...base, error: e.message, failed: e.message };
    }
    throw e;
  }
}

/** 跑一次工作台入口（#1597）：draftWorkbenchSql 起草 → 执行 → 比对。没有对话与选条目，selected / followUp 不进记录；
 *  模型判断做不到、SQL 没过校验等 422 记 failed 不中断整轮；cause 是 transient 的 LlmError（#1597 起带出）是瞬时错误，记 infraError 交驱动重跑 */
async function runOnceWorkbench(c: AnswerCase, actor: CurrentMember, truthRows: Record<string, unknown>[]): Promise<RunRecord> {
  const base = { sql: null as string | null, executed: false, error: null as string | null, matched: false, reason: null as string | null };
  try {
    const { sql } = await draftWorkbenchSql(actor, c.question);
    return { ...base, sql, ...await executeAndCompare(actor, sql, c, truthRows) };
  } catch (e) {
    if (e instanceof WorkbenchAiError) {
      const cause = e.cause;
      if (cause instanceof LlmError && cause.transient) return { ...base, infraError: cause.message };
      return { ...base, failed: e.message };
    }
    throw e;
  }
}

async function main(): Promise<void> {
  const startedAt = new Date();
  const started = Date.now();
  // 参数先解析（纯函数，#1597）：--entry 不认的值直接报错，不等到连了库才失败
  const { entry, models: wantedModels, caseIds } = parseArgs(ARGS);
  const unknown = caseIds.filter(id => !ANSWER_CASES.some(c => c.id === id));
  if (unknown.length) throw new Error(`没有这些结果评测题：${unknown.join('、')}`);
  // 前置检查：缺哪样都打一句提示后退出，不报错（退出码保持 0）
  const missing = ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY'].filter(k => !process.env[k]);
  if (missing.length) {
    console.log(`结果评测：跳过（缺少环境变量 ${missing.join('、')}）`);
    return;
  }
  if (!existsSync(TRUTH)) {
    console.log(`结果评测：跳过（找不到真值库 ${TRUTH}，先跑 scripts/fmcg-seed/seed.ts 生成）`);
    return;
  }
  const tenantId = await tenantIdBySlug(TENANT).catch(() => null);
  if (!tenantId) {
    console.log(`结果评测：跳过（库里没有租户 ${TENANT}，先跑 scripts/fmcg-seed/setup.ts）`);
    return;
  }
  const actor = await memberOf(tenantId, `an@${TENANT}.test`, 'analyst');
  const models = wantedModels.length
    ? wantedModels
    : [process.env.LLM_REASONING_MODEL || process.env.LLM_MODEL || ''].filter(Boolean);
  // 工作台入口默认只跑 WORKBENCH_CASE_IDS 的 4 道（#1597），助手入口照旧全部
  const pool = entry === 'workbench' ? WORKBENCH_CASE_IDS : ANSWER_CASES.map(c => c.id);
  const cases = (caseIds.length ? caseIds : [...pool]).map(id => ANSWER_CASES.find(c => c.id === id)!);
  const runOnce = entry === 'workbench' ? runOnceWorkbench : runOnceAssistant;

  let instance: InstanceType<typeof DuckDBInstance> | null = null;
  let con: DuckDBConnection | null = null;
  try {
    // 真值只算一次：只读真值库，不 ATTACH 湖（湖走 runQuery），同一轮造数才可比
    instance = await DuckDBInstance.create(':memory:');
    con = await instance.connect();
    await con.run(`ATTACH ${lit(TRUTH)} AS t (READ_ONLY)`);
    const truth = new Map<string, Record<string, unknown>[]>();
    for (const c of cases) truth.set(c.id, (await con.runAndReadAll(c.truthSql)).getRowObjectsJson() as Record<string, unknown>[]);

    const report = { startedAt: startedAt.toISOString(), entry, tenant: TENANT, models: [] as { model: string; cases: { id: string; question: string; runs: RunRecord[] }[] }[] };
    for (const model of models) {
      // assistant 与 workbench_draft 两个用途都走 reasoning 档（ADR-0055）：按模型轮流设置 LLM_REASONING_MODEL，resolveRoute 每轮重新读
      process.env.LLM_REASONING_MODEL = model;
      console.log(`\n结果评测${entry === 'workbench' ? '（工作台入口，#1597）' : ''}：模型 ${model}，${cases.length} 题 × 每题 ${RUNS} 次`);
      const byCase: { id: string; question: string; runs: RunRecord[] }[] = [];
      let totHits = 0, totExecs = 0, totMatches = 0, totValid = 0;
      for (const c of cases) {
        const runs: RunRecord[] = [];
        // 串行执行：同一租户同时只能有一个工作台查询，否则 429
        for (let i = 1; i <= RUNS; i++) {
          let r = await runOnce(c, actor, truth.get(c.id)!);
          for (let redo = 1; r.infraError && redo <= INFRA_RETRIES; redo++) {
            console.log(`[${model}] ${c.id} 第 ${i} 次（基础设施错误重跑 ${redo}）：${r.infraError}`);
            r = await runOnce(c, actor, truth.get(c.id)!);
          }
          runs.push(r);
          const hitPrefix = entry === 'assistant' ? `选对 ${goldHit(r.selected ?? [], c.gold)} · ` : '';
          console.log(`[${model}] ${c.id} 第 ${i} 次：${hitPrefix}${statusOf(r)}${r.followUp ? ' · 追问过「填入工作台」' : ''}`);
        }
        const valid = runs.filter(r => !r.infraError);
        const hits = entry === 'assistant' ? valid.filter(r => goldHit(r.selected ?? [], c.gold)).length : 0;
        const execs = valid.filter(r => r.executed).length;
        const matches = valid.filter(r => r.matched).length;
        const infra = runs.length - valid.length;
        const hitPrefix = entry === 'assistant' ? `选对 ${hits} / ${valid.length} · ` : '';
        console.log(`[${model}] ${c.id}：${hitPrefix}能执行 ${execs} / ${valid.length} · 一致 ${matches} / ${valid.length}${infra ? `（基础设施错误 ${infra} 次，未判定）` : ''}`);
        for (const r of valid.filter(r => !r.matched)) {
          console.log(`[${model}] ${c.id} 不一致：${r.reason ?? r.error ?? '—'}${r.sql ? `；SQL：${r.sql.slice(0, 200)}` : ''}`);
        }
        byCase.push({ id: c.id, question: c.question, runs });
        totHits += hits; totExecs += execs; totMatches += matches; totValid += valid.length;
      }
      const hitPrefix = entry === 'assistant' ? `选对 ${totHits} / ${totValid} · ` : '';
      console.log(`[${model}] 合计：${hitPrefix}能执行 ${totExecs} / ${totValid} · 一致 ${totMatches} / ${totValid}`);
      report.models.push({ model, cases: byCase });
    }

    const outDir = join(import.meta.dirname, 'eval-requirements', 'out');
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `${startedAt.toISOString().replace(/[:.]/g, '-')}-answers.json`);
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`\n结果已写入 ${file}（用时 ${((Date.now() - started) / 60000).toFixed(1)} 分）`);
  } finally {
    // 不关 DuckDB 进程不会退出（写法照 scripts/fmcg-seed/verify.ts 末尾）；连接池在文件末尾关
    con?.closeSync();
    instance?.closeSync();
  }
}

// 缺租户的提前退出与未知题 id 也要关连接池（tenantIdBySlug 已经建了池），否则进程要等空闲连接超时才退出
await main().finally(closeDb);
