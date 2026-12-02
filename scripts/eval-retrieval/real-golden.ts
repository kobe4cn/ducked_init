// scripts/eval-retrieval/real-golden.ts —— 真实目录检索黄金集：fmcglab 租户目录快照（fmcglab-catalog.json，271 条，2026-12-03 导出：已采纳补全中文名称生成的 70 个条目的中文名与说明）上的 42 道快消会员运营常见问法，
// 每题标出正确答案必须用到的条目（`a|b` 表示任一即可）。与 scripts/eval-requirements/golden.ts 的区别：那边是手写的 130 条固定目录，Recall@20 接近 100% 已分不出好坏；
// 这里用真实租户的目录（初版快照指标只有英文键、扩展字段 x_* 没有中文名、说明稀疏；「加企微群的次数」原写成「参加拼团」，group_joins 实为企微入群，已改正），量的是产品检索在真实条件下的名次。
// rank 与产品 rankedSearch 的非回退路径一致：同一份 deriveProjection('full') 的行、不传作用域、不去掉能力行（catalog_search 返回给模型的就是这样）。纯函数，不读库、不走模型
import { readFileSync } from 'node:fs';
import type { Catalog } from '../../app/.server/catalog';
import { deriveProjection, type ProjectionRow } from '../../app/.server/catalog/projection';
import { rank } from '../../app/.server/catalog/rank';
import type { VectorHit } from '../../app/.server/catalog/vector';

export interface RealCase { q: string; gold: string[] }

export const REAL_GOLDEN: RealCase[] = [
  { q: '会员近一年扣除退款的消费金额', gold: ['metric:revenue_365d'] },
  { q: '近一年的销售额 GMV 是多少', gold: ['metric:gmv_365d'] },
  { q: '每个会员近 90 天花了多少钱', gold: ['metric:revenue_90d'] },
  { q: '会员的客单价', gold: ['metric:avg_order_value_365d'] },
  { q: '会员距离上次下单过了多少天', gold: ['metric:days_since_last_order'] },
  { q: '多久没扫码了', gold: ['metric:days_since_last_scan'] },
  { q: '近 30 天扫码次数', gold: ['metric:scan_count_30d'] },
  { q: '会员现在还有多少积分', gold: ['metric:points_balance|field:membership.points'] },
  { q: '优惠券核销率', gold: ['metric:coupon_redeem_rate'] },
  { q: '近一年下了几单', gold: ['metric:order_count_365d'] },
  { q: '奶粉品类的消费金额', gold: ['metric:milk_revenue_365d|metric:puchase_90d_test1'] },
  { q: '各城市的营收', gold: ['metric:revenue_by_city'] },
  { q: '高消费人群有哪些', gold: ['tag:high_spender'] },
  { q: '会员价值分层', gold: ['tag:value_tier'] },
  { q: '复购人群', gold: ['tag:repurchase_365d_mcp'] },
  { q: '只扫码不买的人', gold: ['tag:scan_no_buy'] },
  { q: '订阅了奶卡的会员', gold: ['tag:subscriber|metric:active_subscriptions|entity:custom_subscription'] },
  { q: '会员处在哪个生命周期阶段', gold: ['tag:lifecycle'] },
  { q: '做一个 RFM 分层', gold: ['template:rfm'] },
  { q: '流失预警名单', gold: ['template:churn'] },
  { q: '同期群留存分析', gold: ['template:cohort'] },
  { q: '男女会员各自的实付金额', gold: ['field:customer.gender', 'field:order.amount'] },
  { q: '各渠道的订单数', gold: ['field:order.channel'] },
  { q: '会员等级分布', gold: ['field:membership.level'] },
  { q: '最近 30 天加过购物车的人', gold: ['field:event.event_type'] },
  { q: '小程序下单的会员', gold: ['field:order.channel'] },
  { q: '下周到期的优惠券', gold: ['field:coupon.expires_at'] },
  { q: '营销短信触达成功率', gold: ['field:touch.status'] },
  { q: '撤回了营销同意的会员', gold: ['field:consent.revoked_at|field:consent.status'] },
  { q: '每个品牌卖了多少件', gold: ['field:product.brand', 'field:order_item.quantity'] },
  { q: '本月过生日的会员', gold: ['field:customer.birthday'] },
  { q: '积分快过期的会员', gold: ['field:points_transaction.expires_at'] },
  { q: '今年新入会的会员数', gold: ['field:membership.joined_at'] },
  { q: '近 7 天浏览次数', gold: ['metric:views_7d'] },
  { q: '领过试用装的人', gold: ['metric:trial_received'] },
  { q: '加企微群的次数', gold: ['metric:group_joins'] },
  { q: '各销售大区的扫码量', gold: ['metric:scan_by_sales_region_90d'] },
  { q: '各门店每周的终端动销', gold: ['entity:custom_sellout|field:custom_sellout.qty'] },
  { q: '每个网点所在城市', gold: ['entity:custom_station|field:custom_station.city'] },
  { q: '会员的手机号', gold: ['field:customer.x_mobile_mask'] },
  { q: '直播间带来的订单', gold: ['field:order.x_live_account'] },
  { q: '用的哪家物流公司', gold: ['field:order.x_logistics_company'] },
];

export const KS = [1, 3, 5, 10, 20] as const;
export const NOT_FOUND = 99;

export const REAL_CATALOG: Catalog = JSON.parse(readFileSync(new URL('./fmcglab-catalog.json', import.meta.url), 'utf8'));
export const REAL_ROWS: ProjectionRow[] = deriveProjection(REAL_CATALOG, 'full');

/** 一题的结果：每个金标项的名次（1 起，没进前 20 为 NOT_FOUND）、最差名次与前 3 */
export interface RealResult { q: string; positions: number[]; worst: number; top3: string[] }

export function runCase(c: RealCase, vector: VectorHit[] = []): RealResult {
  const ids = rank(REAL_ROWS, REAL_CATALOG, c.q, {}, 20, vector).map(r => r.entry.id);
  const positions = c.gold.map(g => {
    const ps = g.split('|').map(x => ids.indexOf(x)).filter(i => i >= 0);
    return ps.length ? Math.min(...ps) + 1 : NOT_FOUND;
  });
  return { q: c.q, positions, worst: Math.max(...positions), top3: ids.slice(0, 3) };
}

/** Recall@k：所有金标项都进前 k 的题数 / 总题数 */
export const recallAtK = (rs: RealResult[], k: number) => rs.filter(r => r.worst <= k).length / rs.length;
