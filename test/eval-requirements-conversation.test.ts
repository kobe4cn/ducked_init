// test/eval-requirements-conversation.test.ts —— 按整条对话评测的骨架（#1439，决议 #1429；#1451 改按本轮 status 判定）：
// 评测租户（setupEvalTenant）建租户、灌黄金目录并排空投影刷新之后，用真实的 assistantTurn 连测试库对两道题各跑一轮，
// 模型桩成先 catalog_search 再 validate_plan（llm-fixtures 的 fakeLlm / toolCalls，不连真实模型服务）：单题判定
// （validated / mode / status / retried / toolsUsed 五项与 passed 的新规则）与按题的次数汇总（countPassed）都对；
// 模型服务没配置时记 failed 不抛错。
// 评测租户与灌目录较慢（publishedIdentitySources 要同步三个源），在 beforeAll 里做一次，各用例共用
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MetricEntry } from '../app/.server/catalog';
import { catalogFor } from '../app/.server/assistant/tools';
import { semanticHash } from '../app/.server/catalog/plan';
import { closeDb } from '../app/.server/db/client';
import { setLlmFetch } from '../app/.server/llm';
import { CONVERSATION_CASES } from '../scripts/eval-requirements/conversation-cases';
import { countPassed, passed, runConversationCase, setupEvalTenant, type EvalTenant } from '../scripts/eval-requirements/conversation';
import { resetDb } from './http/harness';
import { fakeLlm, platformDefault, text, toolCalls } from './pipeline/llm-fixtures';

afterAll(async () => { await closeDb(); });
afterEach(() => { setLlmFetch(undefined); vi.unstubAllEnvs(); });

/** 「营收」（conversation-cases.ts）期望追问：轮内判出（status 是 needs_clarification）就记过，mode 不查 */
const REVENUE = CONVERSATION_CASES.find(c => c.id === 'revenue-ambiguous')!;
/** GMV 题写成局部常量（#1452 会把它从 CONVERSATION_CASES 里去掉）：期望 reuse_result / valid */
const GMV = { id: 'gmv-alias', question: '近 30 天的 GMV', mode: 'reuse_result' as const, status: 'valid' as const };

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
  it('模型先检索再校验计划：GMV 选 gross_revenue_30d 记过（retried 为 false）；「营收」先追问记过（多余追问被退回一次，retried 为 true）', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    // 搜「GMV」只命中 gross_revenue_30d（别名），不歧义
    stubSearchThenPlan(reusePlan(gmvEntry), 'GMV');
    const good = await runConversationCase(GMV, tenant.analyst);
    expect(good).toMatchObject({ id: 'gmv-alias', validated: true, mode: 'reuse_result', status: 'valid', retried: false });
    expect(good.toolsUsed).toEqual(['catalog_search', 'validate_plan']);
    expect(passed(good, GMV)).toBe(true);

    // 模型自己选 clarify（validate_plan 判 clarifyNeeded 为 false）按 #1441 退回一次，retried 记 true
    stubSearchThenPlan(clarifyPlan(['按下单时间还是支付时间算？含不含已退款的订单？']), '营收');
    const clarify = await runConversationCase(REVENUE, tenant.analyst);
    expect(clarify).toMatchObject({ id: 'revenue-ambiguous', validated: true, mode: 'clarify', status: 'needs_clarification', retried: true });
    expect(passed(clarify, REVENUE)).toBe(true);
  });

  it('判定不过的三种：模式选错、status 是 invalid（语义哈希对不上）、期望 clarify 却直接复用', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    // 模式错：目录里已有口径一致的指标却要起草（搜「GMV」不歧义，status 仍是 valid）
    stubSearchThenPlan({ ...reusePlan(gmvEntry), mode: 'draft_definition', steps: [] }, 'GMV');
    const wrongMode = await runConversationCase(GMV, tenant.analyst);
    expect(wrongMode).toMatchObject({ validated: true, mode: 'draft_definition', status: 'valid' });
    expect(passed(wrongMode, GMV)).toBe(false);

    // status invalid：selected 的语义哈希与当前目录不一致
    stubSearchThenPlan({ ...reusePlan(gmvEntry), selected: [{ ...reusePlan(gmvEntry).selected[0]!, semanticHash: 'stale' }] }, 'GMV');
    const invalid = await runConversationCase(GMV, tenant.analyst);
    expect(invalid).toMatchObject({ validated: true, mode: 'reuse_result', status: 'invalid' });
    expect(passed(invalid, GMV)).toBe(false);

    // 期望追问的题复用成 valid：搜条目名「revenue_30d」（条目的 name 就是键，只命中它自己，不会被代码判成追问），
    // mode 与 status 都与期望不符，判不过
    stubSearchThenPlan(reusePlan(await metricEntry('metric:revenue_30d')), 'revenue_30d');
    const noClarify = await runConversationCase(REVENUE, tenant.analyst);
    expect(noClarify).toMatchObject({ validated: true, mode: 'reuse_result', status: 'valid' });
    expect(passed(noClarify, REVENUE)).toBe(false);
  });

  it('模型服务没配置：记 failed 不抛错，五项里 validated 为假、mode 与 status 记 null、retried 记 false', async () => {
    // 评测租户没配租户级模型服务，平台默认三项清空（空串按没配置）
    vi.stubEnv('LLM_BASE_URL', '');
    vi.stubEnv('LLM_MODEL', '');
    vi.stubEnv('LLM_API_KEY', '');
    const r = await runConversationCase(GMV, tenant.analyst);
    expect(r).toMatchObject({ id: 'gmv-alias', validated: false, mode: null, status: null, toolsUsed: [], retried: false });
    expect(r.failed).toContain('未配置模型服务');
    expect(passed(r, GMV)).toBe(false);
  });

  it('按本轮 status 判定（#1451）：期望追问时轮内判出的追问记过（mode 是复用也算）；期望复用时 status 是 needs_clarification 就不过', async () => {
    platformDefault();
    // 「营收」命中 revenue_30d、revenue_paid_30d、gross_revenue_30d 三个指标（item_revenue_30d 依赖 order_item 没灌进评测租户）判成歧义：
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
    const run = { id: 'x', validated: true, mode: 'reuse_result' as const, status: 'unsupported' as const, retried: false, toolsUsed: [] };
    expect(passed(run, GMV)).toBe(true);
    expect(passed({ ...run, status: null }, GMV)).toBe(false);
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
