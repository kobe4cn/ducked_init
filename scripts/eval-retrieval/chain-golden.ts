// scripts/eval-retrieval/chain-golden.ts —— 依赖链找全率黄金集：fmcglab 目录快照（复用 real-golden.ts 的 fmcglab-catalog.json）上 10 道
// 「一句话需要整条依赖链」的问法，每题标出起点条目与到字段为止的完整链（ADR-0063 多跳：标签 → 指标 → 字段）。
// 与 real-golden.ts 的区别：那边每题只标答案直接用到的条目（一跳的 Recall@k，问「是什么」）；这里量的是检索能否把链上的
// 中间指标和字段一起带出来（问「怎么算的」），作为多跳的对照基线——仅关键词的检索不带依赖展开，链尾的字段基本带不出来，数值低是预期。
// 每段链都对得上快照里的真实依赖（dependencies.metrics / .fields，test/retrieval-chain.test.ts 断言）；链里不收指标挂的实体
// （如 metric:revenue_365d → entity:order），实体起点走它名下的字段（字段条目的 entity 回指）。纯函数，不读库、不调模型
export interface ChainCase { q: string; chain: string[][] }

export const CHAIN_GOLDEN: ChainCase[] = [
  // 标签起点
  { q: '会员价值分层是怎么划分的', chain: [
    ['tag:value_tier', 'metric:revenue_365d', 'field:order.amount'],
    ['tag:value_tier', 'metric:revenue_365d', 'field:order.created_at'],
    ['tag:value_tier', 'metric:revenue_365d', 'field:order.status'],
  ] },
  { q: '高价值扫码人群是怎么定义的', chain: [
    ['tag:high_value_scanner', 'metric:revenue_365d', 'field:order.amount'],
    ['tag:high_value_scanner', 'metric:revenue_365d', 'field:order.created_at'],
    ['tag:high_value_scanner', 'metric:revenue_365d', 'field:order.status'],
    ['tag:high_value_scanner', 'metric:scan_count_30d', 'field:event.event_type'],
    ['tag:high_value_scanner', 'metric:scan_count_30d', 'field:event.occurred_at'],
  ] },
  { q: '只扫码不下单的人群怎么圈出来', chain: [
    ['tag:scan_no_buy', 'metric:order_count_365d', 'field:order.created_at'],
    ['tag:scan_no_buy', 'metric:order_count_365d', 'field:order.status'],
    ['tag:scan_no_buy', 'metric:scan_count_30d', 'field:event.event_type'],
    ['tag:scan_no_buy', 'metric:scan_count_30d', 'field:event.occurred_at'],
  ] },
  { q: '客户生命周期阶段按什么指标划分', chain: [
    ['tag:lifecycle', 'metric:days_since_last_order', 'field:order.created_at'],
    ['tag:lifecycle', 'metric:days_since_last_order', 'field:order.status'],
  ] },
  { q: '订了奶卡的会员数怎么统计', chain: [
    ['tag:subscriber', 'metric:active_subscriptions', 'field:custom_subscription.status'],
  ] },
  // 指标起点
  { q: '优惠券的核销率是怎么算出来的', chain: [
    ['metric:coupon_redeem_rate', 'field:coupon.status'],
  ] },
  { q: '会员的积分余额是怎么算出来的', chain: [
    ['metric:points_balance', 'field:points_transaction.points_change'],
  ] },
  { q: '会员多久没扫码是怎么算的', chain: [
    ['metric:days_since_last_scan', 'field:event.event_type'],
    ['metric:days_since_last_scan', 'field:event.occurred_at'],
  ] },
  // 实体起点
  { q: '各门店每周的终端动销量是怎么统计的', chain: [
    ['entity:custom_sellout', 'field:custom_sellout.qty'],
  ] },
  { q: '每个网点在哪个城市', chain: [
    ['entity:custom_station', 'field:custom_station.city'],
  ] },
];

/** 整链率 / 链上条目率：full = 链上标识全部在 found 里的题占比，items = 找到的链上标识数 / 链上标识总数（每题的标识去重计）。
 *  found 是任意一组「找到的条目标识」——评测里传仅关键词的前 20 名；多跳（ADR-0063）落地后传多跳结果即可直接复用比较，不用改这个函数 */
export function chainRecall(cases: { chain: string[][]; found: Set<string> }[]): { full: number; items: number } {
  let full = 0;
  let hit = 0;
  let total = 0;
  for (const c of cases) {
    const ids = [...new Set(c.chain.flat())];
    const foundCount = ids.filter(id => c.found.has(id)).length;
    if (foundCount === ids.length) full++;
    hit += foundCount;
    total += ids.length;
  }
  return { full: full / cases.length, items: hit / total };
}
