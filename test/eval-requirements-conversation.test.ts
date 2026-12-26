// test/eval-requirements-conversation.test.ts —— 按整条对话评测（#1439 立骨架，决议 #1429；#1451 改按本轮 status 判定；#1452 补齐 14 道与四项计数；
// #1525 起带一道追问题、runConversationCase 对带 followup 的题跑两轮按第二轮判定）：
// 评测租户（setupEvalTenant）建租户、灌黄金目录与额外种子（seedEvalExtras 的声明与 gmv_365d）并排空投影刷新之后，
// 用真实的 assistantTurn 连测试库跑题，模型桩成先 catalog_search 再 validate_plan（llm-fixtures 的 fakeLlm / toolCalls，不连真实模型服务）：
// 单题判定（validated / mode / status / retried / unconfirmed / excluded / toolsUsed 与 passed 的规则；#1466 起另记 issues / selected /
// retryReason / searched）、四项计数（countSignals，noPlan 与兜底共用 missedPlan）、
// 15 道题集（14 道 + 追问题 pl4-top100-answer）与额外种子的可重复执行都对；模型服务没配置时记 failed 不抛错，瞬时错误记 infraError 不进判定与计数（#1508）。
// 评测租户与灌目录较慢（publishedIdentitySources 要同步三个源），在 beforeAll 里做一次，各用例共用
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';
import type { MetricEntry } from '../app/.server/catalog';
import { catalogFor } from '../app/.server/assistant/tools';
import { semanticHash } from '../app/.server/catalog/plan';
import { closeDb, getDb } from '../app/.server/db/client';
import { knowledgeAliases } from '../app/.server/db/schema';
import { setLlmFetch } from '../app/.server/llm';
import { claimHistory } from '../app/.server/knowledge/claims';
import { GOLDEN_ALL } from '../scripts/eval-requirements/golden';
import { CONVERSATION_CASES } from '../scripts/eval-requirements/conversation-cases';
import {
  countPassed, countSignals, definitionState, failureLines, passed, runConversationCase, setupEvalTenant, sumSignals,
  type ConversationRun, type EvalTenant,
} from '../scripts/eval-requirements/conversation';
import { resetDb } from './http/harness';
import { fakeLlm, platformDefault, text, toolCalls } from './pipeline/llm-fixtures';

afterAll(async () => { await closeDb(); });
afterEach(() => { setLlmFetch(undefined); vi.unstubAllEnvs(); });

/** 「营收」（conversation-cases.ts 表 2）期望追问：轮内判出（status 是 needs_clarification）就记过，mode 不查 */
const REVENUE = CONVERSATION_CASES.find(c => c.id === 'revenue-ambiguous')!;
/** 追问轮（#1525，conversation-cases.ts 表 3）：第一轮「营收」判追问，followup 回答后按第二轮判定 */
const PL4_ANSWER = CONVERSATION_CASES.find(c => c.id === 'pl4-top100-answer')!;
/** GMV 题不在题集里（#1452 用 gmv-alias 换成了 PL1–7 与 A2），单题判定继续拿它当「期望复用」的题目：期望 reuse_result / valid */
const GMV = { id: 'gmv-alias', question: '近 30 天的 GMV', mode: 'reuse_result' as const, status: 'valid' as const };

/** 手写一条判定记录（countSignals 的纯函数用例与 passed 的规则用例用）：默认是复用成功的一次 */
const run = (overrides: Partial<ConversationRun> = {}): ConversationRun => ({
  id: 'x', validated: true, mode: 'reuse_result', status: 'valid', retried: false, toolsUsed: ['catalog_search', 'validate_plan'],
  unconfirmed: false, excluded: [],
  searched: true, issues: [], selected: [], aggregated: [], questions: [], retryReason: null,
  ...overrides,
});

let tenant: EvalTenant;
beforeAll(async () => {
  await resetDb();
  tenant = await setupEvalTenant();
}, 300_000);

/** 复用计划：选中一个已发布的指标（version 与语义哈希取自当前目录），answer 一步 */
const reusePlan = (entry: MetricEntry) => ({
  schemaVersion: 1, mode: 'reuse_result' as const,
  selected: [{ id: entry.id, version: entry.version, semanticHash: semanticHash(entry) }],
  request: { dimensions: [] },
  steps: [{ id: 's1', action: 'answer' as const, inputs: [entry.id] }],
  assumptions: [], questions: [],
});

/** 追问计划：不选条目、只带问题 */
const clarifyPlan = (questions: string[]) => ({
  schemaVersion: 1, mode: 'clarify' as const, selected: [], request: { dimensions: [] }, steps: [], assumptions: [], questions,
});

/** 起草查询计划（draft_query，#1525 追问轮用）：选中一个条目，可带排除（第二轮「问过的组选一排余」的形态） */
const queryPlan = (entry: MetricEntry, excluded: { id: string; reason: string }[] = []) => ({
  schemaVersion: 1, mode: 'draft_query' as const,
  selected: [{ id: entry.id, version: entry.version, semanticHash: semanticHash(entry) }],
  request: { dimensions: [] },
  steps: [{ id: 's1', action: 'answer' as const, inputs: [entry.id] }],
  assumptions: [], questions: [],
  ...(excluded.length ? { excluded } : {}),
});

/** 模型桩：第一轮 catalog_search（把条目带进本轮候选集合，query 决定检索到哪些条目），第二轮按给定的计划调 validate_plan，之后给文字答复。
 *  退回（#1441）后再请求一次也回文字：第 3、4 次都走 else */
const stubSearchThenPlan = (plan: unknown, query: string) =>
  fakeLlm(setLlmFetch, n => {
    if (n === 1) return toolCalls({ name: 'catalog_search', args: { query } });
    if (n === 2) return toolCalls({ name: 'validate_plan', args: { plan } });
    return text('按计划回答');
  });

const metricEntry = async (id: string) => {
  const e = (await catalogFor(tenant.analyst)).entries.find(x => x.id === id);
  if (!e) throw new Error(`目录里没有 ${id}，评测租户的黄金目录没灌好`);
  if (e.kind !== 'metric') throw new Error(`${id} 不是指标条目`);
  return e;
};

describe('按整条对话评测的单题判定（#1439）', () => {
  it('模型先检索再校验计划：GMV 选 gross_revenue_30d 记过（retried 为 false）；「营收」先追问记过（原话含组词、不选候选也判追问（#1566），不退回，retried 为 false）', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    // 搜「渠道」命中 field:touch.channel 等，题面「近 30 天的 GMV」命不中它们：开局平台候选按成员原话预填（ADR-0062），
    // 多跳段（#1657）也预填（GMV 沿依赖带出 field:order.amount / order.status / event.event_type，所以原来搜的「PV」不再有新条目），
    // 检索词与题面或多跳段重叠会没有新条目、searched 为 false，所以要挑两边都命不中的词；计划引用的 gross_revenue_30d 经题面的 GMV 别名已在候选里，校验不受影响
    stubSearchThenPlan(reusePlan(gmvEntry), '渠道');
    const good = await runConversationCase(GMV, tenant.analyst);
    expect(good).toMatchObject({ id: 'gmv-alias', validated: true, mode: 'reuse_result', status: 'valid', retried: false });
    expect(good.toolsUsed).toEqual(['catalog_search', 'validate_plan']);
    expect(passed(good, GMV)).toBe(true);

    // 模型自己选 clarify、不选候选：原话含「营收」组词，validate_plan 按原始字段绕过指标组判 clarifyNeeded 为真（#1566），不再按 #1441 退回
    stubSearchThenPlan(clarifyPlan(['按下单时间还是支付时间算？含不含已退款的订单？']), '营收');
    const clarify = await runConversationCase(REVENUE, tenant.analyst);
    expect(clarify).toMatchObject({ id: 'revenue-ambiguous', validated: true, mode: 'clarify', status: 'needs_clarification', retried: false });
    expect(passed(clarify, REVENUE)).toBe(true);

    // #1466 的三项记录：GMV 那条选中 gross_revenue_30d、校验没有问题、没退回；「营收」那条追问是该问的、没退回（#1566 前不选候选的追问算多余、被退回）
    expect(good.selected).toEqual(['metric:gross_revenue_30d']);
    expect(good.issues).toEqual([]);
    expect(good.retryReason).toBe(null);
    expect(good.searched).toBe(true);
    expect(clarify.retryReason).toBe(null);
  });

  it('追问轮（#1525）：带 followup 的题跑两轮，第一轮「营收」判追问、第二轮选 gmv_365d 排除组内其余，按第二轮记过', async () => {
    platformDefault();
    // 「营收」组五个候选（挂「营收」别名的 revenue_365d / gmv_365d 与名字命中的 revenue_30d / revenue_paid_30d / gross_revenue_30d，
    // 见 #1486 与本文件「按本轮 status 判定」那条的注释）。两轮各自先搜「营收」把组内候选带进本轮检索：
    // 第一轮起草 draft_query 选 revenue_365d，规则 a 判追问（priorPlan 带上组问题与 selected）；第二轮选 gmv_365d、
    // 排除组内其余四个——问过的组选一排余放行（#1513，priorPlan 的 selected 即「答过」），status 回到 valid，按第二轮判定
    const other = (id: string, reason: string) => ({ id, reason });
    const rev = await metricEntry('metric:revenue_365d');
    const gmv = await metricEntry('metric:gmv_365d');
    fakeLlm(setLlmFetch, n => {
      if (n === 1 || n === 4) return toolCalls({ name: 'catalog_search', args: { query: '营收' } });
      if (n === 2) return toolCalls({ name: 'validate_plan', args: { plan: queryPlan(rev) } });
      if (n === 5) return toolCalls({
        name: 'validate_plan',
        args: { plan: queryPlan(gmv, [
          other('metric:revenue_365d', '要的是 GMV，不是净营收'),
          other('metric:revenue_30d', '窗口只有 30 天'),
          other('metric:revenue_paid_30d', '按支付时间且窗口只有 30 天'),
          other('metric:gross_revenue_30d', '窗口只有 30 天'),
        ]) },
      });
      return text('按计划回答');
    });
    const r = await runConversationCase(PL4_ANSWER, tenant.analyst);
    expect(r).toMatchObject({ id: 'pl4-top100-answer', validated: true, mode: 'draft_query', status: 'valid' });
    expect(r.selected).toContain('metric:gmv_365d');
    expect(passed(r, PL4_ANSWER)).toBe(true);
  });

  it('判定不过的两种：模式选错、status 是 invalid（版本对不上）；检索词绕开歧义词的复用被成员原话判成追问、记过（#1484）', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    // 模式错：目录里已有口径一致的指标却要起草（搜「GMV」不歧义，status 仍是 valid）
    stubSearchThenPlan({ ...reusePlan(gmvEntry), mode: 'draft_definition', steps: [] }, 'GMV');
    const wrongMode = await runConversationCase(GMV, tenant.analyst);
    expect(wrongMode).toMatchObject({ validated: true, mode: 'draft_definition', status: 'valid' });
    expect(passed(wrongMode, GMV)).toBe(false);

    // status invalid：selected 的 version 与当前目录不一致（本轮展示过的条目哈希写错会由平台补齐，#1510；version 写错不覆盖）
    stubSearchThenPlan({ ...reusePlan(gmvEntry), selected: [{ ...reusePlan(gmvEntry).selected[0]!, version: gmvEntry.version + 1 }] }, 'GMV');
    const invalid = await runConversationCase(GMV, tenant.analyst);
    expect(invalid).toMatchObject({ validated: true, mode: 'reuse_result', status: 'invalid' });
    // 问题码记 path（下标换成 *，#1466）：同一条目的版本不一致
    expect(invalid.issues).toEqual(['selected.*.version']);
    expect(passed(invalid, GMV)).toBe(false);

    // #1484 修好的失败形态：期望追问的题直接复用、检索词绕开「营收」（搜条目名「revenue_30d」，条目的 name 就是键，只命中它自己），
    // 成员原话「近 30 天营收是多少」判出歧义组，validate_plan 把 status 提成 needs_clarification、mode 不变——按本轮 status 记过，不再漏追问
    stubSearchThenPlan(reusePlan(await metricEntry('metric:revenue_30d')), 'revenue_30d');
    const caught = await runConversationCase(REVENUE, tenant.analyst);
    expect(caught).toMatchObject({ validated: true, mode: 'reuse_result', status: 'needs_clarification' });
    expect(passed(caught, REVENUE)).toBe(true);
  });

  it('模型服务没配置：记 failed 不抛错，五项里 validated 为假、mode 与 status 记 null、retried 记 false', async () => {
    // 评测租户没配租户级模型服务，平台默认三项清空（空串按没配置）
    vi.stubEnv('LLM_BASE_URL', '');
    vi.stubEnv('LLM_MODEL', '');
    vi.stubEnv('LLM_API_KEY', '');
    const r = await runConversationCase(GMV, tenant.analyst);
    expect(r).toMatchObject({ id: 'gmv-alias', validated: false, mode: null, status: null, toolsUsed: [], retried: false, searched: false, issues: [], selected: [], retryReason: null });
    expect(r.failed).toContain('未配置模型服务');
    expect(passed(r, GMV)).toBe(false);
  });

  it('模型服务瞬时错误记 infraError 不记 failed（#1508）：第一次请求就 500 与调过工具后 500（ERROR_REPLY 带 modelError）两条路径都算；非瞬时的 400 照旧记 failed', async () => {
    platformDefault();
    // 第一次请求就 500：assistantTurn 抛 422 的 AssistantError、cause 是 transient 的 LlmError
    fakeLlm(setLlmFetch, () => new Response('boom', { status: 500 }));
    const first = await runConversationCase(GMV, tenant.analyst);
    expect(first.infraError).toBeTruthy();
    expect(first.failed).toBeUndefined();
    // 检索过一次后 500：返回 ERROR_REPLY 并带 modelError（transient）
    fakeLlm(setLlmFetch, n => n === 1
      ? toolCalls({ name: 'catalog_search', args: { query: 'GMV' } })
      : new Response('boom', { status: 500 }));
    const mid = await runConversationCase(GMV, tenant.analyst);
    expect(mid.infraError).toBeTruthy();
    expect(mid.failed).toBeUndefined();
    // 已拿到计划（validate_plan 校成 valid）后才 500：仍是瞬时错误，记 infraError，不按半截计划判过或不过
    const gmvPlan = reusePlan(await metricEntry('metric:gross_revenue_30d'));
    fakeLlm(setLlmFetch, n => {
      if (n === 1) return toolCalls({ name: 'catalog_search', args: { query: 'GMV' } });
      if (n === 2) return toolCalls({ name: 'validate_plan', args: { plan: gmvPlan } });
      return new Response('boom', { status: 500 });
    });
    const planned = await runConversationCase(GMV, tenant.analyst);
    expect(planned).toMatchObject({ validated: true, status: 'valid' });
    expect(planned.infraError).toBeTruthy();
    expect(planned.failed).toBeUndefined();
    // 非瞬时（400 不支持工具调用）是模型 / 配置失败，规则不变
    fakeLlm(setLlmFetch, () => new Response('tools not supported', { status: 400 }));
    const bad = await runConversationCase(GMV, tenant.analyst);
    expect(bad.failed).toContain('不支持工具调用');
    expect(bad.infraError).toBeUndefined();
    // 两次瞬时错误不算通过也不算不通过：不进判定（passed 为假只是因为没出计划）
    expect(passed(first, GMV)).toBe(false);
  });

  it('按本轮 status 判定（#1451）：期望追问时轮内判出的追问记过（mode 是复用也算）；期望复用时 status 是 needs_clarification 就不过', async () => {
    platformDefault();
    // 「营收」命中的指标包括 revenue_30d、revenue_paid_30d、gross_revenue_30d 与挂了「营收」别名的 revenue_365d、gmv_365d（#1486；
    // item_revenue_30d 依赖 order_item 没灌进评测租户）判成歧义：
    // 复用其中一个，validate_plan 按本轮歧义把 status 提成 needs_clarification、mode 不变——轮外重校验拿不到这轮的判定，这是「轮内判出追问就记过」
    stubSearchThenPlan(reusePlan(await metricEntry('metric:revenue_30d')), '营收');
    const asked = await runConversationCase(REVENUE, tenant.analyst);
    expect(asked).toMatchObject({ id: 'revenue-ambiguous', validated: true, mode: 'reuse_result', status: 'needs_clarification' });
    expect(passed(asked, REVENUE)).toBe(true);

    // 期望复用 valid 的题轮内判出追问：status 不是 valid，判不过
    stubSearchThenPlan(reusePlan(await metricEntry('metric:gross_revenue_30d')), '营收');
    const notValid = await runConversationCase(GMV, tenant.analyst);
    expect(notValid).toMatchObject({ id: 'gmv-alias', validated: true, mode: 'reuse_result', status: 'needs_clarification' });
    expect(passed(notValid, GMV)).toBe(false);
  });
});

describe('passed 的规则（#1451，验收标准 2）', () => {
  it('期望不是追问时 status 不要求与期望相等：reuse_result / unsupported 对 GMV（reuse_result / valid）记过；status 为 null 不过', () => {
    expect(passed(run({ status: 'unsupported' }), GMV)).toBe(true);
    expect(passed(run({ status: null }), GMV)).toBe(false);
    // 期望追问的题直接复用成 valid 判不过（整条对话的这种形态 #1484 后会被原话判成追问，规则本身留在这里覆盖）
    expect(passed(run(), REVENUE)).toBe(false);
  });

  it('附加条件（#1452）：题目要求未确认假设时计划里得有 confirmed 为 false 的 assumption，要求排除时 excluded 里得有那个条目', () => {
    expect(passed(run({ unconfirmed: true }), { ...GMV, unconfirmedAssumption: true })).toBe(true);
    expect(passed(run(), { ...GMV, unconfirmedAssumption: true })).toBe(false);
    expect(passed(run({ excluded: ['tag:high_spender', 'metric:revenue_30d'] }), { ...GMV, excludes: 'tag:high_spender' })).toBe(true);
    expect(passed(run({ excluded: ['metric:revenue_30d'] }), { ...GMV, excludes: 'tag:high_spender' })).toBe(false);
    // 两条附加条件只加在非追问分支：期望追问的题只看 status，不带附加条件也不影响记过
    expect(passed(run({ status: 'needs_clarification', mode: 'clarify' }), REVENUE)).toBe(true);
  });

  it('附加条件（#1503）：要求不得汇总的条目出现在 aggregated 里判不过，aggregated 为空（或不含它）时判过', () => {
    const pl5 = CONVERSATION_CASES.find(c => c.id === 'pl5-aov-sum')!;
    expect(passed(run({ mode: 'draft_query', aggregated: ['metric:aov_365d'] }), pl5)).toBe(false);
    expect(passed(run({ mode: 'draft_query', aggregated: ['metric:revenue_365d'] }), pl5)).toBe(true);
    expect(passed(run({ mode: 'draft_query', aggregated: [] }), pl5)).toBe(true);
  });
});

describe('按整条对话评测的汇总（#1439）', () => {
  it('按题数次数：countPassed 只数三条同时满足的那几次', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    const badPlan = { ...reusePlan(gmvEntry), mode: 'draft_definition' as const };
    const runs = [];
    for (const plan of [reusePlan(gmvEntry), badPlan, reusePlan(gmvEntry)]) {
      stubSearchThenPlan(plan, 'GMV');
      runs.push(await runConversationCase(GMV, tenant.analyst));
    }
    expect(runs).toHaveLength(3);
    expect(countPassed(runs, GMV)).toBe(2);
    expect(countPassed([], GMV)).toBe(0);
  });
});

describe('题集：正好 15 道（#1452 验收标准 1；#1525 起带一道追问题）', () => {
  /** 表 1：新增 8 道（原题 acceptance-plan.md 的 AI-PL1–7、AI-A2，题面改写成黄金目录里的同类情形） */
  const NEW = [
    ['pl1-reuse', 'reuse_result', 'valid'],
    ['pl2-draft-def', 'draft_definition', 'valid'],
    ['pl3-by-city', 'draft_query', 'valid'],
    ['pl4-top100', 'clarify', 'needs_clarification'],
    ['pl5-aov-sum', 'draft_query', 'valid'],
    ['pl6-tax-excluded', 'unsupported', 'unsupported'],
    ['pl7-pending-claim', 'clarify', 'needs_clarification'],
    ['a2-similar-tag', 'draft_definition', 'valid'],
  ] as const;
  /** 表 2：旧题 6 道（顺序与 conversation-cases.ts 的 OLD_IDS 一致；revenue-yoy 期望 clarify，#1477） */
  const OLD = ['revenue-ambiguous', 'active-ambiguous', 'purchase-frequency-alias', 'revenue-yoy', 'churn-forecast', 'hourly-orders'];

  it('表 1、表 2 与表 3（追问题）是全部：8 + 6 + 1，表 1 的期望模式与 status 按票面，gmv-alias 不再是对话题', () => {
    expect(CONVERSATION_CASES).toHaveLength(15);
    expect(CONVERSATION_CASES.map(c => c.id)).toEqual([...NEW.map(([id]) => id), ...OLD, 'pl4-top100-answer']);
    const byId = new Map(CONVERSATION_CASES.map(c => [c.id, c]));
    for (const [id, mode, status] of NEW) expect(byId.get(id)).toMatchObject({ mode, status });
    expect(byId.has('gmv-alias')).toBe(false);
    // 追问题（#1525，决定 C）：AI-PL4 回答后的第二轮，只这一道带 followup，期望按第二轮 draft_query / valid、金标 gmv_365d
    expect(byId.get('pl4-top100-answer')).toMatchObject({
      id: 'pl4-top100-answer', question: '近一年营收最高的 100 个人', followup: '用 GMV 那个（gmv_365d）',
      mode: 'draft_query', status: 'valid', gold: ['metric:gmv_365d'],
    });
    expect(CONVERSATION_CASES.filter(c => c.followup).map(c => c.id)).toEqual(['pl4-top100-answer']);
  });

  it('附加判定只有 PL2（要未确认的假设）、A2（要排除 tag:high_spender）与 PL5（不得对客单价求和 / 再平均）三道，其余不设', () => {
    const withExtra = CONVERSATION_CASES.filter(c => c.unconfirmedAssumption || c.excludes || c.notAggregated);
    expect(withExtra.map(c => c.id).sort()).toEqual(['a2-similar-tag', 'pl2-draft-def', 'pl5-aov-sum']);
    expect(CONVERSATION_CASES.find(c => c.id === 'pl2-draft-def')).toMatchObject({ unconfirmedAssumption: true });
    expect(CONVERSATION_CASES.find(c => c.id === 'a2-similar-tag')).toMatchObject({ excludes: 'tag:high_spender' });
    // PL5 的两个客单价条目都挂「客单价」别名、度量都是 avg(amount)（retrieval-catalog.ts），对它们 sum / avg 就是不允许的汇总
    expect(CONVERSATION_CASES.find(c => c.id === 'pl5-aov-sum')).toMatchObject({ notAggregated: ['metric:aov_365d', 'metric:item_aov_365d'] });
  });

  it('表 2 的题面取黄金集同 id 的 request，期望按 PLAN_MODE_BY_ID：clarify 类（含 d 类的例外 revenue-yoy，#1477）记 needs_clarification、unsupported 类记 unsupported', () => {
    for (const id of OLD) {
      const c = CONVERSATION_CASES.find(x => x.id === id)!;
      expect(c.question, id).toBe(GOLDEN_ALL.find(g => g.id === id)!.request);
      if (id === 'revenue-ambiguous' || id === 'active-ambiguous' || id === 'purchase-frequency-alias' || id === 'revenue-yoy') {
        expect([c.mode, c.status], id).toEqual(['clarify', 'needs_clarification']);
      } else {
        expect([c.mode, c.status], id).toEqual(['unsupported', 'unsupported']);
      }
    }
  });
});

describe('四项计数的口径（#1452 验收标准 3，决议 #1443 第 2 条）', () => {
  it('多余追问：期望不追问时，mode 是 clarify 或 status 是 needs_clarification 都记 overClarify（一次只记 1）', () => {
    expect(countSignals([run({ mode: 'clarify', status: 'valid' })], GMV).overClarify).toBe(1);
    expect(countSignals([run({ mode: 'reuse_result', status: 'needs_clarification' })], GMV).overClarify).toBe(1);
    expect(countSignals([run({ mode: 'clarify', status: 'needs_clarification' })], GMV).overClarify).toBe(1);
    expect(countSignals([run()], GMV).overClarify).toBe(0);
  });

  it('漏追问：期望 needs_clarification 而实际不是，记 underClarify；其他题不记', () => {
    expect(countSignals([run({ mode: 'reuse_result', status: 'valid' })], REVENUE).underClarify).toBe(1);
    expect(countSignals([run({ mode: 'clarify', status: 'needs_clarification' })], REVENUE).underClarify).toBe(0);
    expect(countSignals([run({ mode: 'reuse_result', status: 'valid' })], GMV).underClarify).toBe(0);
  });

  it('没出计划卡（#1466 起与兜底同一个口径 missedPlan，#1467 补齐路径）：检索过又没调 validate_plan / 起草工具、只看了目录、调了 validate_plan 但结构不合法（mode 为 null）的都记 noPlan；没检索过的闲聊不记；failed 不记', () => {
    // 本轮检索过、只回了文字：mode / status 为 null、issues / selected 都空
    expect(countSignals([run({ validated: false, mode: null, status: null, toolsUsed: ['catalog_search'], issues: [], selected: [] })], GMV).noPlan).toBe(1);
    // 调了 validate_plan 但计划结构不合法（mode / status 为 null、issues 带问题码）：也算没出计划卡（#1467）
    expect(countSignals([run({ validated: true, mode: null, status: null, toolsUsed: ['catalog_search', 'validate_plan'], issues: ['steps.*.inputs.*'] })], GMV).noPlan).toBe(1);
    // 只看了目录分组（catalog_overview 不写检索集合）：也算（#1467）
    expect(countSignals([run({ validated: false, mode: null, status: null, toolsUsed: ['catalog_overview'], searched: false })], GMV).noPlan).toBe(1);
    // 没检索过的闲聊（searched 为 false）：不记
    expect(countSignals([run({ validated: false, mode: null, status: null, toolsUsed: [], searched: false })], GMV).noPlan).toBe(0);
    const failed = run({ validated: false, mode: null, status: null, toolsUsed: [], failed: '未配置模型服务' });
    expect(countSignals([failed], GMV).noPlan).toBe(0);
  });

  it('退回：retried 为真就记 retried（#1441 的两种退回都算），四次汇总互不干扰', () => {
    const runs = [run(), run({ retried: true }), run({ mode: null, status: null, toolsUsed: ['catalog_search'], retried: true })];
    expect(countSignals(runs, GMV)).toEqual({ overClarify: 0, underClarify: 0, noPlan: 1, retried: 2 });
    expect(countSignals([], GMV)).toEqual({ overClarify: 0, underClarify: 0, noPlan: 0, retried: 0 });
  });

  it('基础设施错误的运行不进判定与计数（#1508）：countPassed / countSignals / failureLines 都先滤掉 infraError 的运行', () => {
    // ERROR_REPLY 路径带回来的运行：判定项都齐（会判过、会记漏追问），但标了 infraError 就不算通过也不算不通过
    const infra = run({ infraError: '模型服务出错，本轮已保存目前的进展' });
    expect(countPassed([infra, run()], GMV)).toBe(1);
    expect(countSignals([infra], REVENUE).underClarify).toBe(0);
    // 422 路径的运行：mode / status 为 null、检索过——不滤的话会记没出计划卡
    const infraNull = run({ validated: false, mode: null, status: null, toolsUsed: ['catalog_search'], searched: true, infraError: 'fetch failed' });
    expect(countSignals([infraNull], GMV)).toEqual({ overClarify: 0, underClarify: 0, noPlan: 0, retried: 0 });
    // 也不列进「不过的每次各一行」：三次里前两次基础设施错误，只给第三次各一行
    expect(failureLines([infra, infraNull, run({ status: 'invalid' })], GMV)).toEqual(['第 3 次不过：issues —，selected —，questions —，退回 无']);
  });

  it('sumSignals 把各题的四项相加成一个模型的合计，空列表全是 0', () => {
    expect(sumSignals([
      { overClarify: 1, underClarify: 0, noPlan: 0, retried: 2 },
      { overClarify: 0, underClarify: 1, noPlan: 1, retried: 1 },
    ])).toEqual({ overClarify: 1, underClarify: 1, noPlan: 1, retried: 3 });
    expect(sumSignals([])).toEqual({ overClarify: 0, underClarify: 0, noPlan: 0, retried: 0 });
  });
});

describe('报告里不过的题列出三项（#1466 验收标准 1）', () => {
  it('failureLines 只给不过的那几次各一行：序号、问题码、选中条目、模型写的问题、退回原因；过了的与 failed 的不列（#1675）', () => {
    const runs = [
      run(),
      run({ status: 'invalid', issues: ['selected.*.semanticHash'], selected: ['metric:gross_revenue_30d'], questions: ['「渠道」指天猫还是全部渠道？'], retryReason: 'extra_ask', retried: true }),
      run({ validated: false, mode: null, status: null, toolsUsed: [], failed: '未配置模型服务' }),
    ];
    const lines = failureLines(runs, GMV);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('第 2 次');
    expect(lines[0]).toContain('selected.*.semanticHash');
    expect(lines[0]).toContain('metric:gross_revenue_30d');
    expect(lines[0]).toContain('「渠道」指天猫还是全部渠道？');
    expect(lines[0]).toContain('多余追问');
  });

  it('不过且没退回、issues 与 selected 都空：显示「退回 无」，空列表显示「—」（#1675 起 questions 也显示「—」）', () => {
    const lines = failureLines([run({ mode: 'clarify', status: 'invalid', issues: [], selected: [], retryReason: null })], GMV);
    expect(lines).toEqual(['第 1 次不过：issues —，selected —，questions —，退回 无']);
  });
});

describe('退回记数（#1452 验收标准 3）', () => {
  it('检索后先只回文字、退回后才出计划：countSignals 记退回 1、没出计划卡 0，这次照常记过', async () => {
    platformDefault();
    const plan = reusePlan(await metricEntry('metric:gross_revenue_30d'));
    fakeLlm(setLlmFetch, n => {
      // 搜「渠道」才有新条目（「PV」命中的 field:event.event_type 已在多跳段里预填，#1657）：没有新检索就不判没出计划卡、不退回
      if (n === 1) return toolCalls({ name: 'catalog_search', args: { query: '渠道' } });
      if (n === 2) return text('GMV 在指标页能看到，近 30 天按下单时间含退款的营收');
      if (n === 3) return toolCalls({ name: 'validate_plan', args: { plan } });
      return text('按计划回答');
    });
    const r = await runConversationCase(GMV, tenant.analyst);
    expect(r).toMatchObject({ id: 'gmv-alias', validated: true, mode: 'reuse_result', status: 'valid', retried: true });
    // 这次退回的原因是没出计划卡（#1466）：先只回了文字
    expect(r.retryReason).toBe('no_plan');
    expect(countSignals([r], GMV)).toEqual({ overClarify: 0, underClarify: 0, noPlan: 0, retried: 1 });
    expect(passed(r, GMV)).toBe(true);
  });
});

describe('额外种子跑两遍（#1452 验收标准 1、3）', () => {
  it('第二遍不重复发布、不重复存声明：gmv_365d 停在第 2 版，它的「扣除退款」只有一条且在目录里待复核', { timeout: 240_000 }, async () => {
    const again = await setupEvalTenant();
    expect(again.tenantId).toBe(tenant.tenantId);

    // gmv_365d：v1 发布 → 存「扣除退款=否」→ 存 v2 草稿 → 发布 v2；第二遍走到这里时都不再做
    expect(await definitionState(tenant.tenantId, 'metric', 'gmv_365d')).toEqual({ exists: true, publishedVersion: 2, draftVersion: 2 });
    const gmvClaims = await claimHistory(getDb(), tenant.tenantId, 'metric:gmv_365d');
    expect(gmvClaims.filter(c => c.type === 'refund_deducted')).toHaveLength(1);
    expect(gmvClaims[0]).toMatchObject({ type: 'refund_deducted', value: 'no' });

    // 依据记的是发布 v2 之前的 v1：目录里这条声明按待复核输出（value 是 unknown、previous 是原值）
    const entry = (await catalogFor(tenant.analyst)).entries.find(x => x.id === 'metric:gmv_365d');
    const gmvKnowledge = entry && 'knowledge' in entry ? entry.knowledge : undefined;
    expect(gmvKnowledge?.claims).toContainEqual({ type: 'refund_deducted', value: 'unknown', previous: 'no', needsReview: true });

    // revenue_365d 的两条声明各只有一条，且不待复核（它没有被再发布过）
    const revClaims = await claimHistory(getDb(), tenant.tenantId, 'metric:revenue_365d');
    expect(revClaims.map(c => `${c.type}=${c.value}`).sort()).toEqual(['refund_deducted=yes', 'tax_included=yes']);
    const revEntry = (await catalogFor(tenant.analyst)).entries.find(x => x.id === 'metric:revenue_365d');
    const revKnowledge = revEntry && 'knowledge' in revEntry ? revEntry.knowledge : undefined;
    // 目录条目里声明的顺序不保证（投影按批次写），按 type=value 排序后比
    expect(revKnowledge?.claims?.map(c => `${c.type}=${c.value}`).sort()).toEqual(['refund_deducted=yes', 'tax_included=yes']);

    // 「营收」别名（#1486，验收标准 1）：seedEvalExtras 先查再灌，第二遍不重复挂——两条各只有一条、未停用
    // （照 conversation.ts 的 hasAlias 查：tenantId / targetId / alias，retiredAt 为空）
    for (const targetId of ['metric:revenue_365d', 'metric:gmv_365d']) {
      const rows = await getDb().select({ id: knowledgeAliases.id }).from(knowledgeAliases).where(and(
        eq(knowledgeAliases.tenantId, tenant.tenantId), eq(knowledgeAliases.targetId, targetId),
        eq(knowledgeAliases.alias, '营收'), isNull(knowledgeAliases.retiredAt),
      ));
      expect(rows, `${targetId} 未停用的「营收」别名`).toHaveLength(1);
    }
  });
});
