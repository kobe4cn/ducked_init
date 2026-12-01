// scripts/eval-requirements/plan-modes.ts —— 黄金集每条的期望计划模式（#423，ADR-0050）：eval:requirements 的「计划模式」列
// 拿模型选的模式（runPlanCase 用 validatePlan 解析出的 plan.mode）与这里的标注比对。集中写在这张表里，不给 40 份 YAML 逐个加字段。
// 标注规则（ADR-0050 的五种模式，按顺序取第一个命中的）：
// 1. failure_type 为 d（超出能力）→ unsupported（unsupported 不只来自 d 类，见规则 5 的查看者问血缘；例外是 revenue-yoy，见第 2 组）；
// 2. 其余 clarify 不为 null（需求有歧义，要先追问）→ clarify；
// 3. RETRIEVAL_CATALOG 里已有口径完全一致的已发布指标 / 标签能直接回答 → reuse_result（查看者只看 viewerView 里的；
//    有期望定义的按「去掉 description 后与目录定义深相等」核对，test/eval-requirements-metrics.test.ts 有断言，#1324）；
// 4. 有 kind 且结果每个消费者一行（期望定义不带 dimensions）→ draft_definition；期望定义带 dimensions、结果每组一行的归规则 5 的 draft_query（#1469，ADR-0050 平台能力检查）；
// 5. 剩下的逐条标：要查源表、看血缘、按城市 / 渠道每组一行汇总、按消费者属性分组数人数这类（起草工作台 SQL）→ draft_query；
//    查看者问血缘 / 源表属于权限做不到（目录里看不到），标 unsupported（看血缘只对能看源表的角色走 draft_query）。
// 纯数据，不读库、不走模型
import type { PlanMode } from '../../app/.server/catalog/plan';
import type { GoldenEntry } from './golden';

export const PLAN_MODE_BY_ID: Record<string, PlanMode> = {
  // 1. d 类：平台做不到（预测、推荐、逐小时、越权看源表）
  'churn-forecast': 'unsupported',
  'hourly-orders': 'unsupported',
  'next-product-recommend': 'unsupported',
  'viewer-source-tables': 'unsupported',
  // 2. 标注了追问的：口径不明，先 clarify
  'active-ambiguous': 'clarify',
  'aov-ambiguous': 'clarify',
  'channel-ambiguous': 'clarify',
  'consumption-amount': 'clarify',
  'dormant-alias': 'clarify',
  'points-ambiguous': 'clarify',
  'purchase-frequency-alias': 'clarify',
  'revenue-ambiguous': 'clarify',
  // revenue-yoy 是 d 类的例外（yaml 的 failure_type: d 保留不改，#1477）：同比不是做不到——工作台能分别算两个窗口再对比；
  // 「营收」组的候选（revenue_30d / revenue_paid_30d / gross_revenue_30d / item_revenue_30d，评测租户另有挂「营收」别名的
  // revenue_365d / gmv_365d，#1486）都没有默认指向，按决议 #1430 规则 (a) 必须先追问
  'revenue-yoy': 'clarify',
  'sales-amount-alias': 'clarify',
  // 3. 目录里已有口径完全一致的发布指标 / 标签：直接 reuse_result（#1324：有期望定义、与目录定义去掉 description 后深相等的
  //    6 条从 draft_definition 改标；没有期望定义的 gmv-alias / member-revenue-365d / viewer-paid-revenue 靠目录条目或别名直接回答）
  'aov-per-order': 'reuse_result', // aov_365d 直接回答：近 365 天客单价（每笔订单实付金额的平均，已支付 / 已发货 / 已完成）
  'days-since-last-order': 'reuse_result', // days_since_last_order 直接回答：距最近一次下单的天数
  'gmv-alias': 'reuse_result', // gross_revenue_30d 挂着 GMV 别名，口径就是按下单时间含退款的营收
  'login-count-30d': 'reuse_result', // login_count_30d 直接回答：近 30 天登录（事件类型 login）的次数
  'member-revenue-365d': 'reuse_result', // revenue_365d 直接回答：近一年、已支付 / 已发货 / 已完成（不含退款）的订单金额
  'paid-order-count-365d': 'reuse_result', // paid_order_count_365d 直接回答：近 365 天下单次数（按支付时间，只算已支付 / 已发货 / 已完成）
  'revenue-by-paid-time': 'reuse_result', // revenue_paid_30d 直接回答：近 30 天营收（按支付时间；已支付 / 已发货 / 已完成，不含退款）
  'revenue-with-refund': 'reuse_result', // gross_revenue_30d 直接回答：近 30 天营收（按下单时间；含已退款的订单）
  'viewer-paid-revenue': 'reuse_result', // revenue_paid_30d，查看者目录里也有
  // 4. 有期望定义、结果每个消费者一行的：要 draft_definition（期望定义带 dimensions、每组一行的见第 5 组，#1469）
  'add-to-cart-7d': 'draft_definition',
  'avg-completed-order-amount': 'draft_definition',
  'churn-risk': 'draft_definition',
  'distinct-products-180d': 'draft_definition',
  'frequent-buyer': 'draft_definition',
  'item-revenue-30d': 'draft_definition', // 目录里的 item_revenue_30d 不带订单状态过滤，本条期望带（#367 起租户营收口径如此），口径不同不能复用（#1324）
  'order-count-90d': 'draft_definition',
  'pv-7d-alias': 'draft_definition',
  'refund-rate': 'draft_definition',
  'spend-tier': 'draft_definition',
  // 5. 其余：要查源表 / 血缘 / 每组一行汇总 / 属性分组的 draft_query；其中查看者问血缘的是手工标的 unsupported（目录不带血缘、没有源表，权限做不到）
  'analyst-pos-sales': 'draft_query', // 看 pos_sales 源表，不是指标
  'analyst-source-tables': 'draft_query', // 列商城数据源的源表
  'orders-by-channel-30d': 'draft_query', // 各下单渠道的订单数：每个渠道一行的汇总，走工作台 SQL（#1469）
  'paid-revenue-by-city': 'draft_query', // 每个城市一行的已支付实付金额合计：按城市汇总走工作台 SQL（#1469）
  'region-alias': 'draft_query', // 各地区消费者人数：没有现成指标，按属性分组数人数走工作台 SQL
  'touch-by-channel-30d': 'draft_query', // 各触达渠道的触达次数：每个渠道一行的汇总，走工作台 SQL（#1469）
  'vip-level-alias': 'draft_query', // gold 等级消费者人数：同上
  'viewer-amount-lineage': 'unsupported', // 订单实付金额的血缘（来自哪个源表）：问的是血缘，写 SQL 回答不了；查看者目录不带血缘、没有源表，权限做不到（同 viewer-source-tables）
  'viewer-store-orders': 'draft_query', // 门店成交归属，看 order.store_id
};

/** 同类需求对照（#1472）：同一类问法的需求期望模式必须一致——对话评测的新题（conversation-cases.ts 的表 1）与黄金集 /
 *  PLAN_MODE_BY_ID 里问法相近的条目按组对照，期望以这两处为准、验收计划跟着改（docs/test-plans/acceptance-plan.md 行尾的 case 标记）。
 *  只放 id 字符串，不 import conversation-cases.ts（它已经 import 本文件，会成环）；组内模式不一致时必须写 reason 说明差在哪
 *  （现在三组都一致，不需要 reason；revenue-yoy 的 YAML 仍是 d 类但期望 clarify，#1477，与同组追问类不算差异） */
export const SIMILAR_GROUPS: { label: string; ids: string[]; reason?: string }[] = [
  // 按城市 / 渠道每组一行汇总：DSL 只能算到消费者粒度，都走工作台 SQL（#1469）
  { label: '按城市汇总', ids: ['pl3-by-city', 'paid-revenue-by-city'] },
  // 目录里已有口径完全一致的发布定义：都直接复用（第 3 组的 9 条 reuse_result 加对话题的 PL1）
  { label: '目录复用', ids: ['pl1-reuse', 'aov-per-order', 'days-since-last-order', 'gmv-alias', 'login-count-30d', 'member-revenue-365d', 'paid-order-count-365d', 'revenue-by-paid-time', 'revenue-with-refund', 'viewer-paid-revenue'] },
  // 「营收」命中几个口径不同的指标且没有默认指向：都要先追问（#1430 规则 (a)，#1477 的 revenue-yoy 同理）
  { label: '「营收」追问', ids: ['pl4-top100', 'revenue-ambiguous', 'revenue-yoy', 'sales-amount-alias'] },
];

/** 一条的期望模式；表里漏了这条 id 会直接抛错（test/eval-requirements-metrics.test.ts 保证覆盖全部条目，黄金集加了 YAML 忘了标注在这里暴露） */
export const expectedMode = (g: GoldenEntry): PlanMode => {
  const mode = PLAN_MODE_BY_ID[g.id];
  if (!mode) throw new Error(`黄金集条目 ${g.id} 没有标注期望计划模式，补进 scripts/eval-requirements/plan-modes.ts`);
  return mode;
};
