// test/eval-answers.test.ts —— 结果评测（#1557）：比对函数 compareResult 是纯函数（容差 0.5%、按维度值对齐、忽略行序与列名），
// 多出来的列与 DECIMAL / BIGINT 字符串都照常比；ANSWER_CASES 正好 8 道、id 不重复、gold 非空；每道题的真值 SQL 对一个小的内存
// DuckDB 夹具能跑通且结果带 dims / measures 列，其中渠道金额、大区金额、月份金额 3 题断言具体数——退款单、测试门店单、范围外月份的单、
// 线上单（store_id 为 null）都被口径排除。工作台入口（#1597）：WORKBENCH_CASE_IDS 的 4 道都在题集里；参数解析 parseArgs
// （scripts/eval-answers/args.ts 纯函数）默认 assistant、--entry=workbench 解析、其他值抛错。知识题（#1598）：KNOWLEDGE_CASES
// 正好 8 道（5 建标签 + 3 追问）、每组至少一个种子条目兜底，judgeKnowledge 判定（建标签要 draft_definition 且每组有交集、
// 追问按该问 / 不该问）、--suite 只认 knowledge 与 concept 且都与 --entry=workbench 互斥（#1683 概念题：只走助手入口）。
// 概念题（#1683）：CONCEPT_CASES 正好 2 道、真值按「大单」定义（已付款、非测试门店、单笔满 300 元、按下单时间归月）算，
// 门槛边界（正好 300 算、299 不算）与测试门店单在夹具上断言具体数；本机有真值库（scripts/fmcg-seed/out/truth.duckdb，
// 不进仓库）时再在真值上跑一遍，没有就跳过。不连 PG、不调模型
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONCEPT_TERMS } from '../app/.server/catalog/missing-concepts';
import { parseArgs } from '../scripts/eval-answers/args';
import { ANSWER_CASES, WORKBENCH_CASE_IDS, type AnswerCase } from '../scripts/eval-answers/cases';
import { CONCEPT_CASES, EVAL_CONCEPTS } from '../scripts/eval-answers/concept-cases';
import { compareResult } from '../scripts/eval-answers/compare';
import { KNOWLEDGE_CASES, type KnowledgeCase } from '../scripts/eval-answers/knowledge-cases';
import { judgeKnowledge } from '../scripts/eval-answers/knowledge-judge';

const caseById = (id: string): AnswerCase => ANSWER_CASES.find(c => c.id === id)!;

// ---------- compareResult：纯函数 ----------
/** 渠道金额的期望（amount 里混一个 DECIMAL 字符串，照常比） */
const CHANNEL_EXPECTED = {
  rows: [
    { channel: 'miniapp', amount: 100 },
    { channel: 'tmall', amount: 200.5 },
    { channel: 'station', amount: '140.50' },
  ],
  dims: [{ col: 'channel', kind: 'text' as const }],
  measures: ['amount'],
};
/** 造实际结果：列名与列序自定，行序打乱时把行数组倒过来 */
const actual = (rows: unknown[][], names = ['渠道', '金额']) => ({ columns: names.map(name => ({ name })), rows });

describe('结果比对 compareResult（#1557 验收标准 2）', () => {
  it('行序打乱、列名不同、多出一列时都判通过', () => {
    const same = actual([['miniapp', 100], ['tmall', 200.5], ['station', '140.50']]);
    expect(compareResult(CHANNEL_EXPECTED, same).ok).toBe(true);
    // 行序打乱
    expect(compareResult(CHANNEL_EXPECTED, actual([['station', '140.50'], ['miniapp', 100], ['tmall', 200.5]])).ok).toBe(true);
    // 列名不同（上面本来就是中文名）再换一组，且多出一列备注
    expect(compareResult(CHANNEL_EXPECTED, actual([['备注', 'station', '140.50'], ['x', 'miniapp', 100], ['y', 'tmall', 200.5]], ['remark', 'ch', 'amt'])).ok).toBe(true);
  });

  it('行数不同判不通过，reason 带两边的行数', () => {
    const v = compareResult(CHANNEL_EXPECTED, actual([['miniapp', 100], ['tmall', 200.5], ['station', 140.5], ['jd', 1]]));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('行数 3≠4');
  });

  it('偏差 0.4% 通过、0.6% 不通过，reason 带偏差百分比', () => {
    const within = CHANNEL_EXPECTED.rows.map((r, i) => [r.channel, i === 0 ? 100.4 : Number(r.amount)]);
    expect(compareResult(CHANNEL_EXPECTED, actual(within)).ok).toBe(true);
    const beyond = CHANNEL_EXPECTED.rows.map((r, i) => [r.channel, i === 0 ? 100.6 : Number(r.amount)]);
    const v = compareResult(CHANNEL_EXPECTED, actual(beyond));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('amount 偏差 0.6%');
  });

  it('维度值对不上（找不到取值多重集相等的那列）判不通过', () => {
    const v = compareResult(CHANNEL_EXPECTED, actual([['miniapp', 100], ['tmall', 200.5], ['jd', 140.5]]));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('找不到与 channel 对得上的列');
  });

  it('两个维度一起对齐：列序换了、行序打乱也判通过，维度对不上不通过', () => {
    const expected = {
      rows: [
        { month: '2026-07', channel: 'station', amount: 25 },
        { month: '2026-09', channel: 'miniapp', amount: 150.5 },
        { month: '2026-09', channel: 'station', amount: 140 },
      ],
      dims: [
        { col: 'month', kind: 'month' as const },
        { col: 'channel', kind: 'text' as const },
      ],
      measures: ['amount'],
    };
    const rows = [['station', 140, '2026-09'], ['miniapp', '150.50', '2026-09'], ['station', 25, '2026-07']];
    expect(compareResult(expected, actual(rows, ['channel', 'amount', 'month'])).ok).toBe(true);
    const wrong = [['station', 140, '2026-08'], ['miniapp', 150.5, '2026-09'], ['station', 25, '2026-07']];
    expect(compareResult(expected, actual(wrong, ['channel', 'amount', 'month'])).ok).toBe(false);
  });

  it('month 维度用 2026-09-01 的 Date 对得上 2026-09', () => {
    const expected = { rows: [{ month: '2026-09', amount: 1 }], dims: [{ col: 'month', kind: 'month' as const }], measures: ['amount'] };
    expect(compareResult(expected, actual([[new Date('2026-09-01T00:00:00Z'), 1]], ['m', 'a'])).ok).toBe(true);
    expect(compareResult(expected, actual([['2026-09-15 10:00:00', 1]], ['m', 'a'])).ok).toBe(true);
  });

  it('期望为 0 时容差是绝对值 1e-9', () => {
    const expected = { rows: [{ channel: 'jd', amount: 0 }], dims: [{ col: 'channel', kind: 'text' as const }], measures: ['amount'] };
    expect(compareResult(expected, actual([['jd', 5e-10]])).ok).toBe(true);
    expect(compareResult(expected, actual([['jd', 1e-8]])).ok).toBe(false);
  });

  it('剩下的列里没有数值列时判不通过，报找不到列', () => {
    const v = compareResult(CHANNEL_EXPECTED, actual([['miniapp', '甲'], ['tmall', '乙'], ['station', '丙']]));
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('找不到与 amount 对得上的列');
  });
});

// ---------- 工作台入口（#1597）：题集与参数解析 ----------
describe('工作台入口（#1597 验收标准 1）', () => {
  it('WORKBENCH_CASE_IDS 正好 4 道、不重复，都在 ANSWER_CASES 里', () => {
    expect(WORKBENCH_CASE_IDS.length).toBe(4);
    expect(new Set(WORKBENCH_CASE_IDS).size).toBe(4);
    for (const id of WORKBENCH_CASE_IDS) expect(ANSWER_CASES.some(c => c.id === id), id).toBe(true);
  });
});

describe('参数解析 parseArgs（#1597 验收标准 1）', () => {
  it('不传参数时入口是 assistant，模型与题集都没指定', () => {
    expect(parseArgs([])).toEqual({ entry: 'assistant', suite: 'answers', models: [], caseIds: [] });
  });

  it('--entry=workbench 解析；--models 与 --cases 按逗号拆开、去空白与空项；不认识的参数忽略', () => {
    expect(parseArgs(['--entry=workbench'])).toEqual({ entry: 'workbench', suite: 'answers', models: [], caseIds: [] });
    expect(parseArgs(['--entry=workbench', '--models=qwen4-max, qwen-plus ,', '--cases=channel-amount-2609,, channel-aov-2609', '--foo=bar']))
      .toEqual({ entry: 'workbench', suite: 'answers', models: ['qwen4-max', 'qwen-plus'], caseIds: ['channel-amount-2609', 'channel-aov-2609'] });
  });

  it('--entry 是其他值时抛错，报错里写明只认哪两个', () => {
    expect(() => parseArgs(['--entry=helper'])).toThrow(/assistant.*workbench/);
  });
});

describe('参数解析 --suite（#1598 验收标准 1、#1683）', () => {
  it('不传 --suite 时是 answers；--suite=knowledge、--suite=concept 都解析', () => {
    expect(parseArgs([]).suite).toBe('answers');
    expect(parseArgs(['--suite=knowledge'])).toEqual({ entry: 'assistant', suite: 'knowledge', models: [], caseIds: [] });
    expect(parseArgs(['--suite=concept'])).toEqual({ entry: 'assistant', suite: 'concept', models: [], caseIds: [] });
  });

  it('--suite 是其他值时抛错，报错里写明只认 knowledge、concept', () => {
    expect(() => parseArgs(['--suite=chat'])).toThrow(/knowledge、concept/);
  });

  it('--suite=knowledge 与 --entry=workbench 同给时抛错，报错写明工作台入口没有计划', () => {
    expect(() => parseArgs(['--suite=knowledge', '--entry=workbench'])).toThrow(/工作台入口没有计划/);
    // 顺序反过来也一样
    expect(() => parseArgs(['--entry=workbench', '--suite=knowledge'])).toThrow(/工作台入口没有计划/);
  });

  it('--suite=concept 与 --entry=workbench 同给时抛错，报错写明概念题只走助手入口', () => {
    expect(() => parseArgs(['--suite=concept', '--entry=workbench'])).toThrow(/概念题只走助手入口/);
    expect(() => parseArgs(['--entry=workbench', '--suite=concept'])).toThrow(/概念题只走助手入口/);
  });
});

// ---------- 知识题（#1598）：题集与判定，纯函数 ----------
/** 条目 id（tag:xxx / metric:xxx）对应的种子定义 YAML 路径；tag:high_spender 这类验收时手动发布的没有种子文件 */
const seedYaml = (id: string): string => {
  const slash = id.indexOf(':');
  return join(import.meta.dirname, '..', 'scripts', 'fmcg-seed', 'definitions', id.slice(0, slash), `${id.slice(slash + 1)}.yaml`);
};

describe('知识题题集 KNOWLEDGE_CASES（#1598 验收标准 1）', () => {
  it('正好 8 道、id 不重复：5 道建标签题、3 道追问题（该问 2 道、不该问 1 道）', () => {
    expect(KNOWLEDGE_CASES.length).toBe(8);
    expect(new Set(KNOWLEDGE_CASES.map(c => c.id)).size).toBe(8);
    const tags = KNOWLEDGE_CASES.filter(c => c.kind === 'tag');
    const asks = KNOWLEDGE_CASES.filter(c => c.kind === 'ask');
    expect(tags.length).toBe(5);
    expect(asks.length).toBe(3);
    expect(asks.filter(c => c.shouldAsk === true).length).toBe(2);
    expect(asks.filter(c => c.shouldAsk === false).length).toBe(1);
    for (const c of KNOWLEDGE_CASES) {
      expect(c.question.trim().length, c.id).toBeGreaterThan(0);
      expect(c.note.trim().length, c.id).toBeGreaterThan(0);
    }
  });

  it('每道建标签题至少 2 组、每组非空（「与」是组间、「或」是组内）', () => {
    for (const c of KNOWLEDGE_CASES.filter(c => c.kind === 'tag')) {
      expect(c.groups!.length, c.id).toBeGreaterThanOrEqual(2);
      for (const g of c.groups!) expect(g.length, `${c.id} 的组 ${g.join('、')}`).toBeGreaterThan(0);
      // 条目 id 形如 tag:xxx / metric:xxx
      for (const g of c.groups!) for (const id of g) expect(id, `${c.id} 的 ${id}`).toMatch(/^(tag|metric):[a-z0-9_]+$/);
    }
  });

  it('每一组里至少有一个条目在种子定义里：重新造数后的租户可能没有验收时手动发布的标签，题目才不至于永远过不了', () => {
    for (const c of KNOWLEDGE_CASES.filter(c => c.kind === 'tag')) {
      for (const g of c.groups!) {
        expect(g.some(id => existsSync(seedYaml(id))), `${c.id} 的组 [${g.join('、')}] 没有种子条目`).toBe(true);
      }
    }
  });
});

describe('知识题判定 judgeKnowledge（#1598 验收标准 2、3）', () => {
  const tag: KnowledgeCase = { id: 'k-x', question: 'q', kind: 'tag', groups: [['tag:a', 'metric:b'], ['tag:c']], note: 'n' };

  it('建标签题：模式是 draft_definition 且每一组都有交集才通过，组内命中任一即可', () => {
    expect(judgeKnowledge(tag, { mode: 'draft_definition', status: 'valid', selected: ['tag:a', 'tag:c'] })).toEqual({ passed: true, reason: null });
    expect(judgeKnowledge(tag, { mode: 'draft_definition', status: 'valid', selected: ['metric:b', 'tag:c'] }).passed).toBe(true);
    // 多选了组外的条目不影响
    expect(judgeKnowledge(tag, { mode: 'draft_definition', status: 'valid', selected: ['tag:a', 'tag:c', 'field:order.channel'] }).passed).toBe(true);
  });

  it('缺哪一组就不通过，reason 列出缺的那组的条目；两组都缺时都列出', () => {
    const v = judgeKnowledge(tag, { mode: 'draft_definition', status: 'valid', selected: ['tag:a'] });
    expect(v.passed).toBe(false);
    expect(v.reason).toContain('tag:c');
    const both = judgeKnowledge(tag, { mode: 'draft_definition', status: 'valid', selected: [] });
    expect(both.passed).toBe(false);
    expect(both.reason).toContain('tag:a');
    expect(both.reason).toContain('tag:c');
  });

  it('模式不是 draft_definition 不通过，reason 写实际模式', () => {
    const v = judgeKnowledge(tag, { mode: 'draft_query', status: 'valid', selected: ['tag:a', 'tag:c'] });
    expect(v.passed).toBe(false);
    expect(v.reason).toContain('draft_query');
  });

  it('追问题：clarify 模式、needs_clarification 状态各算「问了」，该问时问了才通过', () => {
    const ask: KnowledgeCase = { id: 'k-y', question: 'q', kind: 'ask', shouldAsk: true, note: 'n' };
    expect(judgeKnowledge(ask, { mode: 'clarify', status: 'valid', selected: [] }).passed).toBe(true);
    expect(judgeKnowledge(ask, { mode: 'draft_query', status: 'needs_clarification', selected: [] }).passed).toBe(true);
    const v = judgeKnowledge(ask, { mode: 'draft_query', status: 'valid', selected: [] });
    expect(v.passed).toBe(false);
    expect(v.reason).toContain('该问没问');
  });

  it('不该问却问了不通过，该问的字段是 false 时正常回答才通过', () => {
    const noask: KnowledgeCase = { id: 'k-z', question: 'q', kind: 'ask', shouldAsk: false, note: 'n' };
    expect(judgeKnowledge(noask, { mode: 'draft_query', status: 'valid', selected: [] })).toEqual({ passed: true, reason: null });
    const v = judgeKnowledge(noask, { mode: 'clarify', status: 'needs_clarification', selected: [] });
    expect(v.passed).toBe(false);
    expect(v.reason).toContain('不该问却问了');
  });

  it('没有计划（整个为 null 或 mode 为 null）两种题都不通过，reason 是「没有计划」', () => {
    expect(judgeKnowledge(tag, null)).toEqual({ passed: false, reason: '没有计划' });
    expect(judgeKnowledge(tag, { mode: null, status: 'valid', selected: ['tag:a', 'tag:c'] }).passed).toBe(false);
    const ask: KnowledgeCase = { id: 'k-y2', question: 'q', kind: 'ask', shouldAsk: true, note: 'n' };
    expect(judgeKnowledge(ask, null).reason).toBe('没有计划');
  });
});

// ---------- 真值 SQL：内存 DuckDB 夹具 ----------
let con: DuckDBConnection;
beforeAll(async () => {
  con = await (await DuckDBInstance.create(':memory:')).connect();
  await con.run(`ATTACH ':memory:' AS t`);
  await con.run(`CREATE TABLE t.region (region_id VARCHAR, name VARCHAR)`);
  await con.run(`CREATE TABLE t.station (station_id VARCHAR, region_id VARCHAR)`);
  await con.run(`CREATE TABLE t.ord (status VARCHAR, amount DECIMAL(12,2), created_utc TIMESTAMP, channel VARCHAR, store_id VARCHAR, test_store BOOLEAN)`);
  await con.run(`INSERT INTO t.region VALUES ('R1', '华东'), ('R2', '华北')`);
  await con.run(`INSERT INTO t.station VALUES ('ST01', 'R1'), ('ST02', 'R2'), ('ST999', 'R1')`);
  // 覆盖：已付款三态、退款单（jd，排除）、测试门店单（ST999，排除）、范围外月份（3 月与 10 月，排除）、线上单（store_id 为 null）、
  // 大单门槛（#1683）：320 与正好 300 的已付款单算大单、299 的差 1 元不算、测试门店的 500 不算
  await con.run(`INSERT INTO t.ord VALUES
    ('paid', 100.00, TIMESTAMP '2026-09-01 10:00:00', 'miniapp', NULL, false),
    ('completed', 50.50, TIMESTAMP '2026-09-15 08:30:00', 'miniapp', NULL, false),
    ('shipped', 200.00, TIMESTAMP '2026-09-20 23:59:00', 'tmall', NULL, false),
    ('refunded', 999.00, TIMESTAMP '2026-09-05 12:00:00', 'jd', NULL, false),
    ('paid', 80.00, TIMESTAMP '2026-09-10 09:00:00', 'station', 'ST01', false),
    ('completed', 60.00, TIMESTAMP '2026-09-12 11:00:00', 'station', 'ST02', false),
    ('paid', 70.00, TIMESTAMP '2026-09-18 16:00:00', 'station', 'ST999', true),
    ('paid', 30.00, TIMESTAMP '2026-03-31 20:00:00', 'miniapp', NULL, false),
    ('paid', 40.00, TIMESTAMP '2026-10-01 06:00:00', 'miniapp', NULL, false),
    ('shipped', 25.00, TIMESTAMP '2026-07-04 07:00:00', 'station', 'ST01', false),
    ('paid', 15.00, TIMESTAMP '2026-05-06 09:30:00', 'miniapp', NULL, false),
    ('completed', 10.00, TIMESTAMP '2026-08-08 10:00:00', 'station', 'ST02', false),
    ('paid', 20.00, TIMESTAMP '2026-04-10 12:00:00', 'douyin', NULL, false),
    ('paid', 320.00, TIMESTAMP '2026-09-08 12:00:00', 'miniapp', NULL, false),
    ('paid', 300.00, TIMESTAMP '2026-09-11 09:00:00', 'tmall', NULL, false),
    ('paid', 299.00, TIMESTAMP '2026-09-19 12:00:00', 'douyin', NULL, false),
    ('shipped', 500.00, TIMESTAMP '2026-09-22 10:00:00', 'station', 'ST999', true)`);
});
afterAll(() => { con.closeSync(); });

/** 跑一道题的真值 SQL，取回对象行 */
const runTruth = async (c: AnswerCase): Promise<Record<string, unknown>[]> =>
  (await con.runAndReadAll(c.truthSql)).getRowObjectsJson() as Record<string, unknown>[];

describe('真值 SQL 在夹具上能跑通（#1557 验收标准 2）', () => {
  it('ANSWER_CASES 正好 8 道、id 不重复、gold 非空', () => {
    expect(ANSWER_CASES.length).toBe(8);
    expect(new Set(ANSWER_CASES.map(c => c.id)).size).toBe(8);
    for (const c of ANSWER_CASES) {
      expect(c.gold.length, c.id).toBeGreaterThan(0);
      expect(c.gold.every(g => typeof g === 'string' && g.trim()), c.id).toBe(true);
      expect(c.question.trim().length, c.id).toBeGreaterThan(0);
    }
  });

  it('每道题的真值 SQL 都能执行，结果带 dims 与 measures 里的列', async () => {
    for (const c of ANSWER_CASES) {
      const rows = await runTruth(c);
      expect(rows.length, c.id).toBeGreaterThan(0);
      const cols = Object.keys(rows[0]!);
      for (const d of c.dims) expect(cols, `${c.id} 缺维度列 ${d.col}`).toContain(d.col);
      for (const m of c.measures) expect(cols, `${c.id} 缺度量列 ${m}`).toContain(m);
    }
  });

  it('渠道金额：2026-09 已付款按渠道，退款单与测试门店单被排除', async () => {
    const rows = await runTruth(caseById('channel-amount-2609'));
    const by = new Map(rows.map(r => [String(r.channel), Number(r.amount)]));
    expect(rows.length).toBe(4);
    expect(by.get('miniapp')).toBe(470.5); // 100 + 50.50 + 320（#1683 的大单）
    expect(by.get('tmall')).toBe(500); // 200 + 300
    expect(by.get('douyin')).toBe(299);
    expect(by.get('station')).toBe(140); // ST999 的 70 与 500 都不算（测试门店）
    expect(by.has('jd')).toBe(false); // 退款单不算
  });

  it('大区金额：2026-09 奶站订单按大区，线上单不进、测试奶站不进', async () => {
    const rows = await runTruth(caseById('region-amount-2609'));
    const by = new Map(rows.map(r => [String(r.region), Number(r.amount)]));
    expect(rows.length).toBe(2);
    expect(by.get('华东')).toBe(80);
    expect(by.get('华北')).toBe(60);
    expect([...by.values()].some(v => v === 70 || v === 100)).toBe(false);
  });

  it('月份金额：2026-04 到 09 按月，范围外月份被排除', async () => {
    const rows = await runTruth(caseById('month-amount-2604-09'));
    const by = new Map(rows.map(r => [String(r.month), Number(r.amount)]));
    expect(rows.length).toBe(5);
    expect(by.get('2026-04')).toBe(20);
    expect(by.get('2026-05')).toBe(15);
    expect(by.get('2026-07')).toBe(25);
    expect(by.get('2026-08')).toBe(10);
    expect(by.get('2026-09')).toBe(1409.5); // 490.5 + 320 + 300 + 299（#1683 的大单夹具行）
    expect(by.has('2026-03')).toBe(false);
    expect(by.has('2026-10')).toBe(false);
  });
});

// ---------- 概念题（#1683）：题集与真值 SQL ----------
describe('概念题题集 CONCEPT_CASES（#1683）', () => {
  it('正好 2 道、id 不重复、gold 非空；题面只写概念名，不带概念词表里的词与金额门槛', () => {
    expect(CONCEPT_CASES.length).toBe(2);
    expect(new Set(CONCEPT_CASES.map(c => c.id)).size).toBe(2);
    for (const c of CONCEPT_CASES) {
      expect(c.gold.length, c.id).toBeGreaterThan(0);
      expect(c.question.trim().length, c.id).toBeGreaterThan(0);
      for (const term of CONCEPT_TERMS) expect(c.question.includes(term), `${c.id} 题面出现概念词表里的「${term}」`).toBe(false);
      // 门槛只写在概念定义里：题面写了数字就量不出「模型有没有去查概念」
      expect(c.question.includes('元'), `${c.id} 题面写了金额门槛`).toBe(false);
    }
  });

  it('评测概念正好 1 条「大单」，定义带数字门槛，只关联 fmcglab 目录里已有的两个字段', () => {
    expect(EVAL_CONCEPTS.length).toBe(1);
    expect(EVAL_CONCEPTS[0]!.name).toBe('大单');
    expect(EVAL_CONCEPTS[0]!.definition).toContain('300');
    expect(EVAL_CONCEPTS[0]!.relatedIds).toEqual(['field:order.amount', 'field:order.status']);
  });

  it('大单计数：2026-09 已付款、非测试门店、单笔满 300 的订单数（夹具）', async () => {
    const rows = await runTruth(CONCEPT_CASES[0]!);
    expect(rows.length).toBe(1);
    // 320 与正好 300 的两笔算；299 差 1 元不算、测试门店的 500 不算、退款与范围外月份的都不算
    expect(Number(rows[0]!.orders)).toBe(2);
  });

  it('大单金额按渠道：只有 ≥300 的已付款单进，不满足门槛的渠道不出行（夹具）', async () => {
    const rows = await runTruth(CONCEPT_CASES[1]!);
    const by = new Map(rows.map(r => [String(r.channel), Number(r.amount)]));
    expect(rows.length).toBe(2);
    expect(by.get('miniapp')).toBe(320);
    expect(by.get('tmall')).toBe(300); // 正好 300 算
    expect(by.has('douyin')).toBe(false); // 299 差 1 元不算
    expect(by.has('station')).toBe(false); // ST999 的 500 是测试门店
  });
});

// ---------- 概念题真值 SQL：本机有真值库（scripts/fmcg-seed/seed.ts 造数生成，不进仓库）时再在真值上跑一遍 ----------
const TRUTH = join(import.meta.dirname, '..', 'scripts', 'fmcg-seed', 'out', 'truth.duckdb');

describe.skipIf(!existsSync(TRUTH))('概念题真值 SQL 在真值库上（#1683 验收标准 3）', () => {
  let truthCon: DuckDBConnection;
  beforeAll(async () => {
    truthCon = await (await DuckDBInstance.create(':memory:')).connect();
    await truthCon.run(`ATTACH '${TRUTH.replace(/'/g, "''")}' AS t (READ_ONLY)`);
  });
  afterAll(() => { truthCon.closeSync(); });

  it('每道题都能执行，结果带 dims / measures 列且非空、度量为正', async () => {
    for (const c of CONCEPT_CASES) {
      const rows = (await truthCon.runAndReadAll(c.truthSql)).getRowObjectsJson() as Record<string, unknown>[];
      expect(rows.length, c.id).toBeGreaterThan(0);
      const cols = Object.keys(rows[0]!);
      for (const d of c.dims) expect(cols, `${c.id} 缺维度列 ${d.col}`).toContain(d.col);
      for (const m of c.measures) expect(cols, `${c.id} 缺度量列 ${m}`).toContain(m);
      for (const r of rows) for (const m of c.measures) expect(Number(r[m]), `${c.id} 的 ${m}`).toBeGreaterThan(0);
    }
  });
});
