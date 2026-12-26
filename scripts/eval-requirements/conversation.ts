// scripts/eval-requirements/conversation.ts —— 按整条对话评测的骨架（#1439，决议 #1429）：在测试库建（或复用）评测租户
// eval-requirements，按黄金集的固定目录灌定义、别名与业务说明（不导入 fmcg 种子），发问之前排空投影刷新任务
// （没跑完时检索得分全 0，judgeAmbiguity 会一律判成追问），再用真实的 assistantTurn 对每道题跑一轮（带 followup 的追问题跑两轮、按第二轮）、按本轮 validate_plan 给出的 status 判定过没过。
// 三个入口都可重复执行：setupEvalTenant / seedGoldenCatalog 先查再灌、只补缺的；runConversationCase 模型服务没配置时记 failed 不抛错。
// 题面与期望在 conversation-cases.ts（#1452 起 14 道，#1525 起带一道追问题、正好 15 道）与 real-cases.ts（#1507 起从对话采来的真实题，调优 / 留出），
// 驱动在 runConversationEval（scripts/eval-requirements.ts 的 --conversation 进来）。
// 环境开关在 conversation-env.ts（必须是本文件的第一个 import：source-fixtures 在模块顶层就读连接串）
import './conversation-env';
import pg from 'pg';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import type { CurrentMember } from '../../app/.server/auth';
import { missedPlan } from '../../app/.server/assistant/no-plan';
import { assistantTurn, AssistantError } from '../../app/.server/assistant/loop';
import { catalogFor } from '../../app/.server/assistant/tools';
import { expand } from '../../app/.server/catalog';
import type { PlanIssue, PlanMode, PlanStatus, PlanStep } from '../../app/.server/catalog/plan';
import { closeDb, getDb } from '../../app/.server/db/client';
import { migratePlatformDb } from '../../app/.server/db/migrate';
import { dslDefinitions, dslVersions, knowledgeAliases } from '../../app/.server/db/schema';
import { createDefinition, publishDefinition, saveDslDraft } from '../../app/.server/dsl-definitions';
import { addAlias } from '../../app/.server/knowledge/aliases';
import { claimHistory, saveClaim } from '../../app/.server/knowledge/claims';
import { currentNotes, saveBusinessNote } from '../../app/.server/business-notes';
import { LlmError } from '../../app/.server/llm';
import { publishedPlans } from '../../app/.server/mappings';
import { createDispatcher } from '../../app/.server/pipeline/dispatcher';
import { DSL_KINDS, type DslKind } from '../../app/.server/pipeline/dsl';
import { createTenant, tenantIdBySlug } from '../../app/.server/tenants';
import { memberOf } from '../../test/pipeline/fixtures';
import { publishedIdentitySources } from '../../test/pipeline/identity-fixtures';
import type { ConversationCase } from './conversation-cases';
import { summarizeGold, type GoldSummary } from './gold';
import { pickConversationCases, type CaseGroup } from './real-cases';
import { CATALOG_INPUT, CONTEXT } from './golden';
import { ALIASES, EXTRA_DEFINITIONS } from './retrieval-catalog';

/** 评测租户的标识（slug 只允许小写字母、数字与连字符） */
export const EVAL_TENANT_SLUG = 'eval-requirements';
/** 每道题每个模型跑几次 */
export const RUNS_PER_MODEL = 3;
/** 一次运行碰上模型服务瞬时错误（#1508）时的原样重跑次数：连这次在内 3 次尝试都失败才记基础设施错误 */
export const INFRA_RETRIES = 2;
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

/** 一条定义在本租户的版本状态：没有行是不存在，publishedVersion 是最高已发布版本号（旧版本发布后仍保留 published 状态，取最大值；
 *  查询没有 ORDER BY，find 会撞上任意一行），draftVersion 是最大版本号（含已发布的）。
 *  seedEvalExtras 与测试用：先查再灌，保证额外种子可重复执行 */
export async function definitionState(tenantId: string, kind: DslKind, key: string) {
  const rows = await getDb().select({ version: dslVersions.version, status: dslVersions.status })
    .from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslVersions.definitionId, dslDefinitions.id))
    .where(and(eq(dslDefinitions.tenantId, tenantId), eq(dslDefinitions.kind, kind), eq(dslDefinitions.key, key)));
  const published = rows.filter(r => r.status === 'published').map(r => r.version);
  return { exists: rows.length > 0, publishedVersion: published.length ? Math.max(...published) : null, draftVersion: rows.length ? Math.max(...rows.map(r => r.version)) : null };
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

/** gmv_365d 的 YAML：照 EXTRA_DEFINITIONS 里 revenue_365d 的形状去掉 status 过滤（GMV 含退款单）。v2 只把窗口改按支付时间；
 *  说明写明不扣退款，不挂 GMV 别名；「营收」别名只在评测租户挂（#1486，seedEvalExtras），不进 retrieval-catalog 的 ALIASES，
 *  所以不改检索黄金集的基线（决议 #1443 第 4 条） */
const gmv365dYaml = (windowField: 'created_at' | 'paid_at') => `base: order
measure: { agg: sum, field: amount }
description: 近一年 GMV（不扣退款）
window: { field: ${windowField}, days: 365 }
`;

/**
 * 评测租户的额外种子（#1452，决议 #1443 第 4 条）：PL1、PL6、PL7 要用的口径声明与 gmv_365d 条目。只灌进评测租户、不进 EXTRA_DEFINITIONS
 * （放进去会改动检索黄金集的基线），每步先查再灌、可重复执行：
 * - revenue_365d 存「扣除退款=是」「含税=是」（PL1 靠它直接复用，PL6 的「不含税」与它不相容）；
 * - gmv_365d（新建）：发布 v1 → 存「扣除退款=否」→ 存 v2 草稿（窗口改按支付时间）→ 发布 v2。
 *   声明必须赶在 v2 发布之前存：依据记的是当时的 v1，v2 发布后哈希对不上、读取时才判待复核（PL7 的前提）；
 *   第二遍 v2 已发布、声明已存，两步都跳过——声明不会重存（重存会把依据刷成 v2、变回已确认），也不会再发布。
 * - revenue_365d、gmv_365d 挂「营收」别名，与 fmcg 种子一致（#1486，PL4）：只灌评测租户、不进 EXTRA_DEFINITIONS 的 ALIASES，
 *   检索黄金集读纯函数构造的目录、不读库，所以基线不变（决议 #1443 第 4 条）；先查再灌，第二遍跳过。
 */
export async function seedEvalExtras(author: CurrentMember, reviewer: CurrentMember): Promise<void> {
  const tenantId = author.tenant.id;
  const db = getDb();
  const hasClaim = async (targetId: string, type: string, value: string) =>
    (await claimHistory(db, tenantId, targetId)).some(c => c.type === type && c.value === value);
  // PL1、PL6：revenue_365d 的两条声明（同类同取值已存过就跳过）
  for (const [type, value] of [['refund_deducted', 'yes'], ['tax_included', 'yes']] as const) {
    if (!(await hasClaim('metric:revenue_365d', type, value))) {
      await saveClaim(author, { targetId: 'metric:revenue_365d', type, value });
    }
  }
  // PL7：gmv_365d 的 v1、声明与 v2（顺序不能换，声明要记在 v1 上的依据）
  const gmv = await definitionState(tenantId, 'metric', 'gmv_365d');
  if (!gmv.exists) await createDefinition(author, 'metric', 'gmv_365d', gmv365dYaml('created_at'));
  if (gmv.publishedVersion === null) await publishDefinition(reviewer, 'metric', 'gmv_365d', gmv.draftVersion ?? 1);
  if (!(await hasClaim('metric:gmv_365d', 'refund_deducted', 'no'))) {
    await saveClaim(author, { targetId: 'metric:gmv_365d', type: 'refund_deducted', value: 'no' });
  }
  if (gmv.publishedVersion === null || gmv.publishedVersion < 2) {
    await saveDslDraft(author, 'metric', 'gmv_365d', gmv365dYaml('paid_at'));
    await publishDefinition(reviewer, 'metric', 'gmv_365d', 2);
  }
  // 「营收」别名（#1486，PL4）：照 seedGoldenCatalog 的写法先查再灌。别名要在定义发布后挂（assertTarget 要求指标有已发布版本）：
  // revenue_365d 由 seedGoldenCatalog 发布、gmv_365d 上面刚发完 v2，所以放在函数末尾；不挂 GMV 别名（PL7 要的就是没有）
  for (const targetId of ['metric:revenue_365d', 'metric:gmv_365d']) {
    if (!(await hasAlias(tenantId, targetId, '营收'))) await addAlias(author, { targetId, alias: '营收' });
  }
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
  // 口径声明与 gmv_365d（PL1、PL6、PL7 要用）也只补缺的；发布定义会入队投影刷新与 gold.dsl，下面统一排空
  await seedEvalExtras(author, reviewer);
  // 投影刷新是排队任务（发布映射合并、发布定义都会入队），没跑完时 rankedSearch 回退到全 0 得分，judgeAmbiguity 一律判成追问
  await createDispatcher({ maxWorkers: 4 }).runUntilIdle();
  return { tenantId, analyst, skipped };
}

/** 一道题跑完一轮（带 followup 的题是追问后的第二轮，#1525）记下的判定项（AC）：调用了 validate_plan、本轮计划的 mode、status（本轮 validate_plan 给出的）、toolsUsed、有没有退回，
 *  另加 #1452 的两项——计划里有没有未确认的假设、排除的口径都有哪些 id；#1466 的四项——本轮有没有新检索过（searched，与兜底共用
 *  missedPlan 的入参）、最后一次 validate_plan 的问题码（issues，结构不合法时也记）、计划选中的条目 id（selected）、退回原因
 *  （retryReason，报告里 null 显示「无」）；#1503 的一项——计划步骤里被 sum / avg 的条目 id（aggregated，PL5 的 notAggregated 断言用）；
 *  #1675 的一项——validate_plan 输出计划里的问题（questions，代码没判追问时是模型自己写的；报告里空列表显示「—」）；模型服务没配置等错误记 failed */
export interface ConversationRun {
  id: string;
  validated: boolean;
  mode: PlanMode | null;
  status: PlanStatus | null;
  retried: boolean;
  toolsUsed: string[];
  /** validate_plan 收到的计划里有没有 confirmed 为 false 的 assumption（#1438 起代码一律把模型填的 confirmed 改成 false） */
  unconfirmed: boolean;
  /** 计划 excluded 里的条目 id（检索到但没选的口径） */
  excluded: string[];
  /** 本轮新检索过条目（#1466）：开局从 priorPlan 预填的不算，noPlan 计数与兜底（missedPlan）用同一个判断 */
  searched: boolean;
  /** 本轮最后一次 validate_plan 的问题码（#1466）：path 的数字下标换成 *、带 kind 时加 #hidden 后缀，去重保序；结构不合法时也记 */
  issues: string[];
  /** 本轮计划的 selected[].id（#1466） */
  selected: string[];
  /** 计划步骤里被 sum / avg 的条目 id（#1503）：沿 aggregate(sum / avg) 步骤的 inputs 追到的条目（追不到步骤的 id 就是条目）；没出计划为空 */
  aggregated: string[];
  /** 本轮计划的 questions（#1675）：validate_plan 输出的计划（planOut）里的问题——代码判了追问时换成代码出的问题，否则是模型
   *  自己写的（去掉已答的）。#1501 的收口把「status 判 valid 却带着问题」收成 needs_clarification，报告里凭它看模型多写了什么问题；
   *  没出计划为空 */
  questions: string[];
  /** 本轮的退回原因（#1466）：no_plan 是没出计划卡、extra_ask 是多余追问，没退回过为 null */
  retryReason: 'no_plan' | 'extra_ask' | null;
  /** 模型服务的瞬时错误（#1508，transient 的 LlmError）：这次运行不算通过也不算不通过、不进四项计数，驱动原样重跑；
   *  仍失败时有效运行不足 3 次的题标「未判定」。与 failed 分开：failed 是模型 / 配置失败，照旧算 */
  infraError?: string;
  failed?: string;
}

/** 问题清单压成问题码（#1466）：PlanIssue 没有 code 字段，用 path 把数字下标段换成 *（selected.0.version → selected.*.version），
 *  带 kind 时加 #hidden 后缀，去重保序。不用 message：它会随界面语言翻译（ADR-0060），也是对话原文之外的内容、不进日志 */
const issueCodes = (issues: PlanIssue[]): string[] => {
  const codes: string[] = [];
  for (const { path, kind } of issues) {
    const code = `${path.split('.').map(seg => /^\d+$/.test(seg) ? '*' : seg).join('.')}${kind ? `#${kind}` : ''}`;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
};

/**
 * 对一道题用真实的 assistantTurn 跑一轮（不传 priorPlan，从零开始），返回判定用的各项。
 * 题带 followup（#1525）时再跑第二轮：history 带第一轮回复、传第一轮的 plan 作 priorPlan（不传 answered——那是成员
 * 点选候选按钮的路径，路由在文字回答时也不传），各项按第二轮记——期望的 mode / status / gold 也是第二轮的。
 * status 直接用本轮的 turn.planStatus（#1451）：那是 validate_plan 带着本轮歧义判定校出来的，代码判出的追问也在里面；
 * 轮外重新校验拿不到本轮的歧义分组（judgeAmbiguity 只在轮内的 catalog_search 里做），会把判出的追问记成 valid。
 * turn.plan 是本轮 validate_plan 收到的最后一份结构合法的计划；结构不合法（plan 为 undefined）时 mode / status 记 null；
 * 模型服务的瞬时错误（#1508）——ERROR_REPLY 带回的 modelError 或 422 的 AssistantError 的 cause 是 transient 的 LlmError——
 * 记 infraError（错误文字）不记 failed：这次运行不算通过也不算不通过，由驱动原样重跑
 */
export async function runConversationCase(c: ConversationCase, actor: CurrentMember): Promise<ConversationRun> {
  /** 计划步骤里被 sum / avg 的条目 id（#1503，PL5 的 notAggregated 断言用）：在 aggregate(sum / avg) 步骤上沿 inputs 逐步往回追，
   *  追到的每个 id 不是步骤就是条目（结构检查保证只引用前面的步骤或条目，天然无环），条目直接记、步骤继续追它的 inputs */
  const aggregatedOf = (steps: PlanStep[]): string[] => {
    const byId = new Map(steps.map(s => [s.id, s]));
    const reach = (id: string, seen: Set<string>): string[] => {
      if (seen.has(id)) return [];
      seen.add(id);
      const at = byId.get(id);
      return at === undefined ? [id] : at.inputs.flatMap(dep => reach(dep, seen));
    };
    return [...new Set(steps
      .filter(s => s.action === 'aggregate' && (s.agg === 'sum' || s.agg === 'avg'))
      .flatMap(s => s.inputs.flatMap(dep => reach(dep, new Set()))))];
  };
  try {
    /** 从 turn 组 ConversationRun（base / judged / infraError）：带 followup 的题两轮共用，各项按传入的 turn 记 */
    const judge = (turn: Awaited<ReturnType<typeof assistantTurn>>): ConversationRun => {
      const validated = turn.toolsUsed.includes('validate_plan');
      // searched / issues / selected / retryReason 照 turn 带回的记（#1466）：没出的键按 false / 空 / 无记
      const base = {
        id: c.id,
        validated,
        toolsUsed: turn.toolsUsed,
        retried: turn.retried ?? false,
        searched: turn.searched ?? false,
        issues: issueCodes(turn.planIssues ?? []),
        retryReason: turn.retryReason ?? null,
      };
      const judged: ConversationRun = !turn.plan
        ? { ...base, mode: null, status: null, unconfirmed: false, excluded: [], selected: [], aggregated: [], questions: [] }
        : {
            ...base,
            mode: turn.plan.mode,
            status: turn.planStatus ?? null,
            unconfirmed: turn.plan.assumptions.some(a => !a.confirmed),
            excluded: (turn.plan.excluded ?? []).map(x => x.id),
            selected: turn.plan.selected.map(s => s.id),
            aggregated: aggregatedOf(turn.plan.steps),
            // turn.plan 是 validate_plan 输出的 planOut：代码没判追问时 questions 就是模型自己写的（#1675）
            questions: turn.plan.questions,
          };
      // ERROR_REPLY 的 modelError 是 transient 的 LlmError 时是模型服务瞬时错误（#1508）：不管本轮有没有拿到计划，都记 infraError 交给驱动重跑，
      // 不按半截计划判过或不过（计划校出问题、模型还没来得及修就 500，不能记成模型不过 / 多余追问 / 漏追问）
      return turn.modelError?.transient ? { ...judged, infraError: turn.modelError.message } : judged;
    };
    const turn = await assistantTurn(actor, [{ role: 'user', content: c.question }], PAGE);
    // 追问轮（#1525）：第一轮是瞬时 modelError 就不接着问（judge 带上 infraError，由驱动重跑整题）；不传 answered——
    // 那是成员点选候选按钮的路径（路由在文字回答时也不传），问过的组靠 priorPlan 自带的 selected / excluded 放行
    if (!c.followup || turn.modelError?.transient) return judge(turn);
    const second = await assistantTurn(actor, [
      { role: 'user', content: c.question },
      { role: 'assistant', content: turn.reply },
      { role: 'user', content: c.followup },
    ], PAGE, turn.plan);
    return judge(second);
  } catch (e) {
    if (e instanceof AssistantError) {
      // 422 的 cause 是 transient 的 LlmError 时同样是瞬时错误（#1508）：记 infraError；非 transient 的（如 400 不支持工具调用）照旧记 failed
      const cause = e.cause;
      if (cause instanceof LlmError && cause.transient) {
        return { id: c.id, validated: false, mode: null, status: null, toolsUsed: [], retried: false, unconfirmed: false, excluded: [], searched: false, issues: [], selected: [], aggregated: [], questions: [], retryReason: null, infraError: cause.message };
      }
      return { id: c.id, validated: false, mode: null, status: null, toolsUsed: [], retried: false, unconfirmed: false, excluded: [], searched: false, issues: [], selected: [], aggregated: [], questions: [], retryReason: null, failed: e.message };
    }
    throw e;
  }
}

/** 一道题过没过（AC，决议 #1429 第 3 条，mode 条件按 #1451 的 sandcastle:decided）：调用了 validate_plan；期望的 status 是
 *  needs_clarification 时只要求实际 status 等于它，mode 不查——追问是 validate_plan 按本轮歧义判出的，mode 仍是起草 / 复用时的模式；
 *  否则 mode 必须等于期望，status 不能是 needs_clarification、invalid 或 null（不要求与期望的 status 相等），
 *  题目另设的附加判定也要满足（unconfirmedAssumption → 计划里有未确认的假设；excludes → 排除的口径里有那个条目；
 *  notAggregated → 被 sum / avg 的条目（aggregated）里不得有这些 id，#1503） */
export const passed = (r: ConversationRun, expected: ConversationCase): boolean => {
  if (!r.validated) return false;
  if (expected.status === 'needs_clarification') return r.status === 'needs_clarification';
  if (r.mode !== expected.mode || r.status === null || r.status === 'needs_clarification' || r.status === 'invalid') return false;
  if (expected.unconfirmedAssumption && !r.unconfirmed) return false;
  if (expected.excludes && !r.excluded.includes(expected.excludes)) return false;
  if (expected.notAggregated?.some(id => r.aggregated.includes(id))) return false;
  return true;
};

/** 一道题的汇总：这几次里过了几次（AC：按题打印「3 次里过了几次」）。基础设施错误的运行不算通过也不算不通过（#1508），先滤掉 */
export const countPassed = (runs: ConversationRun[], expected: ConversationCase): number =>
  runs.filter(r => !r.infraError && passed(r, expected)).length;

/** 一道题（一个模型的几次）的四项计数 */
export interface CaseSignals { overClarify: number; underClarify: number; noPlan: number; retried: number }

/**
 * 四项计数（纯函数，AC，口径照决议 #1443 第 2 条）：多余追问是期望不追问、实际却是 mode 为 clarify 或 status 判成
 *  needs_clarification（同一轮的两种表现，一次只记 1）；漏追问是期望 needs_clarification 而实际 status 不是；
 *  没出计划卡用 missedPlan 判（#1466，#1467 补齐路径）：与助手循环的兜底（loop.ts）同一个函数——本轮没拿到结构合格的计划
 *  （mode 为 null 时 planned 传 false，结构不合法也计入）、又没走起草 / 保存 / 填工作台，并且检索过新条目或看过目录 / 试过校验；
 *  一个工具都没调的闲聊不计入（failed 的也不算——那是评测环境的问题，不是模型的）；
 *  退回是 retried 为真，#1441 的两种退回都算：没出计划卡被退回的与多余追问被退回的。
 *  基础设施错误的运行四项都不记（#1508）：那是模型服务的瞬时错误，不是模型的
 */
export const countSignals = (runs: ConversationRun[], expected: Pick<ConversationCase, 'mode' | 'status'>): CaseSignals => {
  const valid = runs.filter(r => !r.infraError);
  return {
    overClarify: valid.filter(r => expected.status !== 'needs_clarification' && (r.mode === 'clarify' || r.status === 'needs_clarification')).length,
    underClarify: valid.filter(r => expected.status === 'needs_clarification' && r.status !== 'needs_clarification').length,
    noPlan: valid.filter(r => !r.failed && missedPlan({ ...r, planned: r.mode !== null })).length,
    retried: valid.filter(r => r.retried).length,
  };
};

/** 各题的四项相加成一个模型的合计（纯函数） */
export const sumSignals = (parts: CaseSignals[]): CaseSignals => ({
  overClarify: parts.reduce((n, p) => n + p.overClarify, 0),
  underClarify: parts.reduce((n, p) => n + p.underClarify, 0),
  noPlan: parts.reduce((n, p) => n + p.noPlan, 0),
  retried: parts.reduce((n, p) => n + p.retried, 0),
});

/** 退回原因在报告里的叫法（#1466）；retryReason 为 null 显示「无」 */
const RETRY_LABEL = { no_plan: '没出计划卡', extra_ask: '多余追问' } as const;

/** 报告里不过的每次各一行（#1466 验收标准 1）：「第 i 次不过：issues …，selected …，questions …，退回 …」——校验问题码、选中的条目、
 *  模型自己写的问题（#1675，issues 为空却判追问时看它写了什么）、退回原因，出错时能直接查到为什么；
 *  过了的与 failed 的不列（基础设施错误的运行也不列，#1508——那不是模型不过），空列表显示「—」。
 *  不带「[模型] 题号」前缀，由调用处加 */
export const failureLines = (runs: ConversationRun[], c: ConversationCase): string[] =>
  runs.flatMap((r, i) => r.failed || r.infraError || passed(r, c) ? [] : [
    `第 ${i + 1} 次不过：issues ${r.issues.join('、') || '—'}，selected ${r.selected.join('、') || '—'}，questions ${r.questions.join('；') || '—'}，退回 ${r.retryReason ? RETRY_LABEL[r.retryReason] : '无'}`,
  ]);

/** 一个模型的汇总：逐题通过次数与 pass^3（RUNS_PER_MODEL 次全过）、四项计数（#1452 验收标准 2，给下一张票的报表用）。
 *  #1507 起逐题带 group、另有按组的汇总（每组的题数、过了的题数与四项计数）；顶层 counts 只算人写题 + 调优集，留出集不进门槛；
 *  #1556 起另带 gold——按组的选对条目比例与选错清单。可选且不进 groups：toBaseline 会把 groups 复制进入库的基线 JSON，
 *  本票不改基线格式（旧基线读时按没有这一字段处理） */
export interface ModelSummary {
  model: string;
  cases: { id: string; group: CaseGroup; passes: number; pass3: boolean; valid: number; infraErrors: number; undetermined: boolean; runs: ConversationRun[] }[];
  groups: Partial<Record<CaseGroup, { total: number; passed: number; counts: CaseSignals }>>;
  counts: CaseSignals;
  /** 基础设施错误的合计（#1508）：3 次尝试都碰上模型服务瞬时错误的运行次数，单列、不进四项计数 */
  infraErrors: number;
  /** 选对条目（#1556）：分母是有金标且出了计划的运行数，不影响 passed 与门槛 */
  gold?: GoldSummary;
}

/** 三组在输出里的叫法（#1507）：人写题、真实题·调优、真实题·留出 */
const GROUP_LABEL: Record<CaseGroup, string> = { human: '人写题', tune: '真实题·调优', holdout: '真实题·留出' };
const CASE_GROUPS: readonly CaseGroup[] = ['human', 'tune', 'holdout'];

/** --conversation 的驱动：建租户灌目录 → 每个模型每道题跑 RUNS_PER_MODEL 次 → 按模型打印「过了 x / N」与 pass^3、按组的四项计数，
 *  结果文件按模型分组（out/ 已在 .gitignore），返回按模型汇总（跳过时返回 null，#1452 验收标准 2）。holdout 是 --holdout：
 *  只跑留出集（#1507，选题见 pickConversationCases）。结束时关掉连接池 */
export async function runConversationEval(modelsArg = '', casesArg = '', holdout = false): Promise<ModelSummary[] | null> {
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
      return null;
    }
    // 选题（#1507）：默认 = 人写题 + 真实题·调优，holdout（--holdout）只跑留出集；--cases=a,b 只跑这几题（控制模型费用：
    // 验证单个修复时只跑受影响的题；不能和基线参数同用，见 eval-requirements.ts），id 在人写题 + 调优题里找，未知 id 抛错
    const picked = pickConversationCases({ holdout, ids: casesArg.split(',').map(c => c.trim()).filter(Boolean) });
    console.log(`\n对话评测：模型 ${models.join('、')}，${picked.length} 题 × 每模型 ${RUNS_PER_MODEL} 次${holdout ? '（只跑留出集）' : ''}`);
    const summaries: ModelSummary[] = [];
    for (const model of models) {
      // assistant 用途走 reasoning 档（ADR-0055）：按模型轮流设置 LLM_REASONING_MODEL，resolveRoute 每轮重新读
      process.env.LLM_REASONING_MODEL = model;
      const byCase = new Map<string, ConversationRun[]>();
      for (const { c } of picked) {
        const runs: ConversationRun[] = [];
        for (let i = 1; i <= RUNS_PER_MODEL; i++) {
          let r = await runConversationCase(c, analyst);
          // 模型服务瞬时错误（#1508）原样重跑，最多再跑 INFRA_RETRIES 次：重跑成功的那次替代这次运行，
          // 3 次尝试都失败才把带 infraError 的运行记进 runs（评测在同一成员上串行跑，重跑也串行）
          for (let redo = 1; r.infraError && redo <= INFRA_RETRIES; redo++) {
            console.log(`[${model}] ${c.id} 第 ${i} 次（基础设施错误重跑 ${redo}）：${r.infraError}`);
            r = await runConversationCase(c, analyst);
          }
          runs.push(r);
          console.log(`[${model}] ${c.id} 第 ${i} 次：validated ${r.validated}，mode ${r.mode ?? '—'}，status ${r.status ?? '—'}，retried ${r.retried}${r.failed ? `（${r.failed}）` : ''}${r.infraError ? `（基础设施错误：${r.infraError}）` : ''}，tools ${r.toolsUsed.join(' → ') || '—'}`);
        }
        byCase.set(c.id, runs);
      }
      const cases = picked.map(({ c, group }) => {
        const runs = byCase.get(c.id) ?? [];
        const infraErrors = runs.filter(r => r.infraError).length;
        // 有效运行（#1508）：基础设施错误的运行不算，不足 RUNS_PER_MODEL 次的题未判定
        const valid = runs.length - infraErrors;
        const undetermined = valid < RUNS_PER_MODEL;
        const passes = countPassed(runs, c);
        const pass3 = valid === RUNS_PER_MODEL && passes === RUNS_PER_MODEL;
        console.log(`[${model}] ${c.id}（期望 ${c.mode}/${c.status}）：过了 ${passes} / ${valid}${infraErrors ? `（基础设施错误 ${infraErrors} 次，未判定）` : ''}${pass3 ? '，pass^3' : ''}`);
        for (const line of failureLines(runs, c)) console.log(`[${model}] ${c.id} ${line}`);
        return { id: c.id, group, passes, pass3, valid, infraErrors, undetermined, runs };
      });
      // 按组汇总（#1507 验收标准 2）：每组的题数、过了的题数（passes ≥ 2）与四项计数；顶层 counts 只算人写题 + 调优（留出集不进门槛）。
      // 未判定的题不算过了（#1508），基础设施错误次数在组行里单列
      const expected = new Map(picked.map(({ c }) => [c.id, c]));
      const groups: ModelSummary['groups'] = {};
      for (const g of CASE_GROUPS) {
        const gc = cases.filter(c => c.group === g);
        if (!gc.length) continue;
        groups[g] = {
          total: gc.length,
          passed: gc.filter(c => !c.undetermined && c.passes >= 2).length,
          counts: sumSignals(gc.map(c => countSignals(byCase.get(c.id) ?? [], expected.get(c.id)!))),
        };
      }
      const counts = sumSignals([groups.human?.counts, groups.tune?.counts].filter((x): x is CaseSignals => x !== undefined));
      for (const g of CASE_GROUPS) {
        const grp = groups[g];
        if (!grp) continue;
        const infraTotal = cases.filter(c => c.group === g).reduce((n, c) => n + c.infraErrors, 0);
        console.log(`[${model}] ${GROUP_LABEL[g]}：过了 ${grp.passed} / ${grp.total}，多余追问 ${grp.counts.overClarify}，漏追问 ${grp.counts.underClarify}，没出计划卡 ${grp.counts.noPlan}，退回 ${grp.counts.retried}${infraTotal ? `，基础设施错误 ${infraTotal} 次` : ''}`);
      }
      // 选对条目（#1556）：在模式 / 状态通过率之外单独报——分母是「有金标且出了计划」的运行数，不影响 passed 与门槛。
      // 每组打一行比例，选错的题（出了计划但没命中金标）另起一行，当次的 selected 都列出方便查为什么错
      const gold = summarizeGold(cases.map(c => ({ id: c.id, group: c.group, gold: expected.get(c.id)?.gold, runs: c.runs })));
      for (const g of CASE_GROUPS) {
        const grp = gold.groups[g];
        if (!grp) continue;
        console.log(`[${model}] ${GROUP_LABEL[g]}：选对条目 ${grp.hits} / ${grp.runs}（${((grp.hits / grp.runs) * 100).toFixed(1)}%）`);
      }
      for (const m of gold.misses) {
        console.log(`[${model}] ${GROUP_LABEL[m.group]} ${m.id}：出了计划但选错 ${m.misses} 次，selected ${m.selected.map(s => s.join('、') || '—').join('；')}`);
      }
      summaries.push({ model, cases, groups, counts, infraErrors: cases.reduce((n, c) => n + c.infraErrors, 0), gold });
    }
    const outDir = join(import.meta.dirname, 'out');
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, `${startedAt.toISOString().replace(/[:.]/g, '-')}-conversation.json`);
    writeFileSync(file, `${JSON.stringify({ startedAt: startedAt.toISOString(), tenant: EVAL_TENANT_SLUG, models: summaries }, null, 2)}\n`);
    console.log(`\n结果已写入 ${file}（用时 ${((Date.now() - started) / 60000).toFixed(1)} 分）`);
    return summaries;
  } finally {
    await closeDb();
  }
}
