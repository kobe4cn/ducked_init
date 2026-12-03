// scripts/eval-answers.ts —— 结果评测驱动（#1557）：对话评测量「算出来的数对不对」的第二步，在 fmcglab 测试租户（真实目录、
// 真实湖）上逐题跑助手（每题 3 次），取它 draft_query 计划填进工作台的 SQL 在租户湖上执行，和真值库（scripts/fmcg-seed/out/truth.duckdb，
// 与湖同一轮造数）算出的期望比对，记录 选对条目 / SQL 能执行 / 结果与真值一致 三项并写 JSON 报告。
// 用法：pnpm eval:answers --models=qwen4-max [--cases=id1,id2]。缺模型环境变量、真值库或租户时打一句提示后退出（退出码 0）。
// 每题每次的步骤：assistantTurn 提问 → 本轮出了 valid 的 draft_query 计划但没填工作台时，像成员那样追一句「填入工作台」
// （priorPlan 带上，最多 1 次，报告记 followUp）→ runQuery 在湖上执行 → compareResult 与真值比 → goldHit 判选对条目；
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
import { memberOf } from '../test/pipeline/fixtures';
import { ANSWER_CASES, type AnswerCase } from './eval-answers/cases';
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

/** 一次运行的记录（JSON 报告里每题一个数组；infraError 的运行不进分母） */
interface RunRecord {
  selected: string[];
  sql: string | null;
  executed: boolean;
  error: string | null;
  matched: boolean;
  reason: string | null;
  followUp: boolean;
  infraError?: string;
  failed?: string;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const argOf = (name: string) => ARGS.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? '';

/** 一次运行的打印用状态（每题每次运行打一行） */
function statusOf(r: RunRecord): string {
  if (r.infraError) return `基础设施错误：${r.infraError}`;
  if (r.failed) return `失败：${r.failed}`;
  if (r.error === 'no_sql') return '没有 SQL';
  if (!r.executed) return `不能执行（${r.error}）`;
  return r.matched ? '一致' : `不一致（${r.reason}）`;
}

/** 跑一次：提问（必要时追问「填入工作台」）→ 执行 → 比对 → 判选对条目 */
async function runOnce(c: AnswerCase, actor: CurrentMember, truthRows: Record<string, unknown>[]): Promise<RunRecord> {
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
    try {
      const outcome = await runQuery(actor, turn.workbenchSql, undefined, { timeoutMs: 120_000 });
      r.executed = true;
      const verdict = compareResult({ rows: truthRows, dims: c.dims, measures: c.measures }, { columns: outcome.columns, rows: outcome.rows });
      r.matched = verdict.ok;
      r.reason = verdict.reason ?? null;
    } catch (e) {
      if (e instanceof WorkbenchError) {
        r.error = e.message;
        return r;
      }
      throw e;
    }
    return r;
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

async function main(): Promise<void> {
  const startedAt = new Date();
  const started = Date.now();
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
  const modelsArg = argOf('models');
  const models = modelsArg
    ? modelsArg.split(',').map(m => m.trim()).filter(Boolean)
    : [process.env.LLM_REASONING_MODEL || process.env.LLM_MODEL || ''].filter(Boolean);
  const wanted = argOf('cases').split(',').map(s => s.trim()).filter(Boolean);
  const unknown = wanted.filter(id => !ANSWER_CASES.some(c => c.id === id));
  if (unknown.length) throw new Error(`没有这些结果评测题：${unknown.join('、')}`);
  const cases = wanted.length ? wanted.map(id => ANSWER_CASES.find(c => c.id === id)!) : ANSWER_CASES;

  let instance: InstanceType<typeof DuckDBInstance> | null = null;
  let con: DuckDBConnection | null = null;
  try {
    // 真值只算一次：只读真值库，不 ATTACH 湖（湖走 runQuery），同一轮造数才可比
    instance = await DuckDBInstance.create(':memory:');
    con = await instance.connect();
    await con.run(`ATTACH ${lit(TRUTH)} AS t (READ_ONLY)`);
    const truth = new Map<string, Record<string, unknown>[]>();
    for (const c of cases) truth.set(c.id, (await con.runAndReadAll(c.truthSql)).getRowObjectsJson() as Record<string, unknown>[]);

    const report = { startedAt: startedAt.toISOString(), tenant: TENANT, models: [] as { model: string; cases: { id: string; question: string; runs: RunRecord[] }[] }[] };
    for (const model of models) {
      // assistant 用途走 reasoning 档（ADR-0055）：按模型轮流设置 LLM_REASONING_MODEL，resolveRoute 每轮重新读
      process.env.LLM_REASONING_MODEL = model;
      console.log(`\n结果评测：模型 ${model}，${cases.length} 题 × 每题 ${RUNS} 次`);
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
          console.log(`[${model}] ${c.id} 第 ${i} 次：选对 ${goldHit(r.selected, c.gold)} · ${statusOf(r)}${r.followUp ? ' · 追问过「填入工作台」' : ''}`);
        }
        const valid = runs.filter(r => !r.infraError);
        const hits = valid.filter(r => goldHit(r.selected, c.gold)).length;
        const execs = valid.filter(r => r.executed).length;
        const matches = valid.filter(r => r.matched).length;
        const infra = runs.length - valid.length;
        console.log(`[${model}] ${c.id}：选对 ${hits} / ${valid.length} · 能执行 ${execs} / ${valid.length} · 一致 ${matches} / ${valid.length}${infra ? `（基础设施错误 ${infra} 次，未判定）` : ''}`);
        for (const r of valid.filter(r => !r.matched)) {
          console.log(`[${model}] ${c.id} 不一致：${r.reason ?? r.error ?? '—'}${r.sql ? `；SQL：${r.sql.slice(0, 200)}` : ''}`);
        }
        byCase.push({ id: c.id, question: c.question, runs });
        totHits += hits; totExecs += execs; totMatches += matches; totValid += valid.length;
      }
      console.log(`[${model}] 合计：选对 ${totHits} / ${totValid} · 能执行 ${totExecs} / ${totValid} · 一致 ${totMatches} / ${totValid}`);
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
