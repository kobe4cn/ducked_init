// scripts/eval-answers/knowledge-cases.ts —— 知识题的题集（#1598，ADR-0063）：在 fmcglab 上直接问助手、只看计划不执行 SQL，
// 量「一句话里有两个业务条件时该选哪些目录条目」「口径不明时该不该先问」。5 道建标签题（kind: 'tag'）期望计划是
// draft_definition 且每一组条目（「与」，组间）里至少选中一个（「或」，组内任一命中即可）；3 道追问题（kind: 'ask'）按
// 「该问 / 不该问」判定（judgeKnowledge）。期望由人在票里定，基线分低是正常的，不要为了通过改期望。
// 只放数据与类型，不 import 任何会连库的模块（real-cases.ts / conversation.ts 的值导入会把连接切到测试库）

export interface KnowledgeCase {
  id: string;
  /** 题面（照成员口吻） */
  question: string;
  /** tag：建标签题（计划该是 draft_definition，逐组判选中）；ask：追问题（判该问 / 不该问） */
  kind: 'tag' | 'ask';
  /** 建标签题的期望组（组间「与」、组内「或」），每组里至少选中一个才算过；只有 kind 为 tag 时有 */
  groups?: string[][];
  /** 追问题期望该不该问（clarify 模式或 needs_clarification 状态算「问了」）；只有 kind 为 ask 时有 */
  shouldAsk?: boolean;
  /** 期望的说明（为什么是这些条目 / 为什么该问），给报告与基线文档看 */
  note: string;
}

export const KNOWLEDGE_CASES: KnowledgeCase[] = [
  {
    id: 'k-spender-churned',
    question: '建一个标签：高消费人群里已经流失的会员',
    kind: 'tag',
    groups: [['tag:high_spender', 'tag:value_tier', 'metric:revenue_365d'], ['tag:lifecycle', 'metric:days_since_last_order']],
    note: '「高消费」：tag:high_spender 是验收时手动发布的，不在种子 YAML 里，兜底 tag:value_tier / metric:revenue_365d；「已流失」对应 tag:lifecycle 或 metric:days_since_last_order',
  },
  {
    id: 'k-spender-nosub',
    question: '建一个标签：高消费人群里还没订阅奶卡的会员',
    kind: 'tag',
    groups: [['tag:high_spender', 'tag:value_tier', 'metric:revenue_365d'], ['tag:subscriber', 'metric:active_subscriptions']],
    note: '「高消费」同 k-spender-churned；「订阅奶卡」对应 tag:subscriber 或 metric:active_subscriptions',
  },
  {
    id: 'k-sub-warning',
    question: '建一个标签：订阅了奶卡、但已经进入流失预警的会员',
    kind: 'tag',
    groups: [['tag:subscriber', 'metric:active_subscriptions'], ['tag:lifecycle', 'metric:days_since_last_order']],
    note: '「订阅了奶卡」对应 tag:subscriber 或 metric:active_subscriptions；「流失预警」对应 tag:lifecycle 或 metric:days_since_last_order',
  },
  {
    id: 'k-tier-scan',
    question: '建一个标签：价值分层为高、近 30 天扫过码的会员',
    kind: 'tag',
    groups: [['tag:value_tier', 'metric:revenue_365d'], ['tag:scan_active', 'metric:scan_count_30d']],
    note: '「价值分层为高」对应 tag:value_tier（取值「高」，近 365 天营收 ≥ 2000）或 metric:revenue_365d；「近 30 天扫过码」对应 tag:scan_active 或 metric:scan_count_30d',
  },
  {
    id: 'k-explicit',
    question: '建一个标签：近一年下单满 6 次、但最近 90 天没有下单的会员',
    kind: 'tag',
    groups: [['metric:order_count_365d'], ['metric:days_since_last_order', 'tag:lifecycle']],
    note: '数字都给了（满 6 次、90 天），口径明确，不该追问',
  },
  {
    id: 'k-ask-loyal',
    question: '忠诚会员有多少',
    kind: 'ask',
    shouldAsk: true,
    note: '目录里没有「忠诚」的定义',
  },
  {
    id: 'k-ask-value',
    question: '高价值会员有多少',
    kind: 'ask',
    shouldAsk: true,
    note: '「高价值」只作为 high_value_scanner 的取值和 value_tier 的「高」档出现，没有「高价值会员」自己的定义',
  },
  {
    id: 'k-noask-numbers',
    question: '近一年消费满 2000 元、最近 60 天没下单的会员有多少',
    kind: 'ask',
    shouldAsk: false,
    note: '数字都给了（2000 元、60 天），口径明确，不该问',
  },
];
