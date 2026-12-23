// scripts/eval-answers/cases.ts —— 结果评测的题集（#1557）：对话评测量「算出来的数对不对」的第二步，在 fmcglab 测试租户
// （真实目录、真实湖）上只取 draft_query 类的汇总题，题面照成员口吻写、时间写绝对月份（真值的 data_end 是 2026-10-20，
// 助手写 SQL 会用 current_date，「近 N 天」一定对不上）。每道题带一条真值 SQL（在 scripts/fmcg-seed/out/truth.duckdb 上算，
// 真值表都带 t. 前缀，对 ATTACH … AS t 执行）与选对条目的金标（goldHit 的口径是命中任意一个）。
// 口径与 scripts/fmcg-seed/verify.ts 的指标核对一致：已付款是 status IN ('paid','shipped','completed')（真值里的 status 已是
// 胜出方合并后的）且 NOT test_store；月份按下单时间 created_utc 取 strftime 的 '%Y-%m'，按 UTC 算；大区走
// t.station（station_id = store_id）再连 t.region，只统计关联到奶站的订单、不出「未关联」行，题面写明「奶站订单」
export interface AnswerCase {
  id: string;
  /** 题面（照成员口吻），时间写绝对月份 */
  question: string;
  /** 选对条目的金标（scripts/eval-requirements/gold.ts 的 goldHit：与 selected 有交集就算命中） */
  gold: string[];
  /** 真值 SQL，在 truth.duckdb 上对 ATTACH … AS t 执行 */
  truthSql: string;
  /** 真值结果里的维度列（month 是 '%Y-%m' 字符串） */
  dims: { col: string; kind: 'text' | 'month' }[];
  /** 真值结果里的度量列 */
  measures: string[];
}

/** 已付款口径（与 verify.ts 的 PAID 一致）；测试门店不算 */
const PAID = `status IN ('paid', 'shipped', 'completed')`;
/** 已付款订单的过滤（列带 o. 前缀时用）；奶站单走 JOIN，线上单（store_id 为 null）自然不进 */
const PAID_ORD = `o.status IN ('paid', 'shipped', 'completed') AND NOT o.test_store`;
/** 各大区奶站订单的已付款金额：只统计关联到奶站的订单，不出「未关联」行 */
const REGION_AMOUNT = (months: string) => `
  SELECT r.name AS region, sum(o.amount) AS amount
  FROM t.ord o JOIN t.station s ON s.station_id = o.store_id JOIN t.region r ON r.region_id = s.region_id
  WHERE ${PAID_ORD} AND strftime(o.created_utc, '%Y-%m') IN (${months})
  GROUP BY 1 ORDER BY 1`;

/** 工作台入口（#1597）默认跑的 4 道：助手入口跑全部 8 道，工作台按题型各挑一道（渠道金额、渠道客单价、大区金额、月份金额），
 *  控制费用；--cases 可覆盖 */
export const WORKBENCH_CASE_IDS = ['channel-amount-2609', 'channel-aov-2609', 'region-amount-2609', 'month-amount-2604-09'] as const;

export const ANSWER_CASES: AnswerCase[] = [
  {
    id: 'channel-amount-2609',
    question: '2026 年 9 月各渠道的已付款订单金额是多少？',
    gold: ['field:order.channel'],
    truthSql: `SELECT channel, sum(amount) AS amount FROM t.ord
      WHERE ${PAID} AND NOT test_store AND strftime(created_utc, '%Y-%m') = '2026-09' GROUP BY 1 ORDER BY 1`,
    dims: [{ col: 'channel', kind: 'text' }],
    measures: ['amount'],
  },
  {
    id: 'channel-orders-2609',
    question: '2026 年 9 月各渠道各有多少笔已付款订单？',
    gold: ['field:order.channel'],
    truthSql: `SELECT channel, count(*) AS orders FROM t.ord
      WHERE ${PAID} AND NOT test_store AND strftime(created_utc, '%Y-%m') = '2026-09' GROUP BY 1 ORDER BY 1`,
    dims: [{ col: 'channel', kind: 'text' }],
    measures: ['orders'],
  },
  {
    id: 'channel-aov-2609',
    question: '2026 年 9 月各渠道的客单价是多少？按已付款订单的金额除以单数算。',
    gold: ['field:order.channel'],
    truthSql: `SELECT channel, sum(amount) / count(*) AS aov FROM t.ord
      WHERE ${PAID} AND NOT test_store AND strftime(created_utc, '%Y-%m') = '2026-09' GROUP BY 1 ORDER BY 1`,
    dims: [{ col: 'channel', kind: 'text' }],
    measures: ['aov'],
  },
  {
    id: 'region-amount-2609',
    question: '2026 年 9 月各大区奶站订单的已付款金额是多少？',
    gold: ['metric:revenue_by_region'],
    truthSql: REGION_AMOUNT(`'2026-09'`),
    dims: [{ col: 'region', kind: 'text' }],
    measures: ['amount'],
  },
  {
    id: 'region-amount-2607-09',
    question: '2026 年 7 月到 9 月，各大区奶站订单的已付款金额是多少？',
    gold: ['metric:revenue_by_region'],
    truthSql: REGION_AMOUNT(`'2026-07', '2026-08', '2026-09'`),
    dims: [{ col: 'region', kind: 'text' }],
    measures: ['amount'],
  },
  {
    id: 'month-amount-2604-09',
    question: '2026 年 4 月到 9 月，每个月的已付款订单金额是多少？',
    gold: ['field:order.amount'],
    truthSql: `SELECT strftime(created_utc, '%Y-%m') AS month, sum(amount) AS amount FROM t.ord
      WHERE ${PAID} AND NOT test_store AND strftime(created_utc, '%Y-%m') BETWEEN '2026-04' AND '2026-09' GROUP BY 1 ORDER BY 1`,
    dims: [{ col: 'month', kind: 'month' }],
    measures: ['amount'],
  },
  {
    id: 'month-orders-2604-09',
    question: '2026 年 4 月到 9 月，每个月有多少笔已付款订单？',
    gold: ['field:order.status'], // 只问单数，不需要金额；「已付款」要靠状态判断
    truthSql: `SELECT strftime(created_utc, '%Y-%m') AS month, count(*) AS orders FROM t.ord
      WHERE ${PAID} AND NOT test_store AND strftime(created_utc, '%Y-%m') BETWEEN '2026-04' AND '2026-09' GROUP BY 1 ORDER BY 1`,
    dims: [{ col: 'month', kind: 'month' }],
    measures: ['orders'],
  },
  {
    id: 'month-channel-amount-2607-09',
    question: '2026 年 7 月到 9 月，每个月、每个渠道的已付款订单金额是多少？',
    gold: ['field:order.channel', 'field:order.amount'],
    truthSql: `SELECT strftime(created_utc, '%Y-%m') AS month, channel, sum(amount) AS amount FROM t.ord
      WHERE ${PAID} AND NOT test_store AND strftime(created_utc, '%Y-%m') BETWEEN '2026-07' AND '2026-09' GROUP BY 1, 2 ORDER BY 1, 2`,
    dims: [
      { col: 'month', kind: 'month' },
      { col: 'channel', kind: 'text' },
    ],
    measures: ['amount'],
  },
];
