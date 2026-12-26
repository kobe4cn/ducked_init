// scripts/eval-answers/concept-cases.ts —— 概念题集（#1683）：量「补了业务概念定义之后，SQL 有没有真的照定义算」（ADR-0063）。
// 与结果题集共用 AnswerCase 与执行加比对链路，差别只有两处：评测开始前给 fmcglab 存 EVAL_CONCEPTS 的概念、结束后撤掉
// （scripts/eval-answers/concepts.ts 的 withEvalConcepts），题目只写概念名、不写定义里的数字门槛与状态——写了门槛就量不出
// 「模型有没有去查概念」。真值按概念定义在真值库上算：已付款口径照 cases.ts 的 PAID（status 已是胜出方合并后的），
// 另加 NOT test_store 与 amount >= 300，月份按下单时间 created_utc 取 strftime 的 '%Y-%m'（时间写绝对月份，
// current_date 对不上；真值库 data_end 是 2026-10-20）。gold 两题都是 field:order.amount：概念只关联了字段，
// 模型照定义用原始字段拼 SQL 也算选对。出题按订单数 / 金额，不数人数——真值库的 pid 与租户湖上的统一消费者不是
// 同一套身份（scripts/fmcg-seed/identity.sql），数人数两边对不上
import type { ConceptInput } from '../../app/.server/knowledge/concepts';
import type { AnswerCase } from './cases';

/** 已付款口径（照 cases.ts 的 PAID 再定义一份：cases.ts 没导出，评测脚本两侧都不改它的导出面） */
const PAID = `status IN ('paid', 'shipped', 'completed')`;

/** 评测给 fmcglab 存的业务概念（1 条，评测结束后由 withEvalConcepts 撤掉）：名称与定义写死，
 *  relatedIds 两个字段现有题的 gold 已经在用，fmcglab 目录里有 */
export const EVAL_CONCEPTS: ConceptInput[] = [
  {
    name: '大单',
    definition: '已付款（状态为 paid / shipped / completed）、不是测试门店、单笔订单金额满 300 元的订单。按订单创建时间归月。',
    relatedIds: ['field:order.amount', 'field:order.status'],
  },
];

export const CONCEPT_CASES: AnswerCase[] = [
  {
    id: 'concept-bigorder-count-2609',
    question: '2026 年 9 月有多少笔大单？',
    gold: ['field:order.amount'],
    truthSql: `SELECT count(*) AS orders FROM t.ord
      WHERE ${PAID} AND NOT test_store AND amount >= 300 AND strftime(created_utc, '%Y-%m') = '2026-09'`,
    dims: [],
    measures: ['orders'],
  },
  {
    id: 'concept-bigorder-channel-amount-2609',
    question: '2026 年 9 月各渠道的大单金额是多少？',
    gold: ['field:order.amount'],
    truthSql: `SELECT channel, sum(amount) AS amount FROM t.ord
      WHERE ${PAID} AND NOT test_store AND amount >= 300 AND strftime(created_utc, '%Y-%m') = '2026-09' GROUP BY 1 ORDER BY 1`,
    dims: [{ col: 'channel', kind: 'text' }],
    measures: ['amount'],
  },
];
