// test/eval-requirements-metrics.test.ts —— pnpm eval:requirements 的检索与追问指标（#318，ADR-0041 / ADR-0047）：
// groupByType 按失败类型 a–d 与合计算组内平均 Recall@20（没有候选的不计）、追问正确率与应追问召回；
// 计划模式的期望（#423，ADR-0050 的 plan-modes.ts）覆盖全部条目且与标注规则一致；目录里已有同口径发布定义的标 reuse_result，
// 标 draft_definition 的期望与固定目录里任何发布定义口径都不同（#1324，有断言防再标错）；
// 对真实黄金集跑 retrievalRows，合计与 test/retrieval-golden.test.ts 的汇总一致。
// 带手工构造的向量时向量一路参与融合（#416，ADR-0047 / 0049）：确定性测试不调真实 embedding，「有收益」只用手工向量证明机制。
// 期望只在一处定义（#1472）：验收计划 AI-PL1–7、AI-A2 行尾的 case 标记与对话题逐项比对，SIMILAR_GROUPS 锁住同类需求期望一致。不连库、不走模型（只读仓库内的文档）
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { PlanMode } from '../app/.server/catalog/plan';
import { CONVERSATION_CASES } from '../scripts/eval-requirements/conversation-cases';
import { CATALOG_INPUT, GOLDEN_ALL } from '../scripts/eval-requirements/golden';
import { PLAN_MODE_BY_ID, SIMILAR_GROUPS, expectedMode } from '../scripts/eval-requirements/plan-modes';
import { EXTRA_DEFINITIONS } from '../scripts/eval-requirements/retrieval-catalog';
import { groupByMode, groupByType, retrievalRows, VIEWS, type RetrievalRow, type RetrievalVectors } from '../scripts/eval-requirements/retrieval';

const root = join(import.meta.dirname, '..');

const row = (id: string, type: RetrievalRow['type'], recall: number | null, asked: boolean, shouldAsk: boolean, mode: PlanMode | null = null, expected: PlanMode = 'draft_query', planned = mode !== null,
  firstPass = false, passed = false, correct = false): RetrievalRow =>
  ({ id, type, holdout: false, recall, top1: null, asked, shouldAsk, planned, mode, expectedMode: expected, firstPass, passed, correct });

/** 去掉 description 再比口径：说明不影响口径，expected 已是解析后的对象，目录定义这边同样 parse 后去掉 */
const stripDescription = (spec: object): Record<string, unknown> => {
  const copy = { ...spec } as Record<string, unknown>;
  delete copy.description;
  return copy;
};

describe('eval:requirements 的检索与追问指标', () => {
  it('分组：Recall@20 组内平均且没有候选的不计，追问正确率按条数，应追问召回只看应追问的条目，合计覆盖全部', () => {
    const g = groupByType([
      row('a1', 'a', 1, false, false),
      row('a2', 'a', 0.5, false, true),
      row('a3', 'a', null, true, true),
      row('b1', 'b', 0, true, false),
    ]);
    expect(g.a).toEqual({ cases: 3, recall: 0.75, clarifyAccuracy: 2 / 3, clarifyRecall: 0.5, modeAccuracy: null, firstPassRate: null, fixedPassRate: null });
    // 组里没有应追问的条目：应追问召回为 null
    expect(g.b).toEqual({ cases: 1, recall: 0, clarifyAccuracy: 0, clarifyRecall: null, modeAccuracy: null, firstPassRate: null, fixedPassRate: null });
    // 空组：没有可算的召回
    expect(g.c).toEqual({ cases: 0, recall: null, clarifyAccuracy: 1, clarifyRecall: null, modeAccuracy: null, firstPassRate: null, fixedPassRate: null });
    expect(g.合计).toEqual({ cases: 4, recall: 0.5, clarifyAccuracy: 0.5, clarifyRecall: 0.5, modeAccuracy: null, firstPassRate: null, fixedPassRate: null });
  });

  it('计划模式正确率：按 correct 记对的条数 / 跑过模型的条数（#1464 起期望 clarify 的判出追问就算对，mode 不一致也可对），跑了但失败（mode 为 null）算错，没跑的不计入，一条都没跑为 null', () => {
    const g = groupByType([
      row('p1', 'a', null, false, false, 'clarify', 'clarify', true, false, false, true), // 一致且记对
      row('p2', 'a', null, false, false, 'reuse_result', 'clarify', true, false, false, false), // 期望追问没判出，记错
      row('p3', 'a', null, false, false), // 没跑模型：不计入
      row('p4', 'a', null, false, false, null, 'clarify', true), // 跑了但失败：算错、进分母
      row('b1', 'b', 0, false, false, 'draft_definition', 'draft_definition', true, false, false, true), // 一致
      row('b2', 'b', 0, false, false, 'reuse_result', 'clarify', true, false, false, true), // 期望追问、判出追问：mode 不一致仍记对（#1464，与对话评测同一判法）
      row('c1', 'c', null, false, false, null, 'draft_query', true), // 组里只有失败行
    ]);
    expect(g.a.modeAccuracy).toBe(1 / 3);
    expect(g.b.modeAccuracy).toBe(1);
    // 只有失败行：0 而不是 null（不显示成「未运行」）
    expect(g.c.modeAccuracy).toBe(0);
    expect(g.d.modeAccuracy).toBeNull();
    expect(g.合计.modeAccuracy).toBe(3 / 6);
  });

  it('按期望模式分组（#1227）：每种模式一组，模式正确率按该组跑过模型的条数算（#1464 起按 correct），没跑的组为 null，空组 cases 为 0', () => {
    const g = groupByMode([
      row('d1', 'a', null, false, false, 'draft_definition', 'draft_definition', true, false, false, true), // 一致
      row('d2', 'b', null, false, false, 'draft_query', 'draft_definition', true, false, false, false), // 不一致
      row('cl1', 'b', null, false, false, 'reuse_result', 'clarify', true, false, false, true), // 期望追问、判出追问：mode 不一致仍记对（#1464）
      row('q1', 'a', null, false, false, null, 'draft_query'), // 没跑模型
    ]);
    expect(Object.keys(g).sort()).toEqual(['clarify', 'draft_definition', 'draft_query', 'reuse_result', 'unsupported']);
    expect(g.draft_definition.cases).toBe(2);
    expect(g.draft_definition.modeAccuracy).toBe(0.5);
    expect(g.clarify.modeAccuracy).toBe(1);
    expect(g.draft_query.cases).toBe(1);
    expect(g.draft_query.modeAccuracy).toBeNull();
    expect(g.reuse_result).toMatchObject({ cases: 0, modeAccuracy: null, firstPassRate: null, fixedPassRate: null });
  });

  it('首次合格率 / 修正后合格率：合格条数 / 跑过模型的条数（分母同模式正确率），没跑的不计入，一条都没跑为 null', () => {
    const g = groupByType([
      row('p1', 'a', null, false, false, 'clarify', 'clarify', true, true, true), // 首次合格
      row('p2', 'a', null, false, false, 'clarify', 'clarify', true, false, true), // 修正后合格
      row('p3', 'a', null, false, false, null, 'clarify', true), // 跑了但一直不合格
      row('p4', 'a', null, false, false, 'clarify', 'clarify', false, true, true), // 没跑模型（标记了合格也不计）
      row('b1', 'b', 0, false, false, null, 'draft_definition', true), // 组里只有不合格行
    ]);
    expect(g.a.firstPassRate).toBe(1 / 3);
    expect(g.a.fixedPassRate).toBe(2 / 3);
    expect(g.b.firstPassRate).toBe(0);
    expect(g.b.fixedPassRate).toBe(0);
    expect(g.c.firstPassRate).toBeNull();
    expect(g.c.fixedPassRate).toBeNull();
    expect(g.合计.firstPassRate).toBe(1 / 4);
    expect(g.合计.fixedPassRate).toBe(2 / 4);
  });

  it('真实黄金集：合计 Recall@20 与 retrieval-golden 的汇总一致，应追问 10 条（期望 unsupported 的不算，#1210；revenue-yoy 期望 clarify 算在内，#1477）、判出 8 条都是该问的（dormant-alias 不是检索歧义，consumption-amount 是 KNOWN_GAPS），验收集 8 条', () => {
    const rows = retrievalRows(GOLDEN_ALL);
    const total = groupByType(rows).合计;
    expect(total.cases).toBe(42);
    expect(total.recall).toBeGreaterThanOrEqual(0.96);
    expect(total.recall!.toFixed(4)).toBe('0.9634');
    expect(rows.filter(r => r.shouldAsk)).toHaveLength(10);
    // 期望模式为 unsupported 的条目（其余 d 类 + viewer-amount-lineage）不算应追问；revenue-yoy 虽是 d 类但期望 clarify（#1477），
    // 是 d 组唯一的应追问条目，判出了歧义所以 d 组的应追问召回是 1
    expect(rows.filter(r => r.shouldAsk && r.expectedMode === 'unsupported')).toEqual([]);
    expect(rows.filter(r => r.shouldAsk).map(r => r.id)).toContain('revenue-yoy');
    expect(groupByType(rows).d.clarifyRecall).toBe(1);
    expect(rows.filter(r => r.asked)).toHaveLength(8);
    expect(total.clarifyRecall).toBe(8 / 10);
    expect(total.clarifyAccuracy).toBe(40 / 42);
    expect(rows.filter(r => r.asked !== r.shouldAsk).map(r => r.id).sort()).toEqual(['consumption-amount', 'dormant-alias']);
    // 没跑模型：每条的 planned 为 false、mode 为 null，正确率不可算
    expect(rows.every(r => !r.planned && r.mode === null && !r.firstPass && !r.passed && !r.correct)).toBe(true);
    expect(rows.every(r => r.expectedMode === PLAN_MODE_BY_ID[r.id])).toBe(true);
    expect(total.modeAccuracy).toBeNull();
    expect(total.firstPassRate).toBeNull();
    expect(total.fixedPassRate).toBeNull();
    expect(rows.filter(r => r.holdout)).toHaveLength(8);
  });

  it('带手工构造的向量：KNOWN_GAPS 里 churn-forecast 的候选进前 20、合计 Recall@20 比不带时高；不带向量仍为 0.9634', () => {
    // 期望条目 metric:days_since_last_order 的所有视图行向量 [1, 0]、其余行 [0, 1]（正交、相似度 0），
    // 查询向量只给 churn-forecast 一条 [1, 0]：只有它的检索走向量一路，其余条目与不带向量时完全相同
    const rows = new Map<string, number[]>();
    for (const v of [VIEWS.full, VIEWS.restricted]) {
      for (const r of v.rows) {
        if (!r.entryId.startsWith('capability:')) rows.set(r.textHash, r.entryId === 'metric:days_since_last_order' ? [1, 0] : [0, 1]);
      }
    }
    const vectors: RetrievalVectors = { rows, queries: new Map([['churn-forecast', [1, 0]]]) };
    const plain = retrievalRows(GOLDEN_ALL);
    const withVector = retrievalRows(GOLDEN_ALL, vectors);
    expect(groupByType(plain).合计.recall!.toFixed(4)).toBe('0.9634');
    expect(withVector.find(r => r.id === 'churn-forecast')!.recall!).toBe(1);
    expect(plain.find(r => r.id === 'churn-forecast')!.recall!).toBe(0);
    expect(groupByType(withVector).合计.recall!).toBeGreaterThan(0.9634);
  });

  it('计划模式期望：PLAN_MODE_BY_ID 覆盖全部条目且没有多余 id，d 类除 revenue-yoy（#1477 改标 clarify）外是 unsupported、其余标注追问的是 clarify、有期望定义的是 draft_definition 或 reuse_result、带维度、每组一行的是 draft_query（#1469）、查看者问血缘的 unsupported，五种模式至少出现四种', () => {
    expect(new Set(Object.keys(PLAN_MODE_BY_ID))).toEqual(new Set(GOLDEN_ALL.map(g => g.id)));
    for (const g of GOLDEN_ALL) {
      expect(expectedMode(g), g.id).toBe(PLAN_MODE_BY_ID[g.id]);
      if (g.failure_type === 'd' && g.id !== 'revenue-yoy') expect(PLAN_MODE_BY_ID[g.id], g.id).toBe('unsupported');
      else if (g.clarify !== null) expect(PLAN_MODE_BY_ID[g.id], g.id).toBe('clarify');
      // 期望定义带 dimensions：结果每组一行（如各城市总营收），只能走工作台 SQL（#1469，ADR-0050 平台能力检查）
      else if (g.expected && 'dimensions' in g.expected && g.expected.dimensions?.length) expect(PLAN_MODE_BY_ID[g.id], g.id).toBe('draft_query');
      else if (g.kind) expect(['draft_definition', 'reuse_result'], g.id).toContain(PLAN_MODE_BY_ID[g.id]);
    }
    // reuse_result 不只是手工标的（GMV → gross_revenue_30d、按支付时间的营收 → revenue_paid_30d）：#1324 起有期望定义、
    // 与目录里发布定义同口径的也标 reuse_result（见下一条 it 的断言），查看者问血缘的是 unsupported（问的是血缘，写 SQL 回答不了；
    // 查看者目录不带血缘、没有源表，权限做不到，同 viewer-source-tables），其余逐条标的都是 draft_query
    expect(PLAN_MODE_BY_ID['gmv-alias']).toBe('reuse_result');
    expect(PLAN_MODE_BY_ID['viewer-paid-revenue']).toBe('reuse_result');
    expect(PLAN_MODE_BY_ID['viewer-amount-lineage']).toBe('unsupported');
    expect(new Set(Object.values(PLAN_MODE_BY_ID)).size).toBeGreaterThanOrEqual(4);
  });

  it('验收计划的期望模式与对话题一致（#1472）：AI-PL1–7、AI-A2 八行行尾都带 case 标记，标记里的 id / mode / status 与 conversation-cases.ts 对应题逐项相等，行内写明该模式，八行两两不重复且正好覆盖新增 8 道题', () => {
    const lines = readFileSync(join(root, 'docs/test-plans/acceptance-plan.md'), 'utf8')
      .split('\n').filter(l => /^\| AI-(PL[1-7]|A2) \|/.test(l));
    expect(lines).toHaveLength(8);
    const seen = new Set<string>();
    for (const line of lines) {
      // 只认行尾标记与整行文字，不按 | 切列：单元格里的代码片段可能带 |
      const marker = line.match(/<!-- case:(\S+) mode:(\S+) status:(\S+) -->/);
      expect(marker, `${line.slice(0, 24)}… 行尾缺 <!-- case:… mode:… status:… --> 标记`).not.toBeNull();
      const [, id, mode, status] = marker!;
      const c = CONVERSATION_CASES.find(x => x.id === id);
      expect(c, `${id} 不在 conversation-cases.ts 里`).toBeDefined();
      expect(c!.mode, id).toBe(mode);
      expect(c!.status, id).toBe(status);
      expect(line, `${id} 的行内没有写明 \`${mode}\``).toContain(`\`${mode}\``);
      expect(seen, `${id} 在验收计划里标了不止一行`).not.toContain(id);
      seen.add(id);
    }
    // 新题排在 conversation-cases.ts 的前面（表 1）
    expect(seen).toEqual(new Set(CONVERSATION_CASES.slice(0, 8).map(c => c.id)));
  });

  it('同类需求的期望模式一致（#1472）：SIMILAR_GROUPS 每组的 id 都取得到期望模式（对话题优先于黄金集标注），组内模式不全相同时必须写 reason 说明差异，至少覆盖按城市汇总、目录复用、「营收」追问三组', () => {
    // 对话题与黄金集条目可能共用一个 id 段：先在对话题里找，找不到再查 PLAN_MODE_BY_ID
    const modeOf = (id: string): PlanMode | undefined => CONVERSATION_CASES.find(c => c.id === id)?.mode ?? PLAN_MODE_BY_ID[id];
    const grouped = SIMILAR_GROUPS.flatMap(g => g.ids);
    expect(grouped, '组里不能有重复的 id').toEqual([...new Set(grouped)]);
    for (const id of ['pl3-by-city', 'pl1-reuse', 'revenue-yoy']) expect(grouped, `${id} 所在的组不能少`).toContain(id);
    for (const g of SIMILAR_GROUPS) {
      const modes = g.ids.map(id => {
        const mode = modeOf(id);
        expect(mode, `${g.label} 的 ${id} 在对话题与 PLAN_MODE_BY_ID 里都找不到期望模式`).toBeDefined();
        return mode!;
      });
      if (new Set(modes).size > 1) expect(g.reason, `${g.label} 组内期望模式不一致，要写 reason 说明差异在哪`).toBeTruthy();
    }
  });

  it('计划模式期望的口径核对（#1324）：标 draft_definition 且有期望定义的条目，期望与固定目录里任何发布指标 / 标签的口径都不同（去掉 description 后不深相等）；改标 reuse_result 的 6 条各自能在目录里找到深相等的定义（对照，证明比较真能抓到标错）', () => {
    // 目录定义 = CATALOG_INPUT.definitions（golden 的 PUBLISHED_METRICS）+ EXTRA_DEFINITIONS，与 RETRIEVAL_CATALOG 的拼法一致（retrieval-catalog.ts）
    const catalogDefs = [...CATALOG_INPUT.definitions!.map(d => d.yaml), ...Object.values(EXTRA_DEFINITIONS).map(d => d.yaml)]
      .map(yaml => stripDescription(parse(yaml) as Record<string, unknown>));
    for (const g of GOLDEN_ALL) {
      if (PLAN_MODE_BY_ID[g.id] !== 'draft_definition' || !g.expected) continue;
      const spec = stripDescription(g.expected);
      for (const def of catalogDefs) expect(spec, `${g.id} 的期望与目录里某个发布定义同口径`).not.toEqual(def);
    }
    // 正向对照：#1324 从 draft_definition 改标的 6 条（第 7 条 item-revenue-30d 目录里的 item_revenue_30d 不带订单状态过滤、口径不同，保留 draft_definition）
    for (const id of ['aov-per-order', 'days-since-last-order', 'login-count-30d', 'paid-order-count-365d', 'revenue-by-paid-time', 'revenue-with-refund']) {
      const g = GOLDEN_ALL.find(x => x.id === id)!;
      expect(catalogDefs, id).toContainEqual(stripDescription(g.expected!));
    }
  });
});
