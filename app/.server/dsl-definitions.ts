// app/.server/dsl-definitions.ts —— 指标与标签定义（ADR-0025）：成员用 YAML 写定义，按种类（pipeline/dsl 的注册表）校验通过才能保存为草稿。
// 键在租户与种类内唯一；每个定义同时只有一份草稿，再次保存改的是同一份，记下作者与最后保存的人，之后按映射同样的规则双人发布（ADR-0015）。
// 保存草稿、发布与丢弃的流程（双人发布、版本与审计）在 publishing.ts（ADR-0051），本文件提供 dslDefinitionAdapter 接入。
// 校验对照本租户已发布的自定义实体登记与已发布映射的扩展字段（标签另对照各指标最新的已发布版本）；定义页展示编译出的 SQL，并可在只读挂载的数据湖上预览前 50 行，
// 有草稿且有已发布版本时还能预览发布的影响（两版结果按消费者对比，只给计数）。
// 发布后版本锁定，并以当天为 asOf 入队一次 gold.dsl（编译在入队时完成，SQL 进任务参数），成功后登记为一张快照（template 为 <种类>:<键>）；
// 发布指标时同一事务里另为引用它的每个已发布标签入队一次（标签 SQL 内联刚发布的指标）。已有快照不动；有发布权限的成员可手动回刷：
// 早于生效版本的未过期快照按各自的 asOf 以生效版本重算（指标连同下游标签），也可以按当天以生效版本重新计算，本定义已有任务在排队或运行时拒绝。
// 依赖的实体有新合并后调度器按当天以生效版本重算（refresh.ts，ADR-0028）；任务参数与快照记下来源（发布、回刷、定时刷新、手动）。
// getDefinition 另给出最近一次计算的断言失败（#839：最新一条 gold.dsl 因 error 级断言失败、比最新快照还新时），定义页据此显示失败提示。
// 有修改与删除权限的成员可以删除定义；被已发布标签引用的指标不能删（依赖由已发布版本按需解析，dsl-dependencies.ts）。
// 一律限定在操作者所属租户内
import type { DuckDBConnection } from '@duckdb/node-api';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { assertCan } from './access';
import { recordAudit, type Tx } from './audit';
import type { CurrentMember } from './auth';
import { draftSearch, type DraftAmbiguity } from './catalog/draft-search';
import type { MissingTerm } from './catalog/missing-concepts';
import { catalogTx } from './catalog/tx';
import { publishedCustomEntities } from './custom-entities';
import { getDb, isUniqueViolation } from './db/client';
import { publishedTagsOf, publishedTagsReferencing } from './dsl-dependencies';
import { dslDefinitions, dslVersions, snapshots, tasks, type SnapshotTrigger, type TaskStatus } from './db/schema';
import { lakeReady, lakeRow, lakeSpecOf } from './lake';
import { assertSchema, chatJson, LlmError, resolveProvider, withLlmContext } from './llm';
import { publishedPlans } from './mappings';
import { failedErrors, type AssertionResult } from './pipeline/assertions';
import { DSL_KINDS, isDslKind, type DslKind } from './pipeline/dsl';
import { compileMetricDiff, compileTagDiff } from './pipeline/dsl/impact';
import { definitionDraftMessages, definitionDraftPurpose, definitionDraftSchema, definitionOutputToYaml, METRIC_PARSE_SCHEMA, normalizeParseOutput, SEARCH_LIMIT, wholeUnsupported } from './pipeline/dsl/model-draft';
import { checkMetric, type DslCheck, type DslContext, type DslIssue, type MetricSpec } from './pipeline/dsl/metric-spec';
import { withMetric } from './pipeline/dsl/tag-spec';
import { CONSUMER, DEVICE_OWNER, IDENTITIES } from './pipeline/identity-engine';
import { openTenantLake, redactLakeSecrets } from './pipeline/lake-engine';
import { lit } from '../lib/mapping-expr';
import { rows } from './pipeline/duck-sql';
import { readResult } from './pipeline/task-contracts';
import { discard, type DraftRow, publish, PublishError, publishBlocker, publisherCount, saveDraft, type PublishableAdapter } from './publishing';
import { newestFirst, registerTaskSnapshot } from './snapshots';
import { insertTask } from './tasks';
import { todayUtc } from './templates';
import { lockTenant } from './tenant-lock';
import { MAX_SUPPLY } from './workbench-ai';

/** 定义的键：小写字母开头，只用小写字母、数字与下划线 */
export const DSL_KEY_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/** 可以展示给成员的业务错误；定义校验不通过时带上按行列的问题。发布流程本身的错误（PublishError）由它继承（ADR-0051） */
export class DslError extends PublishError {
  constructor(message: string, status: 400 | 403 | 404 | 422 = 400, readonly issues: DslIssue[] = []) { super(message, status); }
}

function requireKind(kind: string): asserts kind is DslKind {
  if (!isDslKind(kind)) throw new DslError(`没有 ${kind} 这种定义`, 404);
}

/**
 * 校验与编译定义要用的本租户上下文：已发布的自定义实体登记、已发布映射的合并计划，
 * 以及各指标最新的已发布版本（对照前两者校验，供标签引用；指标草稿不算）
 */
export async function dslContext(db: Tx | ReturnType<typeof getDb>, tenantId: string): Promise<DslContext> {
  const base = { published: await publishedCustomEntities(db, tenantId), plans: await publishedPlans(db, tenantId), metrics: new Map() };
  const published = await db.select({ key: dslDefinitions.key, yaml: dslVersions.yaml }).from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslDefinitions.id, dslVersions.definitionId))
    .where(and(eq(dslDefinitions.tenantId, tenantId), eq(dslDefinitions.kind, 'metric'), eq(dslVersions.status, 'published')))
    .orderBy(desc(dslVersions.version));
  const metrics = new Map<string, DslCheck<MetricSpec>>();
  for (const { key, yaml } of published) if (!metrics.has(key)) metrics.set(key, checkMetric(yaml, base));
  return { ...base, metrics };
}

/** 对照本租户的上下文校验定义 */
const checkDefinition = async (kind: DslKind, tenantId: string, yaml: string) => DSL_KINDS[kind].check(yaml, await dslContext(getDb(), tenantId));

/** 校验定义，不通过时抛出带问题的 DslError */
async function assertValid(kind: DslKind, tenantId: string, yaml: string) {
  const result = await checkDefinition(kind, tenantId, yaml);
  if (!result.ok) throw new DslError(`${DSL_KINDS[kind].label}定义有 ${result.issues.length} 个问题，没有保存`, 400, result.issues);
  return result.spec;
}

/** 只校验一份定义，不保存（AI 助手的校验工具用）；要起草权限 */
export async function validateDefinition(actor: CurrentMember, kind: string, yaml: string): Promise<{ ok: true } | { ok: false; issues: DslIssue[] }> {
  assertCan(actor, 'definitions:draft');
  requireKind(kind);
  const result = await checkDefinition(kind, actor.tenant.id, yaml);
  return result.ok ? { ok: true } : { ok: false, issues: result.issues };
}

const ofDefinition = (tenantId: string, kind: DslKind, key: string) =>
  and(eq(dslDefinitions.tenantId, tenantId), eq(dslDefinitions.kind, kind), eq(dslDefinitions.key, key));

/** 定义的一版：入队 gold.dsl 时带上它的种类、键、定义 ID 与版本号 */
export interface DslVersionRef { kind: DslKind; key: string; definitionId: string; version: number }

/**
 * 在调用方的事务里按 asOf 编译定义的一版（spec 已对照 ctx 校验通过）并入队一次 gold.dsl，参数带上编译出的 SQL、用到的实体（任务不再访问平台库）
 * 与来源 trigger（登记快照时记下）。batchId 把同一次入队的一组任务（指标连同下游标签、回刷的各个统计日）归成一批：
 * 这批任务因断言失败时只告警一次（quality.ts），由调用处生成、同一次调用共用
 */
export const enqueueDsl = (tx: Tx, tenantId: string, d: DslVersionRef, spec: unknown, ctx: DslContext, asOf: string, trigger: SnapshotTrigger, batchId: string) =>
  insertTask(tx, tenantId, 'gold.dsl', {
    kind: d.kind, key: d.key, definitionId: d.definitionId, definitionVersion: d.version, asOf,
    sql: DSL_KINDS[d.kind].compile(spec, ctx, asOf, d.key), entities: DSL_KINDS[d.kind].entities(spec, ctx), trigger, batchId,
  });

/**
 * 引用指标 metric 的已发布标签（各自最新的已发布版本），按 ctx（其中的 metric 是要算的那一版）校验：通过的带上 spec，
 * 不再通过的（如指标加了维度）只给键，不入队
 */
export async function downstreamTags(tx: Tx, tenantId: string, metric: string, ctx: DslContext) {
  const ready: { tag: DslVersionRef; spec: unknown }[] = [];
  const skipped: string[] = [];
  for (const { definitionId, key, version, yaml } of await publishedTagsReferencing(tx, tenantId, metric)) {
    const checked = DSL_KINDS.tag.check(yaml, ctx);
    if (checked.ok) ready.push({ tag: { kind: 'tag', key, definitionId, version }, spec: checked.spec });
    else skipped.push(key);
  }
  return { ready, skipped };
}

/**
 * 可回刷的快照：本定义未过期、定义版本早于 version 的快照，统计日已有第 version 版未过期快照的不算（已经回刷过或当天发布过，
 * 否则旧快照过期前每次回刷都会再算一遍）。返回张数与它们的统计日（去重、升序）
 */
async function staleSnapshots(db: Tx | ReturnType<typeof getDb>, tenantId: string, kind: DslKind, key: string, version: number) {
  const live = await db.select({ version: snapshots.definitionVersion, asOf: sql<string | null>`${snapshots.params}->>'asOf'` }).from(snapshots)
    .where(and(eq(snapshots.tenantId, tenantId), eq(snapshots.template, `${kind}:${key}`), isNull(snapshots.expiredAt)));
  const current = new Set(live.filter(s => s.version === version).map(s => s.asOf));
  // asOf 来自任务结果里的参数，不是 YYYY-MM-DD 的（不该出现）不拿去编译
  const stale = live
    .filter(s => s.version !== null && s.version < version && s.asOf !== null && /^\d{4}-\d{2}-\d{2}$/.test(s.asOf) && !current.has(s.asOf))
    .map(s => s.asOf!);
  return { snapshots: stale.length, days: [...new Set(stale)].sort() };
}

/** 本定义最新一张未过期快照（按统计日 newestFirst）的登记时间与来源；没有时为 null */
async function lastRefresh(db: Tx | ReturnType<typeof getDb>, tenantId: string, kind: DslKind, key: string) {
  const [latest] = await db.select({ at: snapshots.createdAt, trigger: snapshots.trigger }).from(snapshots)
    .where(and(eq(snapshots.tenantId, tenantId), eq(snapshots.template, `${kind}:${key}`), isNull(snapshots.expiredAt)))
    .orderBy(...newestFirst).limit(1);
  return latest ?? null;
}

/**
 * 本定义最近一次计算因断言失败时的失败信息（定义页的失败提示，#839）：取最新一条 gold.dsl 任务（按 params 里的 definitionId 过滤、创建时间降序），
 * 只有它是 failed、结果里有失败的 error 级断言、并且比最新一张未过期快照还新（或还没有快照）时才返回；否则为 null——之后再算一次成功，提示自然消失
 */
async function lastFailure(db: Tx | ReturnType<typeof getDb>, tenantId: string, kind: DslKind, key: string, refreshedAt: Date | null) {
  const [definition] = await db.select({ id: dslDefinitions.id }).from(dslDefinitions).where(ofDefinition(tenantId, kind, key));
  if (!definition) return null; // 不该出现：调用方在有版本的定义里才调到这里
  const [task] = await db.select({ id: tasks.id, finishedAt: tasks.finishedAt, createdAt: tasks.createdAt, status: tasks.status, result: tasks.result })
    .from(tasks)
    .where(and(
      eq(tasks.tenantId, tenantId), eq(tasks.kind, 'gold.dsl'),
      eq(sql`${tasks.params}->>'definitionId'`, definition.id),
    )).orderBy(desc(tasks.createdAt)).limit(1);
  if (!task || task.status !== 'failed') return null;
  const assertions = failedErrors(readResult('gold.dsl', { result: task.result })?.assertions ?? []);
  if (!assertions.length) return null;
  const at = task.finishedAt ?? task.createdAt;
  return refreshedAt && at <= refreshedAt ? null : { taskId: task.id, at, assertions };
}

/** 新建定义：键要合规且在本租户这一种类里没用过，YAML 校验通过后保存为第 1 版草稿 */
export async function createDefinition(actor: CurrentMember, kind: string, key: string, yaml: string) {
  assertCan(actor, 'definitions:draft');
  requireKind(kind);
  if (!DSL_KEY_PATTERN.test(key)) throw new DslError('键要以小写字母开头，只用小写字母、数字与下划线，最长 63 个字符');
  await assertValid(kind, actor.tenant.id, yaml);
  try {
    return await getDb().transaction(async tx => {
      const [definition] = await tx.insert(dslDefinitions).values({ tenantId: actor.tenant.id, spaceId: actor.space.id, kind, key }).returning({ id: dslDefinitions.id });
      await tx.insert(dslVersions).values({ definitionId: definition!.id, version: 1, yaml, authors: [actor.email], lastEditor: actor.email });
      await recordAudit(tx, {
        tenantId: actor.tenant.id, actor, action: 'definition.drafted', targetType: 'definition', targetId: definition!.id, detail: { kind, key, version: 1 },
      });
      return { kind, key, version: 1 };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new DslError(`已经有键为 ${key} 的${DSL_KINDS[kind].label}`);
    throw e;
  }
}

/** 模型起草指标时一并带回的逐项说明（#1162，输出形状与一句话解析相同）：spec 每部分怎么来的、认不出的词与不支持的说法；标签没有，为 null */
export type DraftExplanation = { items: { path: string; reason: string }[]; unknowns: string[]; unsupported: string[] };

/**
 * 用模型按自然语言需求生成定义草稿（ADR-0003、ADR-0035）：上下文取自本租户的语义目录（ADR-0041：分层目录、按需求检索出的条目与该种类的能力说明）；
 * 检索与助手 catalog_search 同一条路（draftSearch，#827：按成员权限的目录、租户开 hybrid_search 时带向量一路）。需求有歧义时先停下（#1636、
 * ADR-0063，照工作台 #1627 的做法）：没有 chosen 就返回待选组，不调模型、不写审计；传了 chosen 也由服务端重新检索后核对（词集合与歧义组
 * 完全一致、每个标识都在本组候选里，名称与同组其他候选取算出的那份、不信表单），不通过按「过期」返回 stale，同样不调模型、不写审计；
 * 重新检索后已经没有歧义（期间设了默认指向、需求改得不再歧义）时忽略 chosen 照常起草，检索回退或词有默认指向也不打断。
 * 核对通过则按所选口径起草：提示里带「成员已选」行、同组没被选的候选条目不进提示；
 * 模型输出按该种类的 Schema 校验、转成 YAML 后须过该种类的校验，返回 YAML 与逐项说明（指标沿用一句话解析的
 * 输出形状，#1162；标签没有说明），不保存（之后照常保存草稿、双人发布）。
 * 没配置模型服务、或上下文里没东西可用（标签没有可引用的指标）时 400、不发请求；
 * 模型失败或转出的 YAML 不过校验时记审计 definition.model_draft_failed（不含需求原文、逐项说明、模型原文与取值），抛 422；
 * 模型判断做不到（标签草稿输出 unsupported，#1165；指标 spec 为空对象且 unsupported 非空，#1323）时 422 只带模型给的原因、不带问题列表，
 * 审计阶段 unsupported 只记原因条数；
 * 需求里的业务概念词没有定义（missing 里 reason: 'undefined'，#1614 判出）时也先停下（#1673，照工作台 #1672 的做法）：列出缺的词
 * 让成员各补一句（supplies，每条最多 MAX_SUPPLY 字），没补齐不调模型、不写审计；补齐后补充内容只拼进这次发给模型的需求，不写审计、不自动成为业务知识
 */
export async function modelDraftForDefinition(actor: CurrentMember, kind: string, request: string, chosen?: { term: string; entryId: string }[], supplies?: { term: string; text: string }[]): Promise<{ yaml: string; ambiguity: null; explanation: DraftExplanation | null } | { ambiguity?: DraftAmbiguity; missing?: MissingTerm[]; stale?: true }> {
  // 整个入口包进 withLlmContext（#1257）：这次操作里的模型调用（含 hybrid_search 时检索的 embedding）在 llm_calls 里记发起人、共用一个 turn_id
  return withLlmContext({ actorEmail: actor.email }, async () => {
    assertCan(actor, 'definitions:draft');
    requireKind(kind);
    if (!request.trim()) throw new DslError('请先写下需求');
    // 补充的口径（#1673）：单条超过 MAX_SUPPLY 字时 400（客户端输入框的 maxLength 与它同限，这里兜住直接调服务端的）
    for (const s of supplies ?? []) {
      if (s.text.length > MAX_SUPPLY) throw new DslError(`补充的口径最多 ${MAX_SUPPLY} 字`);
    }
    const tenantId = actor.tenant.id;
    if (!(await resolveProvider(tenantId))) throw new DslError('未配置模型服务：请让租户管理员在「模型服务」页配置，或由平台配置默认模型服务');
    const ctx = await dslContext(getDb(), tenantId);
    const failed = (detail: Record<string, unknown>) => recordAudit(getDb(), {
      tenantId, actor, action: 'definition.model_draft_failed', targetType: 'definition', detail: { kind, ...detail },
    });
    const { catalog, entries, ambiguity, missing, notes, chain } = await draftSearch(actor, request, SEARCH_LIMIT, chosen?.map(c => c.entryId));
    // 一词多义先停下（#1636，核对照 workbench-ai.ts 的 #1627）与缺必备口径先停下（#1673，照 workbench-ai.ts 的 #1672）：
    // 缺定义的词没补齐（漏补）或歧义没点选（漏选）任一项都不调模型、不走下面的 failed 审计，两项同时存在时一次列全、一次提交。
    // 要不要停按还没补的词（unmet）判；停下时返回本次判出的全部缺定义的词（包括这次已经补了的）：已补的那一行留在页面上、
    // 回显已填内容、下次照样提交，否则成员会在两次提交之间来回停下（review 打回）。
    // 歧义的选择由服务端核对：词集合与歧义组完全一致（重复的词、不在组里的词、组里漏选都过不了），且每个标识都在对应组的候选里
    const undefinedTerms = missing.filter(m => m.reason === 'undefined');
    const supplied = new Set((supplies ?? []).filter(s => s.text.trim()).map(s => s.term));
    const unmet = undefinedTerms.filter(m => !supplied.has(m.term));
    const held: { ambiguity?: DraftAmbiguity; missing?: MissingTerm[] } = {};
    if (ambiguity) held.ambiguity = ambiguity;
    if (undefinedTerms.length) held.missing = undefinedTerms;
    let picks: { term: string; entryId: string; name: string }[] | undefined;
    let filtered = entries;
    if (ambiguity) {
      if (!chosen?.length) return held;
      const groups = new Map(ambiguity.groups.map(g => [g.term, g]));
      const ok = chosen.length === ambiguity.groups.length && new Set(chosen.map(c => c.term)).size === chosen.length
        && chosen.every(c => groups.get(c.term)?.candidates.some(d => d.id === c.entryId));
      if (!ok) return { ...held, stale: true };
      // 名称与同组没被选的候选取服务端算出的这份（不信表单）：others 从条目里去掉、不再进提示，选中项写进「成员已选」行
      picks = [];
      const others = new Set<string>();
      for (const g of ambiguity.groups) {
        const pick = chosen.find(c => c.term === g.term)!;
        const entry = g.candidates.find(d => d.id === pick.entryId)!;
        picks.push({ term: g.term, entryId: entry.id, name: entry.name });
        for (const d of g.candidates) if (d.id !== entry.id) others.add(d.id);
      }
      filtered = entries.filter(e => !others.has(e.id));
    }
    // 点选核对通过（或没有歧义）：缺定义还没补齐时仍先停下（一起列全），补齐了就照常往下起草
    if (unmet.length) return held;
    // 成员补充的口径（#1673，照 workbench-ai.ts 的 #1672）：只拼进这次发给模型的起草需求（原话之后逐行「成员补充的口径：<词>：<内容>」）。
    // 检索仍用原话（上面 draftSearch 已按原话判缺，拼进 query 会让补过的词照样判缺）；不写审计、不自动成为业务知识。
    // 只认词在本次缺定义词（undefinedTerms）里的补充：表单 supply: 前缀后的词不受信，不在其中的忽略（否则任意词原样进 user 消息、绕过 MAX_SUPPLY）
    const given = (supplies ?? []).filter(s => s.text.trim() && undefinedTerms.some(m => m.term === s.term));
    const need = given.length ? `${request}\n${given.map(s => `成员补充的口径：${s.term}：${s.text.trim()}`).join('\n')}` : request;
    // 多跳段（#1613）：点选过口径的那次照样带上，从没被选中的候选出发的那几支已在 knowledgeContext 里去掉（#1666，draftSearch 透传 chosen）；
    // chain 为空串时给 undefined，提示与原来逐字相同
    const messages = definitionDraftMessages(kind, need, catalog, filtered, notes, picks, chain || undefined);
    if (!Array.isArray(messages)) throw new DslError(messages.unavailable);
    // 指标沿用一句话解析的输出形状（#1162）：宽松 Schema 放行平铺输出（llm_calls.schema_valid 记的是宽松校验的结果，与 #959 一致），
    // 收拢（normalizeParseOutput）后先判整条做不到（#1323：spec 为空对象且 unsupported 非空，否则严格校验会报缺 base / measure 的
    // Schema 错，成员看不到原因），再按 METRIC_PARSE_SCHEMA 严格校验（不合时抛 LlmError，与模型失败同一条失败路径），另带回逐项说明
    let spec: object;
    let explanation: DraftExplanation | null = null;
    let normalized = false;
    try {
      spec = await chatJson<Record<string, unknown>>(tenantId, definitionDraftPurpose(kind), messages, definitionDraftSchema(kind));
      if (kind === 'metric') {
        const collected = normalizeParseOutput(spec as Record<string, unknown>);
        normalized = collected.normalized;
        const whole = wholeUnsupported(collected.output);
        if (whole) {
          // 走下面标签那段现成的「做不到」分支（#1165）：422 带原因、审计 stage: unsupported
          spec = { unsupported: whole };
        } else {
          assertSchema(METRIC_PARSE_SCHEMA, collected.output);
          const parsed = collected.output as { spec: object } & DraftExplanation;
          spec = parsed.spec;
          explanation = { items: parsed.items, unknowns: parsed.unknowns, unsupported: parsed.unsupported };
        }
      }
    } catch (e) {
      if (!(e instanceof LlmError)) throw e;
      await failed({ stage: 'model', error: e.message.slice(0, 200), ...(normalized && { normalized: true }) });
      throw new DslError(`模型生成草稿失败：${e.message}`, 422);
    }
    if ('unsupported' in spec && Array.isArray(spec.unsupported)) {
      await failed({ stage: 'unsupported', reasons: spec.unsupported.length });
      throw new DslError(`模型判断做不到：${spec.unsupported.join('；')}`, 422);
    }
    const yaml = definitionOutputToYaml(kind, spec);
    const checked = DSL_KINDS[kind].check(yaml, ctx);
    if (!checked.ok) {
      await failed({ stage: 'definition', issues: checked.issues.length, paths: checked.issues.slice(0, 10).map(i => i.path) });
      throw new DslError(`模型生成的${DSL_KINDS[kind].label}定义有 ${checked.issues.length} 处问题，未采用，编辑框保持原内容（行号指模型生成的那份）`, 422, checked.issues);
    }
    return { yaml, ambiguity: null, explanation };
  });
}

/** dslDefinitionAdapter 的上下文：租户、种类与键；parentId 是定义行 ID */
export interface DslDefinitionCtx { tenantId: string; kind: DslKind; key: string; parentId: string }

/** 定位本租户的一个定义（存在时），给 publishing.ts 的流程当上下文；不存在时 404 */
export async function dslDefinitionCtx(actor: CurrentMember, kind: DslKind, key: string): Promise<DslDefinitionCtx> {
  const [definition] = await getDb().select({ id: dslDefinitions.id }).from(dslDefinitions).where(ofDefinition(actor.tenant.id, kind, key));
  if (!definition) throw new DslError(`没有键为 ${key} 的${DSL_KINDS[kind].label}`, 404);
  return { tenantId: actor.tenant.id, kind, key, parentId: definition.id };
}

/** checkInside 传给 afterPublish 与审计的值：这一版校验出的 spec（不通过校验时 checkInside 已抛出）、自身与下游标签各自编译要用的上下文、下游标签与当天的 asOf */
interface DslInside {
  checked: { ok: true; spec: unknown };
  dslCtx: DslContext;
  tagCtx: DslContext;
  downstream: Awaited<ReturnType<typeof downstreamTags>>;
  asOf: string;
}

/** enqueueDsl 入队的计算任务（publishDefinition 返回它） */
type QueuedDsl = Awaited<ReturnType<typeof enqueueDsl>>;

/** dslVersions 的内容列：发布流程里 checkInside、afterPublish 与审计收到的草稿带上它 */
type DslDraft = DraftRow & { yaml: string };

/**
 * 指标与标签定义接入 publishing.ts 的适配器（ADR-0051）：保存的事务外检查是 YAML 校验（对照当时的登记与映射），
 * 发布的事务内检查再校验一次（保存后登记与映射可能变了）。锁租户行：与发布映射、删除定义与自定义实体互斥，
 * 它们按已发布定义的依赖做检查。发布后同一事务里以当天入队一次 gold.dsl（自身用 dslCtx 编译）；
 * 指标另为引用它的每个已发布标签入队一次（用换上了刚发布这一版的 tagCtx 编译，不再通过校验的跳过、记进审计）。
 */
export const dslDefinitionAdapter: PublishableAdapter<DslDefinitionCtx, string, DslInside, QueuedDsl> = {
  parent: dslDefinitions,
  versions: dslVersions,
  versionsFk: dslVersions.definitionId,
  lockTenant: true,
  lockParent: async (tx, ctx) => {
    const [locked] = await tx.select({ id: dslDefinitions.id }).from(dslDefinitions).where(ofDefinition(ctx.tenantId, ctx.kind, ctx.key)).for('update');
    if (!locked) throw new DslError(`没有键为 ${ctx.key} 的${DSL_KINDS[ctx.kind].label}`, 404);
    return locked.id;
  },
  checkSave: async (ctx, yaml) => {
    await assertValid(ctx.kind, ctx.tenantId, yaml);
    return { yaml };
  },
  checkInside: async (tx, draft, ctx) => {
    const { yaml } = draft as DslDraft;
    const dslCtx = await dslContext(tx, ctx.tenantId);
    const checked = DSL_KINDS[ctx.kind].check(yaml, dslCtx);
    if (!checked.ok) throw new DslError('对照当前已发布的登记与映射，这一版不再通过校验，不能发布', 400, checked.issues);
    // 下游标签按刚发布的这一版指标校验与编译（dslCtx 里的还是之前的已发布版本）
    const tagCtx = ctx.kind === 'metric' ? withMetric(dslCtx, ctx.key, checked as DslCheck<MetricSpec>) : dslCtx;
    const downstream = ctx.kind === 'metric' ? await downstreamTags(tx, ctx.tenantId, ctx.key, tagCtx) : { ready: [], skipped: [] };
    return { checked, dslCtx, tagCtx, downstream, asOf: todayUtc() };
  },
  afterPublish: async (tx, draft, ctx, inside) => {
    const batchId = randomUUID();
    const task = await enqueueDsl(tx, ctx.tenantId, { kind: ctx.kind, key: ctx.key, definitionId: ctx.parentId, version: draft.version }, inside.checked.spec, inside.dslCtx, inside.asOf, 'publish', batchId);
    for (const { tag, spec } of inside.downstream.ready) await enqueueDsl(tx, ctx.tenantId, tag, spec, inside.tagCtx, inside.asOf, 'publish', batchId);
    return task;
  },
  audit: {
    drafted: { action: 'definition.drafted', detail: (ctx, _columns, version) => ({ kind: ctx.kind, key: ctx.key, version }) },
    published: {
      action: 'definition.published',
      detail: (ctx, draft, inside) => ({
        kind: ctx.kind, key: ctx.key, version: draft.version, authors: draft.authors, lastEditor: draft.lastEditor,
        tags: inside.downstream.ready.map(t => t.tag.key), skippedTags: inside.downstream.skipped,
      }),
    },
    discarded: { action: 'definition.draft_discarded', detail: (ctx, version, published) => ({ kind: ctx.kind, key: ctx.key, version, published }) },
    targetType: 'definition',
  },
  missingVersion: version => `没有第 ${version} 版`,
  noDraft: ctx => `这个${DSL_KINDS[ctx.kind].label}没有草稿`,
};

/**
 * 保存草稿：YAML 校验通过后，已有草稿时改它（记下又一位作者与最后保存的人），否则在最新版本之上新建一版草稿（已发布的版本不变）。
 * 定义要已经存在（新建走 createDefinition）。返回草稿的版本号
 */
export async function saveDslDraft(actor: CurrentMember, kind: string, key: string, yaml: string) {
  assertCan(actor, 'definitions:draft');
  requireKind(kind);
  return saveDraft(dslDefinitionAdapter, actor, await dslDefinitionCtx(actor, kind, key), yaml);
}

/**
 * 本租户的一个定义：各版本（最新的在前，带当前成员发布不了的原因）、草稿与最近的已发布版本、本租户有发布权限的成员人数、引用它的已发布标签、可回刷的快照、最近一次刷新、
 * 最近一次计算的断言失败（#839，没有时为 null），以及最新一版（有草稿时是草稿）按今天（UTC）编译出的 SQL；它对照当前的登记与映射不再通过校验时给出问题
 */
export async function getDefinition(actor: CurrentMember, kind: string, key: string) {
  assertCan(actor, 'definitions:read');
  requireKind(kind);
  const versions = await getDb().select({
    version: dslVersions.version, status: dslVersions.status, yaml: dslVersions.yaml,
    authors: dslVersions.authors, lastEditor: dslVersions.lastEditor,
    publishedByEmail: dslVersions.publishedByEmail, publishedAt: dslVersions.publishedAt, updatedAt: dslVersions.updatedAt,
  }).from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslDefinitions.id, dslVersions.definitionId))
    .where(ofDefinition(actor.tenant.id, kind, key))
    .orderBy(desc(dslVersions.version));
  if (!versions.length) throw new DslError(`没有键为 ${key} 的${DSL_KINDS[kind].label}`, 404);
  const draft = versions.find(v => v.status === 'draft') ?? null;
  const published = versions.find(v => v.status === 'published') ?? null;
  const ctx = await dslContext(getDb(), actor.tenant.id);
  const result = DSL_KINDS[kind].check(versions[0]!.yaml, ctx);
  const refresh = await lastRefresh(getDb(), actor.tenant.id, kind, key);
  return {
    kind,
    key,
    label: DSL_KINDS[kind].label,
    versions: versions.map(v => ({ ...v, publishBlocker: publishBlocker(actor, v) })),
    draft,
    published,
    publishers: await publisherCount(actor.tenant.id),
    /** 引用这个指标的已发布标签的键；有引用时不能删除 */
    dependents: kind === 'metric' ? await publishedTagsOf(getDb(), actor.tenant.id, key) : [],
    /** 可回刷的快照数与它们的统计日（去重、升序） */
    backfill: published ? await staleSnapshots(getDb(), actor.tenant.id, kind, key, published.version) : { snapshots: 0, days: [] as string[] },
    /** 最近一次刷新：本定义最新一张未过期快照的登记时间与来源（老快照没记来源时为 null）；没有时为 null */
    lastRefresh: refresh,
    /** 最近一次计算因断言失败（有失败的 error 级断言、比最新快照还新或还没有快照）时的任务与失败的断言；没有时为 null */
    lastFailure: await lastFailure(getDb(), actor.tenant.id, kind, key, refresh?.at ?? null),
    compiled: result.ok
      ? { version: versions[0]!.version, sql: DSL_KINDS[kind].compile(result.spec, ctx, todayUtc(), key), issues: [] as DslIssue[] }
      : { version: versions[0]!.version, sql: null, issues: result.issues },
  };
}

/** 分析页「指标与标签」列表里的一行（#798）：生效版本、草稿、创建人与最近一次计算的摘要 */
export interface DefinitionSummary {
  kind: DslKind;
  key: string;
  createdAt: Date;
  /** 创建人（版本号最小那一版的 authors[0]；dsl_definitions 没有创建人列）；没有版本时为 null */
  creator: string | null;
  /** 生效版本（status='published' 里版本号最大的一条，同 getDefinition）；还没发布过时为 null */
  published: number | null;
  /** 草稿（每个定义最多一份）；没有时为 null */
  draft: { version: number; lastEditor: string; updatedAt: Date } | null;
  /**
   * 最近一次计算：最新一张未过期快照的统计日、来源、行数与最新一条 gold.dsl 任务的状态；两者都没有时为 null（页面写「未计算」）。
   * 还没有快照时 asOf / trigger / rowCount 都为 null
   */
  lastRun: { asOf: string | null; trigger: SnapshotTrigger | null; rowCount: number | null; status: TaskStatus | null } | null;
}

/**
 * 本租户的全部定义（分析页「指标与标签」列表，#798）：包括只有草稿、还没算出快照的。只按租户过滤，不按 space（ADR-0048）。
 * 最近一次计算用两条批量查询取全部定义的最新未过期快照与最新任务（写法同 lastRefresh 与 rejectPending），不逐个定义查
 */
export async function listDefinitions(actor: CurrentMember): Promise<DefinitionSummary[]> {
  assertCan(actor, 'definitions:read');
  const tenantId = actor.tenant.id;
  // 版本号升序：创建人取第一行（版本号最小的一版），生效版本取最后一次赋值（版本号最大的已发布版）
  const rows = await getDb().select({
    id: dslDefinitions.id, kind: dslDefinitions.kind, key: dslDefinitions.key, createdAt: dslDefinitions.createdAt,
    version: dslVersions.version, status: dslVersions.status, authors: dslVersions.authors,
    lastEditor: dslVersions.lastEditor, updatedAt: dslVersions.updatedAt,
  }).from(dslDefinitions)
    .leftJoin(dslVersions, eq(dslVersions.definitionId, dslDefinitions.id))
    .where(eq(dslDefinitions.tenantId, tenantId))
    .orderBy(dslDefinitions.kind, dslDefinitions.key, dslVersions.version);
  const summaries: DefinitionSummary[] = [];
  const byId = new Map<string, DefinitionSummary>();
  for (const row of rows) {
    if (!byId.has(row.id)) {
      const summary: DefinitionSummary = { kind: row.kind, key: row.key, createdAt: row.createdAt, creator: null, published: null, draft: null, lastRun: null };
      byId.set(row.id, summary);
      summaries.push(summary);
    }
    if (row.version === null || row.status === null) continue; // left join 没有版本（不该出现：新建时就写入第 1 版）
    const summary = byId.get(row.id)!;
    summary.creator ??= row.authors?.[0] ?? null;
    if (row.status === 'published') summary.published = row.version;
    if (row.status === 'draft' && row.lastEditor !== null && row.updatedAt !== null) {
      summary.draft = { version: row.version, lastEditor: row.lastEditor, updatedAt: row.updatedAt };
    }
  }
  if (summaries.length) {
    // 最新一张未过期快照的统计日、来源、行数（按统计日 newestFirst，每个模板只留第一个）
    const templateOf = new Map(summaries.map(d => [`${d.kind}:${d.key}`, d]));
    const latestByTemplate = new Map<string, { asOf: string | null; trigger: SnapshotTrigger | null; rowCount: number }>();
    for (const s of await getDb().select({
      template: snapshots.template, asOf: sql<string | null>`${snapshots.params}->>'asOf'`, trigger: snapshots.trigger, rowCount: snapshots.rowCount,
    }).from(snapshots)
      .where(and(eq(snapshots.tenantId, tenantId), isNull(snapshots.expiredAt), inArray(snapshots.template, [...templateOf.keys()])))
      .orderBy(...newestFirst)) {
      if (!latestByTemplate.has(s.template)) latestByTemplate.set(s.template, { asOf: s.asOf, trigger: s.trigger, rowCount: s.rowCount });
    }
    // 最新一条 gold.dsl 任务的状态（按创建时间降序，每个定义只留第一个）
    const statusById = new Map<string, TaskStatus>();
    for (const t of await getDb().select({ definitionId: sql<string>`${tasks.params}->>'definitionId'`, status: tasks.status }).from(tasks)
      .where(and(eq(tasks.tenantId, tenantId), eq(tasks.kind, 'gold.dsl'), inArray(sql`${tasks.params}->>'definitionId'`, [...byId.keys()])))
      .orderBy(desc(tasks.createdAt))) {
      if (!statusById.has(t.definitionId)) statusById.set(t.definitionId, t.status);
    }
    for (const [id, summary] of byId) {
      const latest = latestByTemplate.get(`${summary.kind}:${summary.key}`);
      const status = statusById.get(id) ?? null;
      if (latest || status !== null) {
        summary.lastRun = { asOf: latest?.asOf ?? null, trigger: latest?.trigger ?? null, rowCount: latest?.rowCount ?? null, status };
      }
    }
  }
  return summaries;
}

/**
 * 发布草稿：需要发布权限，且发布者不能是最后保存这一版草稿的人（双人发布）。发布前对照当前的登记与映射再校验一次，并按当天（UTC）编译。
 * 发布后版本锁定，同一事务里入队一次 gold.dsl，任务参数带上编译出的 SQL 与用到的实体（任务不再访问平台库）；
 * 发布指标时另为引用它的每个已发布标签按同一天入队一次，标签 SQL 内联刚发布的这一版指标（按新指标不再通过校验的标签不入队，记进审计）。
 * 已有快照不动。不与排队中的任务去重（ADR-0021）。返回这个定义自己入队的任务
 */
export async function publishDefinition(actor: CurrentMember, kind: string, key: string, version: number) {
  assertCan(actor, 'publish');
  requireKind(kind);
  // afterPublish 一定入队：返回的就是自身入队的任务
  return (await publish(dslDefinitionAdapter, actor, await dslDefinitionCtx(actor, kind, key), version))!;
}

/** 本定义最新的已发布版本（锁住租户行后在事务里读）；还没发布过时拒绝并附上 whyNot，定义不存在时 404 */
async function requireEffectiveVersion(tx: Tx, tenantId: string, kind: DslKind, key: string, whyNot: string) {
  const { label } = DSL_KINDS[kind];
  const [published] = await tx.select({ definitionId: dslVersions.definitionId, version: dslVersions.version, yaml: dslVersions.yaml }).from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslDefinitions.id, dslVersions.definitionId))
    .where(and(ofDefinition(tenantId, kind, key), eq(dslVersions.status, 'published')))
    .orderBy(desc(dslVersions.version)).limit(1);
  if (published) return published;
  const [definition] = await tx.select({ id: dslDefinitions.id }).from(dslDefinitions).where(ofDefinition(tenantId, kind, key));
  throw definition ? new DslError(`这个${label}还没有发布过，${whyNot}`) : new DslError(`没有键为 ${key} 的${label}`, 404);
}

/** 要入队的定义（自己与下游标签）有任何一个已在排队或运行时拒绝，免得同一定义同时算两遍 */
async function rejectPending(tx: Tx, tenantId: string, kind: DslKind, key: string, definitionIds: string[], verb: string) {
  const [pending] = await tx.select({ key: sql<string>`${tasks.params}->>'key'` }).from(tasks).where(and(
    eq(tasks.tenantId, tenantId), eq(tasks.kind, 'gold.dsl'), inArray(tasks.status, ['queued', 'running']),
    inArray(sql`${tasks.params}->>'definitionId'`, definitionIds),
  )).limit(1);
  if (pending) throw new DslError(`${pending.key === key ? `这个${DSL_KINDS[kind].label}` : `引用它的标签 ${pending.key}`}已有计算在排队或运行中，完成后再${verb}`);
}

/**
 * 手动回刷（ADR-0025）：需要发布权限。对本定义未过期、定义版本早于生效版本的快照（统计日已有生效版本快照的不算），
 * 按各自的 asOf（同一天只算一次）以生效版本各入队一次 gold.dsl；指标连同引用它的每个已发布标签（内联生效版本的指标，不再通过校验的跳过）。
 * 已有快照不动，旧快照留到正常过期。锁住租户行后检查（ADR-0021）：本定义或要一并入队的下游标签已有任务在排队或运行时拒绝；没有可回刷的快照时拒绝。记审计。
 * 返回按的版本号、回刷的统计日与入队的任务
 */
export async function backfillDefinition(actor: CurrentMember, kind: string, key: string) {
  assertCan(actor, 'publish');
  requireKind(kind);
  return getDb().transaction(async tx => {
    // 锁住租户行：与另一次回刷、重新计算、发布定义与映射互斥，锁到以后读到的就是当前生效的版本与依赖
    await lockTenant(tx, actor.tenant.id);
    const published = await requireEffectiveVersion(tx, actor.tenant.id, kind, key, '没有可回刷的快照');
    const { days } = await staleSnapshots(tx, actor.tenant.id, kind, key, published.version);
    if (!days.length) throw new DslError(`没有需要回刷的快照：早于生效的第 ${published.version} 版的快照都已过期，或它们的统计日已有这一版的快照`);
    // ctx 里的指标就是各自生效的版本，下游标签按它内联
    const ctx = await dslContext(tx, actor.tenant.id);
    const checked = DSL_KINDS[kind].check(published.yaml, ctx);
    if (!checked.ok) throw new DslError(`对照当前已发布的登记与映射，生效的第 ${published.version} 版不再通过校验，不能回刷`, 400, checked.issues);
    const downstream = kind === 'metric' ? await downstreamTags(tx, actor.tenant.id, key, ctx) : { ready: [], skipped: [] };
    await rejectPending(tx, actor.tenant.id, kind, key, [published.definitionId, ...downstream.ready.map(t => t.tag.definitionId)], '回刷');
    await recordAudit(tx, {
      tenantId: actor.tenant.id, actor, action: 'definition.backfilled', targetType: 'definition', targetId: published.definitionId,
      detail: { kind, key, version: published.version, days, tags: downstream.ready.map(t => t.tag.key), skippedTags: downstream.skipped },
    });
    const self = { kind, key, definitionId: published.definitionId, version: published.version };
    const enqueued = [];
    // 一次回刷（所有统计日）算一批
    const batchId = randomUUID();
    for (const day of days) {
      enqueued.push(await enqueueDsl(tx, actor.tenant.id, self, checked.spec, ctx, day, 'backfill', batchId));
      for (const { tag, spec } of downstream.ready) enqueued.push(await enqueueDsl(tx, actor.tenant.id, tag, spec, ctx, day, 'backfill', batchId));
    }
    return { version: published.version, days, tasks: enqueued };
  });
}

/**
 * 手动重新计算（ADR-0028）：需要发布权限。以当天（UTC）为 asOf 按生效版本入队一次 gold.dsl，来源 manual；指标连同引用它的每个已发布标签
 * （内联生效版本的指标，不再通过校验的跳过）。已有快照不动。锁住租户行后检查（ADR-0021）：还没发布过时拒绝（第一次计算由发布入队），
 * 本定义或要一并入队的下游标签已有任务在排队或运行时拒绝。记审计。返回按的版本号、统计日与入队的任务
 */
export async function recomputeDefinition(actor: CurrentMember, kind: string, key: string) {
  assertCan(actor, 'publish');
  requireKind(kind);
  return getDb().transaction(async tx => {
    // 锁住租户行：与回刷、另一次重新计算、发布定义与映射互斥，锁到以后读到的就是当前生效的版本与依赖
    await lockTenant(tx, actor.tenant.id);
    const published = await requireEffectiveVersion(tx, actor.tenant.id, kind, key, '发布后会自动计算一次');
    const ctx = await dslContext(tx, actor.tenant.id);
    const checked = DSL_KINDS[kind].check(published.yaml, ctx);
    if (!checked.ok) throw new DslError(`对照当前已发布的登记与映射，生效的第 ${published.version} 版不再通过校验，不能重新计算`, 400, checked.issues);
    const downstream = kind === 'metric' ? await downstreamTags(tx, actor.tenant.id, key, ctx) : { ready: [], skipped: [] };
    await rejectPending(tx, actor.tenant.id, kind, key, [published.definitionId, ...downstream.ready.map(t => t.tag.definitionId)], '重新计算');
    const asOf = todayUtc();
    await recordAudit(tx, {
      tenantId: actor.tenant.id, actor, action: 'definition.recomputed', targetType: 'definition', targetId: published.definitionId,
      detail: { kind, key, version: published.version, asOf, tags: downstream.ready.map(t => t.tag.key), skippedTags: downstream.skipped },
    });
    const self = { kind, key, definitionId: published.definitionId, version: published.version };
    const batchId = randomUUID();
    const enqueued = [await enqueueDsl(tx, actor.tenant.id, self, checked.spec, ctx, asOf, 'manual', batchId)];
    for (const { tag, spec } of downstream.ready) enqueued.push(await enqueueDsl(tx, actor.tenant.id, tag, spec, ctx, asOf, 'manual', batchId));
    return { version: published.version, asOf, tasks: enqueued };
  });
}

/**
 * 丢弃草稿：回到最近的已发布版本；从没发布过的定义整个删除。用于草稿卡住（如最后保存的人离职）的情况。
 * 返回定义是否还在
 */
export async function discardDslDraft(actor: CurrentMember, kind: string, key: string) {
  assertCan(actor, 'definitions:draft');
  requireKind(kind);
  return discard(dslDefinitionAdapter, actor, await dslDefinitionCtx(actor, kind, key));
}

/**
 * 删除定义（硬删除，各版本随之级联删除；已登记的快照留到正常过期）：需要修改与删除权限。
 * 指标被已发布的标签引用（各标签最新的已发布版本，草稿不算）时拒绝并列出这些标签的键
 */
export async function deleteDefinition(actor: CurrentMember, kind: string, key: string) {
  assertCan(actor, 'definitions:write');
  requireKind(kind);
  await catalogTx(actor.tenant.id, async tx => {
    // 先锁租户行（与发布定义、映射互斥，同时发布的标签要么已提交、要么看不到这个指标），再锁定义行后查依赖
    await lockTenant(tx, actor.tenant.id);
    const [definition] = await tx.select({ id: dslDefinitions.id }).from(dslDefinitions).where(ofDefinition(actor.tenant.id, kind, key)).for('update');
    if (!definition) throw new DslError(`没有键为 ${key} 的${DSL_KINDS[kind].label}`, 404);
    const tags = kind === 'metric' ? await publishedTagsOf(tx, actor.tenant.id, key) : [];
    if (tags.length) throw new DslError(`指标 ${key} 被已发布的标签引用，不能删除：${tags.join('、')}`);
    await tx.delete(dslDefinitions).where(eq(dslDefinitions.id, definition.id));
    await recordAudit(tx, {
      tenantId: actor.tenant.id, actor, action: 'definition.deleted', targetType: 'definition', targetId: definition.id, detail: { kind, key },
    });
  });
}

/**
 * gold.dsl 成功后登记它的快照：template 为 <种类>:<键>，读到的实体取任务参数 entities（入队时由定义得出）；
 * 其余（定义版本、行数、90 天过期、不完整的映射）同分析模板的快照
 */
export const registerDslSnapshot = (tenantId: string, taskId: string) =>
  registerTaskSnapshot(tenantId, taskId, params => ({ template: `${params.kind}:${params.key}`, entities: params.entities as string[] }));

const PREVIEW_ROWS = 50;
const PREVIEW_LIMITS = { memoryLimitMb: 512, threads: 1 };

/**
 * 在只读挂载的数据湖上运行 run：先确认标准层已有 entities 与身份打通结果（sqls 里有用到设备归属的还要有 _device_owner，用到 consumer 维度的还要有 _consumer），
 * 没有时抛出说明（what 是操作名，如「预览」）；
 * 查询出错时报错里抹掉湖的凭据。只读：不建表、不入队任务、不登记快照
 */
export async function onReadOnlyLake<T>(tenantId: string, entities: string[], sqls: string[], what: string, run: (con: DuckDBConnection) => Promise<T>): Promise<T> {
  const lake = await lakeRow(tenantId);
  if (!lake || !lakeReady(lake)) throw new DslError('本租户的数据湖还没有初始化');
  const spec = lakeSpecOf(lake);
  const session = await openTenantLake(spec, PREVIEW_LIMITS, undefined, { readOnly: true });
  try {
    const present = new Set((await rows<{ name: string }>(session.con, `
      SELECT table_name AS name FROM information_schema.tables
      WHERE table_catalog = 'lake' AND table_schema = 'silver' AND table_name IN (${[...entities, '_identities', '_device_owner', '_consumer'].map(lit).join(', ')})`)).map(t => t.name));
    const missing = entities.filter(entity => !present.has(entity));
    if (missing.length) {
      throw new DslError(`标准层还没有 ${missing.map(entity => `silver.${entity}`).join('、')}：先发布 ${missing.join('、')} 的映射并合并，再${what}`);
    }
    if (!present.has('_identities')) throw new DslError(`标准层还没有身份打通结果（${IDENTITIES}）：先发布 customer 映射并合并，再${what}`);
    if (sqls.some(sql => sql.includes(DEVICE_OWNER)) && !present.has('_device_owner')) {
      throw new DslError(`标准层还没有设备归属结果（${DEVICE_OWNER}）：重新合并一次映射，再${what}`);
    }
    if (sqls.some(sql => sql.includes(CONSUMER)) && !present.has('_consumer')) {
      throw new DslError(`标准层还没有统一消费者属性（${CONSUMER}）：重新合并一次映射，再${what}`);
    }
    return await run(session.con);
  } catch (e) {
    if (e instanceof DslError) throw e;
    throw new DslError(`${what}失败：${redactLakeSecrets((e as Error).message, spec)}`);
  } finally {
    session.close();
  }
}

/**
 * 样本预览：在只读挂载的数据湖上按今天（UTC）运行定义第 version 版（默认最新一版）编译出的 SQL，返回列名、前 50 行与总行数。
 * 只执行一条 SELECT：不建表、不入队任务、不登记快照。标准层还没有定义用到的实体或身份打通结果时抛出说明；
 * 结果只有 consumer_id、维度与值，或标签的键与取值（敏感字段在校验时已被拒），查询出错时报错里抹掉湖的凭据
 */
export async function previewDefinition(actor: CurrentMember, kind: string, key: string, version?: number) {
  assertCan(actor, 'definitions:read');
  requireKind(kind);
  const [row] = await getDb().select({ version: dslVersions.version, yaml: dslVersions.yaml }).from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslDefinitions.id, dslVersions.definitionId))
    .where(and(ofDefinition(actor.tenant.id, kind, key), version === undefined ? undefined : eq(dslVersions.version, version)))
    .orderBy(desc(dslVersions.version)).limit(1);
  if (!row) throw new DslError(version === undefined ? `没有键为 ${key} 的${DSL_KINDS[kind].label}` : `没有第 ${version} 版`, 404);
  const ctx = await dslContext(getDb(), actor.tenant.id);
  const checked = DSL_KINDS[kind].check(row.yaml, ctx);
  if (!checked.ok) throw new DslError('对照当前已发布的登记与映射，这一版不再通过校验，不能预览', 400, checked.issues);
  const asOf = todayUtc();
  const sql = DSL_KINDS[kind].compile(checked.spec, ctx, asOf, key);
  return onReadOnlyLake(actor.tenant.id, DSL_KINDS[kind].entities(checked.spec, ctx), [sql], '预览', async con => {
    const reader = await con.runAndReadAll(
      `SELECT *, count(*) OVER () AS _preview_total FROM (${sql}) ORDER BY ALL LIMIT ${PREVIEW_ROWS}`);
    const columns = reader.columnNames().filter(c => c !== '_preview_total');
    const result = reader.getRowObjectsJson() as Record<string, string | number | boolean | null>[];
    return {
      version: row.version,
      asOf,
      columns,
      total: Number(result[0]?._preview_total ?? 0),
      rows: result.map(({ _preview_total: _, ...r }) => r),
    };
  });
}

/** 两版结果对比的消费者数：换了取值、只在草稿里有（新增）、只在已发布版本里有（移出） */
export interface DiffCounts { changed: number; added: number; removed: number }

/** 取值有变的一组人：新增的 before 为空，移出的 after 为空 */
export interface TagTransition { before: string | null; after: string | null; consumers: number }

/** 一个受影响的标签：两版结果对比的计数与按「原取值 → 新取值」的分组；草稿让它不再通过校验时只有原因（issue），计数为 0 */
export interface TagImpact extends DiffCounts {
  key: string;
  issue: string | null;
  transitions: TagTransition[];
}

/**
 * 发布前的影响预览：定义有草稿且有已发布版本时（否则返回 null），在只读挂载的数据湖上按今天（UTC）分别运行已发布版本与草稿，按 consumer_id 对比，只给计数。
 * 指标草稿：它自己取值变化、新增、移出的消费者数，以及引用它的每个已发布标签（最新的已发布版本，内联草稿指标）的 TagImpact；
 * 草稿让某个标签不再通过校验（如加了维度）时，那个标签只给出原因。标签草稿：只有它自己。
 * 不出 consumer_id 与明文，不建表、不入队任务、不登记快照
 */
export async function impactOf(actor: CurrentMember, kind: string, key: string) {
  assertCan(actor, 'definitions:read');
  requireKind(kind);
  const versions = await getDb().select({ version: dslVersions.version, status: dslVersions.status, yaml: dslVersions.yaml }).from(dslVersions)
    .innerJoin(dslDefinitions, eq(dslDefinitions.id, dslVersions.definitionId))
    .where(ofDefinition(actor.tenant.id, kind, key))
    .orderBy(desc(dslVersions.version));
  if (!versions.length) throw new DslError(`没有键为 ${key} 的${DSL_KINDS[kind].label}`, 404);
  const draft = versions.find(v => v.status === 'draft');
  const published = versions.find(v => v.status === 'published');
  if (!draft || !published) return null;

  const ctx = await dslContext(getDb(), actor.tenant.id);
  const asOf = todayUtc();
  /** 按 c 校验并编译一版，带上用到的实体；不通过时返回问题 */
  const compile = (k: DslKind, defKey: string, yaml: string, c: DslContext) => {
    const checked = DSL_KINDS[k].check(yaml, c);
    if (!checked.ok) return checked;
    return { ok: true as const, sql: DSL_KINDS[k].compile(checked.spec, c, asOf, defKey), entities: DSL_KINDS[k].entities(checked.spec, c) };
  };
  const before = compile(kind, key, published.yaml, ctx);
  if (!before.ok) throw new DslError(`对照当前已发布的登记与映射，生效的第 ${published.version} 版不再通过校验，算不了影响`, 400, before.issues);
  const after = compile(kind, key, draft.yaml, ctx);
  if (!after.ok) throw new DslError(`对照当前已发布的登记与映射，第 ${draft.version} 版草稿不再通过校验，算不了影响`, 400, after.issues);

  // 受影响的标签：标签草稿是它自己；指标草稿是引用它的已发布标签，旧的按已发布的指标、新的按草稿指标编译
  const entities = new Set([...before.entities, ...after.entities]);
  const tags: ({ key: string; before: string; after: string } | { key: string; issue: string })[] = [];
  if (kind === 'tag') tags.push({ key, before: before.sql, after: after.sql });
  else {
    const draftCtx = withMetric(ctx, key, checkMetric(draft.yaml, ctx));
    for (const tag of await publishedTagsReferencing(getDb(), actor.tenant.id, key)) {
      const old = compile('tag', tag.key, tag.yaml, ctx);
      const next = compile('tag', tag.key, tag.yaml, draftCtx);
      if (!old.ok) tags.push({ key: tag.key, issue: `生效的版本对照当前的登记与映射不再通过校验：${old.issues.map(i => i.message).join('；')}` });
      else if (!next.ok) tags.push({ key: tag.key, issue: `按草稿不再通过校验，发布后算不出来：${next.issues.map(i => i.message).join('；')}` });
      else {
        for (const entity of [...old.entities, ...next.entities]) entities.add(entity);
        tags.push({ key: tag.key, before: old.sql, after: next.sql });
      }
    }
  }

  return onReadOnlyLake(actor.tenant.id, [...entities], [before.sql, after.sql, ...tags.flatMap(t => ('issue' in t ? [] : [t.before, t.after]))], '预览影响', async con => {
    const impacts: TagImpact[] = [];
    for (const tag of tags) {
      if ('issue' in tag) {
        impacts.push({ key: tag.key, issue: tag.issue, changed: 0, added: 0, removed: 0, transitions: [] });
        continue;
      }
      const transitions = await rows<TagTransition>(con, compileTagDiff(tag.before, tag.after));
      const count = (match: (t: TagTransition) => boolean) => transitions.filter(match).reduce((n, t) => n + t.consumers, 0);
      impacts.push({
        key: tag.key, issue: null, transitions,
        changed: count(t => t.before !== null && t.after !== null), added: count(t => t.before === null), removed: count(t => t.after === null),
      });
    }
    return {
      version: draft.version,
      published: published.version,
      asOf,
      metric: kind === 'metric' ? (await rows<DiffCounts>(con, compileMetricDiff(before.sql, after.sql)))[0]! : null,
      tags: impacts,
    };
  });
}
