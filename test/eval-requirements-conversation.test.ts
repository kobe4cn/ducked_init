// test/eval-requirements-conversation.test.ts —— 按整条对话评测的骨架（#1439，决议 #1429）：评测租户（setupEvalTenant）建租户、
// 灌黄金目录并排空投影刷新之后，用真实的 assistantTurn 连测试库对两道题各跑一轮，模型桩成先 catalog_search 再 validate_plan
// （llm-fixtures 的 fakeLlm / toolCalls，不连真实模型服务）：单题判定（validated / mode / status / toolsUsed 四项与
// passed 的三条同时满足）与按题的次数汇总（countPassed）都对；模型服务没配置时记 failed 不抛错。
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

/** 两道题（conversation-cases.ts）：GMV 期望 reuse_result / valid，「营收」期望 clarify / needs_clarification */
const GMV = CONVERSATION_CASES[0]!;
const REVENUE = CONVERSATION_CASES[1]!;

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

/** 模型桩：第一轮 catalog_search（把条目带进本轮候选集合），第二轮按给定的计划调 validate_plan，第三轮给文字答复 */
const stubSearchThenPlan = (plan: unknown) =>
  fakeLlm(setLlmFetch, n => {
    if (n === 1) return toolCalls({ name: 'catalog_search', args: { query: '口径' } });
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
  it('模型先检索再校验计划：GMV 选 gross_revenue_30d 记过；「营收」先追问记过；toolsUsed 四项都对', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    stubSearchThenPlan(reusePlan(gmvEntry));
    const good = await runConversationCase(GMV, tenant.analyst);
    expect(good).toMatchObject({ id: 'gmv-alias', validated: true, mode: 'reuse_result', status: 'valid' });
    expect(good.toolsUsed).toEqual(['catalog_search', 'validate_plan']);
    expect(passed(good, GMV)).toBe(true);

    stubSearchThenPlan(clarifyPlan(['按下单时间还是支付时间算？含不含已退款的订单？']));
    const clarify = await runConversationCase(REVENUE, tenant.analyst);
    expect(clarify).toMatchObject({ id: 'revenue-ambiguous', validated: true, mode: 'clarify', status: 'needs_clarification' });
    expect(passed(clarify, REVENUE)).toBe(true);
  });

  it('判定不过的三种：模式选错、status 是 invalid（语义哈希对不上）、期望 clarify 却直接复用', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    // 模式错：目录里已有口径一致的指标却要起草
    stubSearchThenPlan({ ...reusePlan(gmvEntry), mode: 'draft_definition', steps: [] });
    const wrongMode = await runConversationCase(GMV, tenant.analyst);
    expect(wrongMode).toMatchObject({ validated: true, mode: 'draft_definition', status: 'valid' });
    expect(passed(wrongMode, GMV)).toBe(false);

    // status invalid：selected 的语义哈希与当前目录不一致
    stubSearchThenPlan({ ...reusePlan(gmvEntry), selected: [{ ...reusePlan(gmvEntry).selected[0]!, semanticHash: 'stale' }] });
    const invalid = await runConversationCase(GMV, tenant.analyst);
    expect(invalid).toMatchObject({ validated: true, mode: 'reuse_result', status: 'invalid' });
    expect(passed(invalid, GMV)).toBe(false);

    // 期望 clarify 的题直接复用：mode 与 status 都与期望不符
    stubSearchThenPlan(reusePlan(await metricEntry('metric:revenue_30d')));
    const noClarify = await runConversationCase(REVENUE, tenant.analyst);
    expect(noClarify).toMatchObject({ validated: true, mode: 'reuse_result', status: 'valid' });
    expect(passed(noClarify, REVENUE)).toBe(false);
  });

  it('模型服务没配置：记 failed 不抛错，四项里 validated 为假、mode 与 status 记 null', async () => {
    // 评测租户没配租户级模型服务，平台默认三项清空（空串按没配置）
    vi.stubEnv('LLM_BASE_URL', '');
    vi.stubEnv('LLM_MODEL', '');
    vi.stubEnv('LLM_API_KEY', '');
    const r = await runConversationCase(GMV, tenant.analyst);
    expect(r).toMatchObject({ id: 'gmv-alias', validated: false, mode: null, status: null, toolsUsed: [] });
    expect(r.failed).toContain('未配置模型服务');
    expect(passed(r, GMV)).toBe(false);
  });
});

describe('按整条对话评测的汇总（#1439）', () => {
  it('按题数次数：countPassed 只数三条同时满足的那几次', async () => {
    platformDefault();
    const gmvEntry = await metricEntry('metric:gross_revenue_30d');
    const badPlan = { ...reusePlan(gmvEntry), mode: 'draft_definition' as const };
    const runs = [];
    for (const plan of [reusePlan(gmvEntry), badPlan, reusePlan(gmvEntry)]) {
      stubSearchThenPlan(plan);
      runs.push(await runConversationCase(GMV, tenant.analyst));
    }
    expect(runs).toHaveLength(3);
    expect(countPassed(runs, GMV)).toBe(2);
    expect(countPassed([], GMV)).toBe(0);
  });
});
