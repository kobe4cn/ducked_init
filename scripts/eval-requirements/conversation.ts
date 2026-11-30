// scripts/eval-requirements/conversation.ts —— 按整条对话评测的骨架（#1439，决议 #1429）：在测试库建（或复用）评测租户
// eval-requirements，按黄金集的固定目录灌定义、别名与业务说明（不导入 fmcg 种子），发问之前排空投影刷新任务
// （没跑完时检索得分全 0，judgeAmbiguity 会一律判成追问），再用真实的 assistantTurn 对每道题跑一轮、按本轮 validate_plan 给出的 status 判定过没过。
// 三个入口都可重复执行：setupEvalTenant / seedGoldenCatalog 先查再灌、只补缺的；runConversationCase 模型服务没配置时记 failed 不抛错。
// 题面与期望在 conversation-cases.ts（先 2 道打通全流程），驱动在 runConversationEval（scripts/eval-requirements.ts 的 --conversation 进来）。
// 环境开关在 conversation-env.ts（必须是本文件的第一个 import：source-fixtures 在模块顶层就读连接串）
import './conversation-env';
import pg from 'pg';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import type { CurrentMember } from '../../app/.server/auth';
import { assistantTurn, AssistantError } from '../../app/.server/assistant/loop';
import { catalogFor } from '../../app/.server/assistant/tools';
import { expand } from '../../app/.server/catalog';
import type { PlanMode, PlanStatus } from '../../app/.server/catalog/plan';
import { closeDb, getDb } from '../../app/.server/db/client';
import { migratePlatformDb } from '../../app/.server/db/migrate';
import { dslDefinitions, dslVersions, knowledgeAliases } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition } from '../../app/.server/dsl-definitions';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { currentNotes, saveBusinessNote } from '../../app/.server/business-notes';
import { publishedPlans } from '../../app/.server/mappings';
import { createDispatcher } from '../../app/.server/pipeline/dispatcher';
import { DSL_KINDS, type DslKind } from '../../app/.server/pipeline/dsl';
import { createTenant, tenantIdBySlug } from '../../app/.server/tenants';
import { memberOf } from '../../test/pipeline/fixtures';
import { publishedIdentitySources } from '../../test/pipeline/identity-fixtures';
import type { ConversationCase } from './conversation-cases';
import { CONVERSATION_CASES } from './conversation-cases';
import { CATALOG_INPUT, CONTEXT } from './golden';
import { ALIASES, EXTRA_DEFINITIONS } from './retrieval-catalog';

/** 评测租户的标识（slug 只允许小写字母、数字与连字符） */
export const EVAL_TENANT_SLUG = 'eval-requirements';
/** 每道题每个模型跑几次 */
export const RUNS_PER_MODEL = 3;
/** 发问用的页面（与前端一样传 pathname 与标题，systemPrompt 只把它拼进提示） */
const PAGE = { path: '/app/metrics', title: '指标' };

/** 灌不进去的目录条目与原因（评测租户只有 customer / order / event 的已发布映射，黄金目录里依赖 order_item 的灌不进去） */
export interface Skipped { kind: 'definition' | 'alias'; id: string; reason: string }

/** setupEvalTenant 的结果：提问人是 analyst，skipped 是这次灌目录时跳过的条目（复用时为空） */
export interface EvalTenant { tenantId: string; analyst: CurrentMember; skipped: Skipped[] }

/** 建库（不存在时，照 browser-lab），返回平台库连接串 */
async function ensureDb(url: string): Promise<string> {
  const dbName = new URL(url).pathname.slice(1);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (!rowCount) await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
  } finally {
    await admin.end();
  }
  return url;
}

/** 一条定义在本租户的版本状态：没有行是不存在，publishedVersion 是已发布版本的版本号 */
async function definitionState(tenantId: string, kind: DslKind, key: string) {
  const rows = await getDb().select({ version: dslVersions.version, status: dslVersions.status })
    .from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslVersions.definitionId, dslDefinitions.id))
    .where(and(eq(dslDefinitions.tenantId, tenantId), eq(dslDefinitions.kind, kind), eq(dslDefinitions.key, key)));
  return { exists: rows.length > 0, publishedVersion: rows.find(r => r.status === 'published')?.version ?? null, draftVersion: rows.length ? Math.max(...rows.map(r => r.version)) : null };
}

/** 一个别名是否已经挂着（同目标、同别名、未停用） */
async function hasAlias(tenantId: string, targetId: string, alias: string) {
  const [row] = await getDb().select({ id: knowledgeAliases.id }).from(knowledgeAliases).where(and(
    eq(knowledgeAliases.tenantId, tenantId), eq(knowledgeAliases.targetId, targetId),
    eq(knowledgeAliases.alias, alias), isNull(knowledgeAliases.retiredAt),
  ));
  return Boolean(row);
}

/**
 * 灌黄金目录（导出给测试复用）：定义 → 别名 → 业务说明。可重复执行，只补缺的。
 * 定义：黄金集的 3 条（CATALOG_INPUT.definitions）+ 检索固定目录的 10 条（EXTRA_DEFINITIONS）。入库前先对着黄金上下文
 * 解析 spec（黄金目录与租户目录同源，评测测试保证都过校验），依赖的实体必须有已发布映射——没有映射就没有 silver 表，
 * gold.dsl 算不了（评测租户只灌 customer / order / event 三个实体，order_item 的两条跳过；#1443 补题要明细口径时再决定加源表）。
 * 别名：目标不在本租户目录里（定义被跳过、敏感字段等）就跳过；业务说明：内容相同跳过，不同再存一版。
 */
export async function seedGoldenCatalog(author: CurrentMember, reviewer: CurrentMember): Promise<Skipped[]> {
  const tenantId = author.tenant.id;
  const db = getDb();
  const mapped = new Set((await publishedPlans(db, tenantId)).map(p => p.entity));
  const skipped: Skipped[] = [];
  const definitions: { kind: DslKind; key: string; yaml: string }[] = [
    ...CATALOG_INPUT.definitions!.map(d => ({ kind: d.kind as DslKind, key: d.key, yaml: d.yaml })),
    ...Object.entries(EXTRA_DEFINITIONS).map(([key, d]) => ({ kind: d.kind, key, yaml: d.yaml })),
  ];
  for (const d of definitions) {
    const label = `${d.kind}/${d.key}`;
    const parsed = DSL_KINDS[d.kind].check(d.yaml, CONTEXT);
    if (!parsed.ok) throw new Error(`黄金定义 ${label} 对着黄金上下文过不了校验，先修黄金集（${parsed.issues.length} 个问题）`);
    const missing = [...new Set(DSL_KINDS[d.kind].dependencies(parsed.spec).entities)].filter(e => !mapped.has(e));
    if (missing.length) {
      skipped.push({ kind: 'definition', id: label, reason: `依赖的实体没有已发布映射：${missing.join('、')}（没有 silver 表，gold.dsl 算不了）` });
      continue;
    }
    const state = await definitionState(tenantId, d.kind, d.key);
    if (state.publishedVersion !== null) continue;
    if (!state.exists) await createDefinition(author, d.kind, d.key, d.yaml);
    await publishDefinition(reviewer, d.kind, d.key, state.draftVersion ?? 1);
  }
  // 别名要在定义发布之后灌：指标目标要有已发布的版本才挂得上（assertTarget）
  const catalog = await catalogFor(author);
  for (const [targetId, aliases] of Object.entries(ALIASES)) {
    if (!expand(catalog, targetId)) {
      skipped.push({ kind: 'alias', id: `${targetId}（${aliases.join('、')}）`, reason: '目标不在本租户目录里（定义被跳过、未发布或字段不可见）' });
      continue;
    }
    for (const alias of aliases) {
      if (await hasAlias(tenantId, targetId, alias)) continue;
      await addAlias(author, { targetId, alias });
    }
  }
  // 业务说明：标准实体的字段无条件进目录，三条都能灌；currentNotes 是同一目标的最新一版，内容相同跳过、不同再存一版
  const notes = await currentNotes(db, tenantId);
  for (const [key, note] of CATALOG_INPUT.notes!) {
    const [entity, field] = key.split('.');
    if (!entity || !field) throw new Error(`黄金说明的键 ${key} 不是 entity.field 形状`);
    if (notes.get(key) === note) continue;
    await saveBusinessNote(author, { entity, field, note });
  }
  return skipped;
}

/** 建（或复用）评测租户并灌好目录，发问之前把投影刷新任务排空；返回提问人（analyst）与这次跳过的条目 */
export async function setupEvalTenant(): Promise<EvalTenant> {
  const url = await ensureDb(process.env.PLATFORM_DATABASE_URL!);
  await migratePlatformDb();
  const existing = await tenantIdBySlug(EVAL_TENANT_SLUG).catch(() => null);
  let tenantId: string;
  if (existing === null) {
    // publishedIdentitySources 开通租户（成员 de@ / de2@<slug>.com），登记并同步 crm / loyalty / tracking 三个源，
    // 发布 customer / order（orders: true）/ event 的映射并合并：silver 三张表有数据，gold.dsl 才算得动
    await publishedIdentitySources({ orders: true, slug: EVAL_TENANT_SLUG });
    tenantId = await tenantIdBySlug(EVAL_TENANT_SLUG);
    console.log(`评测库 ${new URL(url).pathname.slice(1)}：新建租户 ${EVAL_TENANT_SLUG}（${tenantId}）`);
  } else {
    tenantId = existing;
    console.log(`评测库 ${new URL(url).pathname.slice(1)}：复用租户 ${EVAL_TENANT_SLUG}（${tenantId}）`);
  }
  // 起草与加知识用 de@（definitions:draft + sources:write），发布用 de2@，提问人是 analyst（MemberOf 不存在就以给定角色加入）
  const author = await memberOf(tenantId, `de@${EVAL_TENANT_SLUG}.com`);
  const reviewer = await memberOf(tenantId, `de2@${EVAL_TENANT_SLUG}.com`);
  const analyst = await memberOf(tenantId, `an@${EVAL_TENANT_SLUG}.test`, 'analyst');
  const skipped = await seedGoldenCatalog(author, reviewer);
  // 投影刷新是排队任务（发布映射合并、发布定义都会入队），没跑完时 rankedSearch 回退到全 0 得分，judgeAmbiguity 一律判成追问
  await createDispatcher({ maxWorkers: 4 }).runUntilIdle();
  return { tenantId, analyst, skipped };
}

/** 一道题跑完一轮后记下的 5 项（AC）：调用了 validate_plan、本轮计划的 mode、status（本轮 validate_plan 给出的）、toolsUsed、有没有退回；模型服务没配置等错误记 failed */
export interface ConversationRun {
  id: string;
  validated: boolean;
  mode: PlanMode | null;
  status: PlanStatus | null;
  retried: boolean;
  toolsUsed: string[];
  failed?: string;
}

/**
 * 对一道题用真实的 assistantTurn 跑一轮（不传 priorPlan，从零开始），返回判定用的 5 项。
 * status 直接用本轮的 turn.planStatus（#1451）：那是 validate_plan 带着本轮歧义判定校出来的，代码判出的追问也在里面；
 * 轮外重新校验拿不到本轮的歧义分组（judgeAmbiguity 只在轮内的 catalog_search 里做），会把判出的追问记成 valid。
 * turn.plan 是本轮 validate_plan 收到的最后一份结构合法的计划；结构不合法（plan 为 undefined）时 mode / status 记 null
 */
export async function runConversationCase(c: ConversationCase, actor: CurrentMember): Promise<ConversationRun> {
  try {
    const turn = await assistantTurn(actor, [{ role: 'user', content: c.question }], PAGE);
    const validated = turn.toolsUsed.includes('validate_plan');
    if (!turn.plan) return { id: c.id, validated, mode: null, status: null, toolsUsed: turn.toolsUsed, retried: turn.retried ?? false };
    return { id: c.id, validated, mode: turn.plan.mode, status: turn.planStatus ?? null, toolsUsed: turn.toolsUsed, retried: turn.retried ?? false };
  } catch (e) {
    if (e instanceof AssistantError) return { id: c.id, validated: false, mode: null, status: null, toolsUsed: [], retried: false, failed: e.message };
    throw e;
  }
}

/** 一道题过没过（AC，决议 #1429 第 3 条，mode 条件按本票的 sandcastle:decided）：调用了 validate_plan；期望的 status 是
 *  needs_clarification 时只要求实际 status 等于它，mode 不查——追问是 validate_plan 按本轮歧义判出的，mode 仍是起草 / 复用时的模式；
 *  否则 mode 必须等于期望，status 不能是 needs_clarification、invalid 或 null（不要求与期望的 status 相等） */
export const passed = (r: ConversationRun, expected: { mode: PlanMode; status: PlanStatus }): boolean => {
  if (!r.validated) return false;
  if (expected.status === 'needs_clarification') return r.status === 'needs_clarification';
  return r.mode === expected.mode && r.status !== null && r.status !== 'needs_clarification' && r.status !== 'invalid';
};

/** 一道题的汇总：这几次里过了几次（AC：按题打印「3 次里过了几次」） */
export const countPassed = (runs: ConversationRun[], expected: { mode: PlanMode; status: PlanStatus }): number =>
  runs.filter(r => passed(r, expected)).length;

/** --conversation 的驱动：建租户灌目录 → 每个模型每道题跑 RUNS_PER_MODEL 次 → 打印与结果文件（out/ 已在 .gitignore）。结束时关掉连接池 */
export async function runConversationEval(modelsArg = ''): Promise<void> {
  const startedAt = new Date();
  const started = Date.now();
  try {
    const { analyst, skipped } = await setupEvalTenant();
    for (const s of skipped) console.log(`跳过 ${s.kind} ${s.id}：${s.reason}`);
    const models = modelsArg
      ? modelsArg.split(',').map(m => m.trim()).filter(Boolean)
      : [process.env.LLM_REASONING_MODEL || process.env.LLM_MODEL || ''].filter(Boolean);
    const configured = ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY'].every(v => process.env[v]);
    if (!configured || !models.length) {
      console.log(`\n对话评测：跳过（${configured ? '没有可用模型名' : '缺少环境变量 LLM_BASE_URL、LLM_MODEL、LLM_API_KEY'}），评测租户已就绪`);
      return;
    }
    console.log(`\n对话评测：模型 ${models.join('、')}，${CONVERSATION_CASES.length} 题 × 每模型 ${RUNS_PER_MODEL} 次`);
    const runsByCase = new Map<string, (ConversationRun & { model: string })[]>();
    for (const model of models) {
      // assistant 用途走 reasoning 档（ADR-0055）：按模型轮流设置 LLM_REASONING_MODEL，resolveRoute 每轮重新读
      process.env.LLM_REASONING_MODEL = model;
      for (const c of CONVERSATION_CASES) {
        const runs = runsByCase.get(c.id) ?? [];
        for (let i = 1; i <= RUNS_PER_MODEL; i++) {
          const r = await runConversationCase(c, analyst);
          runs.push({ ...r, model });
          console.log(`[${model}] ${c.id} 第 ${i} 次：validated ${r.validated}，mode ${r.mode ?? '—'}，status ${r.status ?? '—'}，retried ${r.retried}${r.failed ? `（${r.failed}）` : ''}，tools ${r.toolsUsed.join(' → ') || '—'}`);
        }
        runsByCase.set(c.id, runs);
      }
    }
    const cases = CONVERSATION_CASES.map(c => {
      const runs = runsByCase.get(c.id) ?? [];
      const passes = countPassed(runs, c);
      console.log(`${c.id}（期望 ${c.mode}/${c.status}）：${runs.length} 次里过了 ${passes} 次`);
      return { ...c, runs, passes };
    });
    const outDir = join(import.meta.dirname, 'out');
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `${startedAt.toISOString().replace(/[:.]/g, '-')}-conversation.json`);
    writeFileSync(file, `${JSON.stringify({ startedAt: startedAt.toISOString(), models, tenant: EVAL_TENANT_SLUG, cases }, null, 2)}\n`);
    console.log(`\n结果已写入 ${file}（用时 ${((Date.now() - started) / 60000).toFixed(1)} 分）`);
  } finally {
    await closeDb();
  }
}
