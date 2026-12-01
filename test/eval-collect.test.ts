// test/eval-collect.test.ts —— 从测试租户对话采评测候选题的纯函数（#1505，#1458 拆分 1）：
// detectSignals 按三类信号（多余追问 / 没出计划卡 / 假设被纠正）抽题，解读轮与知识问答轮不误报；
// dedupe 按遮罩后的原话去重保留最近一次，markExisting 标出与现有对话评测题重复的，maskPii 遮邮箱与手机号；
// collectCandidates 只对白名单租户调 load。只 import collect.ts（纯函数，不连库、不碰文件系统），
// 不放进 eval-requirements-conversation.test.ts：那个文件顶层 beforeAll 要建评测租户，纯函数用例不想白等
import { describe, expect, it } from 'vitest';
import type { AnalysisPlan } from '../app/.server/catalog/plan';
import type { StoredMessage } from '../app/.server/assistant/conversations';
import { ALLOWED_TENANT_SLUGS, collectCandidates, dedupe, detectSignals, markExisting, maskPii } from '../scripts/eval-requirements/collect';

/** 手写一份计划：mode 之外的都给最小合法值，测试里再按需覆盖 */
const plan = (overrides: Partial<AnalysisPlan> = {}): AnalysisPlan => ({
  schemaVersion: 1,
  mode: 'reuse_result',
  selected: [{ id: 'metric:revenue_365d', version: 1, semanticHash: 'h' }],
  request: { dimensions: [] },
  steps: [{ id: 's1', action: 'fetch', inputs: [] }],
  assumptions: [],
  questions: [],
  ...overrides,
});

/** 一轮问答：user（原话，chosen 可选）加 assistant（工具与计划） */
const turn = (user: Partial<StoredMessage> & { content: string }, assistant: Partial<StoredMessage> & { content: string }): StoredMessage[] => [
  { role: 'user', ...user },
  { role: 'assistant', toolsUsed: [], ...assistant },
];

describe('detectSignals（#1505 验收标准 2：三类信号）', () => {
  it('①多余追问：本轮计划要追问、下一轮成员回默认口径或点选候选，原话取本轮的问题', () => {
    const messages = [
      ...turn({ content: '近一年营收最高的人' }, { content: '要澄清', plan: plan({ mode: 'clarify' }) }),
      ...turn({ content: '按默认来' }, { content: '好的', plan: plan() }),
    ];
    const cands = detectSignals(messages);
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ signal: 'over_clarify', turn: 0, question: '近一年营收最高的人' });
    expect(cands[0]!.plan).toMatchObject({ mode: 'clarify', status: 'needs_clarification' });
    // 下一轮点选候选（chosen）同样算回了默认口径
    const chosen = detectSignals([
      ...turn({ content: '营收' }, { content: '追问', plan: plan({ questions: ['哪个营收？'] }) }),
      ...turn({ content: '选这个', chosen: { term: '营收', entryId: 'metric:revenue_365d' } }, { content: '好的', plan: plan() }),
    ]);
    expect(chosen).toHaveLength(1);
    expect(chosen[0]).toMatchObject({ signal: 'over_clarify', turn: 0 });
  });

  it('①反例：计划要追问但下一轮原话不是回默认口径、也没有下一轮时，不收', () => {
    const clarified = [
      ...turn({ content: '近一年营收最高的人' }, { content: '追问', plan: plan({ mode: 'clarify' }) }),
      ...turn({ content: '就是扣除退款的那种营收' }, { content: '好的', plan: plan() }),
    ];
    expect(detectSignals(clarified)).toEqual([]);
    // 没有下一轮：对话停在追问上，不知道成员会不会照默认走
    expect(detectSignals(turn({ content: '近一年营收' }, { content: '追问', plan: plan({ mode: 'clarify' }) }))).toEqual([]);
  });

  it('②没出计划卡：用了 validate_plan / catalog_overview 却没出计划、也没走起草类工具', () => {
    const cands = detectSignals(turn({ content: '各渠道的实收合计' }, { content: '直接给了答案', toolsUsed: ['catalog_search', 'validate_plan'] }));
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ signal: 'no_plan', turn: 0, question: '各渠道的实收合计' });
    expect(cands[0]!.plan).toBeNull();
    // 只看目录（catalog_overview）没出计划同样收
    expect(detectSignals(turn({ content: '有哪些指标' }, { content: '目录如下', toolsUsed: ['catalog_overview'] })))
      .toMatchObject([{ signal: 'no_plan', turn: 0 }]);
  });

  it('②反例：只走 catalog_search 的知识问答、走了起草类工具、出了计划的轮次都不算', () => {
    // 知识问答只搜目录（存下来的数据里没有 searched，只看工具名会把知识问答误报成没出计划卡）
    expect(detectSignals(turn({ content: 'revenue_365d 是什么口径' }, { content: '口径说明', toolsUsed: ['catalog_search'] }))).toEqual([]);
    // 走了起草类工具的轮次本来就不以出计划卡为目的
    expect(detectSignals(turn({ content: '帮我存个定义' }, { content: '已存', toolsUsed: ['validate_plan', 'save_definition_draft'] }))).toEqual([]);
    // 出了计划的轮次不算
    expect(detectSignals(turn({ content: '近一年营收' }, { content: '给卡', toolsUsed: ['catalog_search', 'validate_plan'], plan: plan() }))).toEqual([]);
  });

  it('③假设被纠正：计划带未确认假设、下一轮成员不是纯肯定答复', () => {
    const cands = detectSignals([
      ...turn({ content: '每个消费者的消费金额' }, {
        content: '给了卡',
        plan: plan({ mode: 'draft_definition', assumptions: [{ text: '渠道按天猫', confirmed: false }] }),
      }),
      ...turn({ content: '不对，渠道要按京东' }, { content: '好的', plan: plan() }),
    ]);
    expect(cands).toHaveLength(1);
    expect(cands[0]).toMatchObject({ signal: 'assumption_corrected', turn: 0, question: '每个消费者的消费金额' });
    expect(cands[0]!.plan!.assumptions).toEqual([{ text: '渠道按天猫', confirmed: false }]);
  });

  it('③反例：假设已确认、下一轮是纯肯定答复（「好的」「ok」）或点选候选时不收', () => {
    const confirmed = [
      ...turn({ content: '消费金额' }, { content: '给卡', plan: plan({ assumptions: [{ text: '按含税', confirmed: true }] }) }),
      ...turn({ content: '换个问法' }, { content: '好的', plan: plan() }),
    ];
    expect(detectSignals(confirmed)).toEqual([]);
    const okay = [
      ...turn({ content: '消费金额' }, { content: '给卡', plan: plan({ assumptions: [{ text: '按含税', confirmed: false }] }) }),
      ...turn({ content: '好的' }, { content: '继续', plan: plan() }),
    ];
    expect(detectSignals(okay)).toEqual([]);
    const okEn = [
      ...turn({ content: '消费金额' }, { content: '给卡', plan: plan({ assumptions: [{ text: '按含税', confirmed: false }] }) }),
      ...turn({ content: 'ok' }, { content: '继续', plan: plan() }),
    ];
    expect(detectSignals(okEn)).toEqual([]);
    const chosen = [
      ...turn({ content: '消费金额' }, { content: '给卡', plan: plan({ assumptions: [{ text: '按含税', confirmed: false }] }) }),
      ...turn({ content: '选这个', chosen: { term: '消费金额', entryId: 'metric:gmv_365d' } }, { content: '继续', plan: plan() }),
    ];
    expect(detectSignals(chosen)).toEqual([]);
  });

  it('一轮命中多类时各出一条；轮次编号从 0 开始按 user/assistant 成对递增', () => {
    const cands = detectSignals([
      // 第 0 轮：计划带追问问题（①命中，下一轮照默认口径走），假设也未被确认（③命中，下一轮不是纯肯定答复）
      ...turn({ content: '各渠道的消费金额' }, {
        content: '追问',
        plan: plan({ mode: 'clarify', assumptions: [{ text: '渠道按天猫', confirmed: false }] }),
      }),
      ...turn({ content: '按默认' }, { content: '继续', plan: plan({ assumptions: [{ text: '按默认口径', confirmed: false }] }) }),
      ...turn({ content: '不对，要扣除退款' }, { content: '好的' }),
      // 第 3 轮：用了 catalog_overview 却没出计划卡（②命中）
      ...turn({ content: '顺便列一下有哪些指标' }, { content: '直接答了', toolsUsed: ['catalog_overview'] }),
    ]);
    expect(cands.map(c => `${c.turn}:${c.signal}`).sort())
      .toEqual(['0:assumption_corrected', '0:over_clarify', '1:assumption_corrected', '3:no_plan']);
  });

  it('解读轮整轮跳过：user 带 query、或 assistant 标 source: interpretation，SQL 原话不输出', () => {
    const withQuery = [
      ...turn({ content: 'SELECT 1', query: { sql: 'SELECT 1', rows: 1, columns: ['a'] } }, { content: '解读', toolsUsed: ['validate_plan'] }),
      ...turn({ content: '按默认' }, { content: '继续', plan: plan() }),
    ];
    expect(detectSignals(withQuery)).toEqual([]);
    const interpretation = [
      ...turn({ content: '帮我解读' }, { content: '解读文字', source: 'interpretation', toolsUsed: ['catalog_overview'] }),
      ...turn({ content: '按默认' }, { content: '继续', plan: plan() }),
    ];
    expect(detectSignals(interpretation)).toEqual([]);
  });

  it('输出的计划结构只含允许的字段：不带 rationale / reason / request / steps 与 excluded[].reason，status 是近似值', () => {
    // ③触发（真实数据里 unsupported 的计划很少再带假设，这里只为测投影与 status 的近似）
    const cands = detectSignals([
      ...turn({ content: '近一年不含税营收' }, {
        content: '做不到',
        plan: plan({
          mode: 'unsupported', reason: '表达不了', rationale: '为何选',
          excluded: [{ id: 'metric:gmv_365d', reason: '口径不同' }],
          assumptions: [{ text: '按含税', confirmed: false }],
        }),
      }),
      ...turn({ content: '不对，要不含税的' }, { content: '好的', plan: plan() }),
    ]);
    expect(cands).toHaveLength(1);
    expect(cands[0]!.plan).toEqual({
      mode: 'unsupported', status: 'unsupported',
      selected: ['metric:revenue_365d'], excluded: ['metric:gmv_365d'],
      questions: [], assumptions: [{ text: '按含税', confirmed: false }],
    });
    // 没追问迹象的计划 status 写 null（存下来的计划不带真实 status，以人工标注为准）
    const plain = detectSignals([
      ...turn({ content: '消费金额' }, { content: '给卡', plan: plan({ assumptions: [{ text: 'x', confirmed: false }] }) }),
      ...turn({ content: '不对' }, { content: '好的', plan: plan() }),
    ])[0]!.plan!;
    expect(plain).toEqual({
      mode: 'reuse_result', status: null,
      selected: ['metric:revenue_365d'], excluded: [], questions: [], assumptions: [{ text: 'x', confirmed: false }],
    });
  });
});

describe('maskPii（#1505 验收标准 2：隐私）', () => {
  it('邮箱、带国家码与不带国家码的大陆手机号都遮掉', () => {
    expect(maskPii('发到 a@example.com 看看')).toBe('发到 [邮箱] 看看');
    expect(maskPii('联系 13812345678 或 +8613812345678')).toBe('联系 [手机号] 或 [手机号]');
    // 带空格的 +86 前缀、边界外多一位的号码不动
    expect(maskPii('+86 13812345678')).toBe('[手机号]');
    expect(maskPii('213812345678 不是手机号')).toBe('213812345678 不是手机号');
    expect(maskPii('没有敏感信息')).toBe('没有敏感信息');
  });
});

describe('dedupe 与 markExisting（#1505 验收标准 2）', () => {
  const cand = (question: string, updatedAt: Date, turn = 0, signal: 'over_clarify' | 'no_plan' | 'assumption_corrected' = 'over_clarify') => ({
    signal, tenant: 'fmcglab', conversationId: 'c1', turn, question, plan: null,
    updatedAt,
  });

  it('按遮罩后的原话（trim、空白折叠）去重，保留 updatedAt 最新的一条，输出不带 updatedAt', () => {
    const out = dedupe([
      cand('各渠道 消费金额', new Date('2026-11-01'), 0),
      cand(' 各渠道  消费金额 ', new Date('2026-11-03'), 2),
      cand('另一道题', new Date('2026-11-02'), 5),
    ]);
    expect(out).toHaveLength(2);
    // 同一道题保留 updatedAt 最新（turn 2）的那条，较早的 turn 0 被去掉；原话保留原文（不折叠空白）
    const kept = out.find(c => c.question.trim().startsWith('各渠道'))!;
    expect(kept).toMatchObject({ turn: 2 });
    expect(kept.question).toBe(' 各渠道  消费金额 ');
    expect(out.every(c => !('updatedAt' in c))).toBe(true);
  });

  it('原话与现有对话评测题的 question 规范化后相等时标 duplicateOf，不同的原话不标', () => {
    const existing = markExisting([
      { ...cand('会员近一年扣除退款的消费金额在哪里看？', new Date()), signal: 'no_plan' },
      { ...cand('另一道新题', new Date()), signal: 'no_plan' },
    ]);
    expect(existing.find(c => c.duplicateOf)).toMatchObject({ duplicateOf: 'pl1-reuse' });
    expect(existing.find(c => c.question === '另一道新题')!.duplicateOf).toBeUndefined();
  });
});

describe('collectCandidates（#1505 验收标准 1：只读白名单租户）', () => {
  it('只对白名单租户调 load，返回 null 的（租户不在当前库）照常跑完', async () => {
    const seen: string[] = [];
    const out = await collectCandidates({
      load: async slug => {
        seen.push(slug);
        if (slug === 'eval-requirements') return null;
        if (slug === 'fmcglab') return [{
          conversationId: 'c1', updatedAt: new Date('2026-11-01'),
          messages: turn({ content: '各渠道的实收合计' }, { content: '直接答', toolsUsed: ['validate_plan'] }),
        }];
        return [];
      },
    });
    expect(seen).toEqual([...ALLOWED_TENANT_SLUGS]);
    expect(seen).not.toContain('acme');
    expect(out).toMatchObject([{ signal: 'no_plan', tenant: 'fmcglab', conversationId: 'c1', turn: 0 }]);
  });
});
