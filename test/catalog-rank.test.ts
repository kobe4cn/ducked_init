// test/catalog-rank.test.ts —— 检索排序 rank()（ADR-0047）：纯函数，手工构造 CatalogInput。两个指标用同一个别名、挂在不同主题与不同空间，
// 另一个指标只有说明里有这个词：别名命中排在只有正文命中的前面；不给作用域、只给 memberSpaceId 时分数等于按常量算的 RRF；
// 查询里说了主题名、scope.subjects 或 scope.spaceIds 给了其中一个时它排第一，另一个仍在结果里。
// 别名一路同分时按别名以外的文字里的关键词命中数排；别名出现被别的条目更长的名称命中覆盖时不算（#400）。
// 度量说法（#1192）：查询含度量词时外键字段不进关键词一路，度量字段被命中的指标进 measure 一路；不含度量词时两样都不生效。
// 口语扩展（#1537）：查询含「几单 / 多少单」时关键词一路补「单数」，含「多久 / 多少天 / 几天」时补「天数」，让口语问法命中计数、天数类的中文口径；
// 查询里没有口语说法时不生效，命中的词都在 terms(query) 里。
// 窗口对齐（#1540）：查询里的窗口说法（queryWindowDays：近一年 / 最近 365 天 / 过去三个月……）与指标 window.days 不一致时，
// 在关键词一路的同分比较、度量说法一路关键词命中数之后的第二级里排后；查询没有窗口说法、条目没有 window 时排序与原来相同。
// 命中词稀有度（#1550）：关键词一路命中词数相同的条目先按命中词的稀有度排（目录投影行里含该词的行数，压成 log2 的数量级：
// 行数差在一倍内算同分、数量级差才换序），再按窗口对齐、标识——只在一行的「男女」要排到几十行都有的「消费」这类泛词前面。
// 依赖展开（expand.ts）：带「近 7 天」时补锚点实体的时间字段，「每个城市」补锚点到 customer 的关系，都标 expand、排在直接命中之后；两种词都没有时与不截断的结果的前 limit 个相同
import { describe, expect, it } from 'vitest';
import { buildCatalog, terms, type CatalogInput } from '../app/.server/catalog';
import { deriveProjection } from '../app/.server/catalog/projection';
import { LANE_WEIGHTS, MEASURE_WORDS, RRF_K, SCOPE_BOOST, queryWindowDays, rank } from '../app/.server/catalog/rank';

const SPACE_A = '00000000-0000-0000-0000-00000000000a';
const SPACE_B = '00000000-0000-0000-0000-00000000000b';

const metric = (key: string, description: string, spaceId: string) =>
  ({ kind: 'metric' as const, key, version: 1, yaml: `base: order\nmeasure: { agg: count }\ndescription: ${description}\n`, spaceId });

/** revenue_a / revenue_b 都有别名「营收」，分属 A组 / B组 与两个空间；aaa_note 只在说明里有「营收」，标识排在最前 */
const input: CatalogInput = {
  definitions: [
    metric('revenue_a', '下单金额合计', SPACE_A),
    metric('revenue_b', '支付金额合计', SPACE_B),
    metric('aaa_note', '营收明细的说明', SPACE_A),
  ],
  knowledge: { byTarget: new Map([
    ['metric:revenue_a', { aliases: ['营收'], subjects: ['A组'] }],
    ['metric:revenue_b', { aliases: ['营收'], subjects: ['B组'] }],
  ]) },
};

const c = buildCatalog(input);
const rows = deriveProjection(c, 'full');
const ids = (q: string, scope = {}) => rank(rows, c, q, scope).map(r => r.entry.id);
const rrf = (weight: number, place: number) => weight / (RRF_K + place);

describe('检索排序 rank()', () => {
  it('不给作用域：别名命中排在只有正文命中的前面，分数等于按常量算的 RRF，命中原因列出各路', () => {
    const r = rank(rows, c, '营收');
    expect(r.map(x => x.entry.id)).toEqual(['metric:revenue_a', 'metric:revenue_b', 'metric:aaa_note']);
    // 关键词一路三个都命中 1 个词，按标识排：aaa_note 第 1、revenue_a 第 2、revenue_b 第 3
    expect(r[0]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 1) + rrf(LANE_WEIGHTS.keyword, 2), 12);
    expect(r[1]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 2) + rrf(LANE_WEIGHTS.keyword, 3), 12);
    expect(r[2]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.keyword, 1), 12);
    expect(r[0]!.reasons).toEqual([{ lane: 'alias', matched: ['营收'] }, { lane: 'keyword', matched: ['营收'] }]);
    expect(r[2]!.reasons).toEqual([{ lane: 'keyword', matched: ['营收'] }]);
  });

  it('只给 memberSpaceId：所属空间的条目乘 1 + SCOPE_BOOST.member，另一个仍在结果里', () => {
    const r = rank(rows, c, '营收', { memberSpaceId: SPACE_B });
    expect(r.map(x => x.entry.id)).toEqual(['metric:revenue_b', 'metric:revenue_a', 'metric:aaa_note']);
    expect(r[0]!.score).toBeCloseTo((rrf(LANE_WEIGHTS.alias, 2) + rrf(LANE_WEIGHTS.keyword, 3)) * (1 + SCOPE_BOOST.member), 12);
    expect(r[1]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 1) + rrf(LANE_WEIGHTS.keyword, 2), 12);
  });

  it('查询里说了主题名、scope.subjects 或 scope.spaceIds 给了其中一个时它排第一，另一个仍在结果里', () => {
    // 不加权时 B组 也不占便宜：「组」两个都命中，revenue_a 按标识在前
    expect(ids('A组 营收')[0]).toBe('metric:revenue_a');
    expect(ids('B组 营收')).toEqual(['metric:revenue_b', 'metric:revenue_a', 'metric:aaa_note']);
    expect(ids('营收', { subjects: ['B组'] })).toEqual(['metric:revenue_b', 'metric:revenue_a', 'metric:aaa_note']);
    expect(ids('营收', { spaceIds: [SPACE_B] })).toEqual(['metric:revenue_b', 'metric:revenue_a', 'metric:aaa_note']);
    // 明确说的高于所属空间
    expect(ids('营收', { spaceIds: [SPACE_B], memberSpaceId: SPACE_A })[0]).toBe('metric:revenue_b');
  });

  it('目录里没有的行跳过，limit 生效，没有命中时为空', () => {
    expect(rank(rows, { entries: c.entries.filter(e => e.id !== 'metric:revenue_a') }, '营收').map(x => x.entry.id))
      .toEqual(['metric:revenue_b', 'metric:aaa_note']);
    expect(rank(rows, c, '营收', {}, 1)).toHaveLength(1);
    expect(rank(rows, c, '完全不相关')).toEqual([]);
  });

  it('依赖展开：带「近 7 天」时补上锚点 event 的时间字段，标 expand、排在所有直接命中之后', () => {
    const r = rank(rows, c, '近 7 天加购次数');
    const at = r.findIndex(x => x.entry.id === 'field:event.occurred_at');
    expect(at).toBe(r.length - 1);
    expect(r[at]!.reasons).toEqual([{ lane: 'expand', matched: ['entity:event 的时间字段'] }]);
    const direct = r.slice(0, at);
    expect(direct.map(x => x.entry.id)).toContain('entity:event');
    expect(direct.every(x => x.reasons.every(h => h.lane !== 'expand') && x.score > r[at]!.score)).toBe(true);
  });

  it('依赖展开：「每个城市」命中 customer 上的字段，补上锚点 order 到 customer 的关系；已在前面的 customer.city 不重复、不标 expand', () => {
    const r = rank(rows, c, '每个城市的订单数');
    const relation = r.find(x => x.entry.id === 'relation:order.customer_id');
    expect(relation?.reasons).toEqual([{ lane: 'expand', matched: ['entity:order → relation:order.customer_id'] }]);
    const city = r.filter(x => x.entry.id === 'field:customer.city');
    expect(city).toHaveLength(1);
    expect(city[0]!.reasons.map(h => h.lane)).not.toContain('expand');
    const first = r.findIndex(x => x.reasons.some(h => h.lane === 'expand'));
    expect(r.slice(first).every(x => x.reasons.some(h => h.lane === 'expand'))).toBe(true);
  });

  it('依赖展开：没有窗口词也没有维度词时，结果是不截断排序的前 limit 个，不带 expand', () => {
    for (const q of ['营收', '订单金额合计', '加购次数']) {
      const r = rank(rows, c, q, {}, 5);
      expect(r, q).toEqual(rank(rows, c, q, {}, 10_000).slice(0, 5));
      expect(r.flatMap(x => x.reasons).filter(h => h.lane === 'expand'), q).toEqual([]);
    }
  });

  it('别名一路同分时按关键词命中数排，不按标识：三个指标同挂「营收」，关键词命中多的在前', () => {
    const tie = buildCatalog({
      definitions: [
        metric('aaa', '金额合计', SPACE_A),
        metric('mmm', '门店金额合计', SPACE_A),
        metric('zzz', '门店营收金额', SPACE_A),
      ],
      knowledge: { byTarget: new Map(['metric:aaa', 'metric:mmm', 'metric:zzz'].map(id => [id, { aliases: ['营收'] }])) },
    });
    const r = rank(deriveProjection(tie, 'full'), tie, '门店营收');
    expect(r.map(x => x.entry.id).slice(0, 3)).toEqual(['metric:zzz', 'metric:mmm', 'metric:aaa']);
    // 关键词：zzz 命中 门店 / 店营 / 营收，mmm 命中 门店 / 营收，aaa 只命中 营收——「营收」只在这三个指标的行里（3 行），
    // 比只命中「门店」的 order.channel（门店在多个字段的说明里）稀有，#1550 同分按稀有度排，aaa 在该路排到 order.channel 前面（第 3 名）；
    // 「营收」是度量词，外键 order.store_id 不进关键词一路，#1192）
    expect(r[0]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 1) + rrf(LANE_WEIGHTS.keyword, 1), 12);
    expect(r[2]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 3) + rrf(LANE_WEIGHTS.keyword, 3), 12);
  });

  it('别名一路的次级比较不算别名本身带来的关键词：只靠别名带上「营收」的条目不多占一票', () => {
    const tie = buildCatalog({
      definitions: [metric('aaa', '门店营', SPACE_A), metric('zzz', '门店营收', SPACE_A)],
      knowledge: { byTarget: new Map(['metric:aaa', 'metric:zzz'].map(id => [id, { aliases: ['营收'] }])) },
    });
    const r = rank(deriveProjection(tie, 'full'), tie, '门店营收');
    // 连别名算，两个都命中 门店 / 店营 / 营收，关键词一路按标识 aaa 在前；别名以外 aaa 只命中 门店 / 店营，别名一路 zzz 在前
    expect(r.map(x => x.entry.id).slice(0, 2)).toEqual(['metric:zzz', 'metric:aaa']);
    expect(r[0]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 1) + rrf(LANE_WEIGHTS.keyword, 2), 12);
  });

  it('带向量一路：分数多出 vector 的 RRF、理由带两位相似度，只靠向量命中的条目也进结果，不在目录里的被忽略；不传与传空数组逐项相同', () => {
    // 向量按相似度降序传入（vectorLane 的输出）：revenue_b 第 1、entity:order 第 2；metric:gone 不在目录里
    const vector = [
      { entryId: 'metric:revenue_b', similarity: 0.83 },
      { entryId: 'entity:order', similarity: 0.4 },
      { entryId: 'metric:gone', similarity: 0.99 },
    ];
    const r = rank(rows, c, '营收', {}, 20, vector);
    const b = r.find(x => x.entry.id === 'metric:revenue_b')!;
    expect(b.score).toBeCloseTo(rrf(LANE_WEIGHTS.alias, 2) + rrf(LANE_WEIGHTS.keyword, 3) + rrf(LANE_WEIGHTS.vector, 1), 12);
    expect(b.reasons).toContainEqual({ lane: 'vector', matched: ['0.83'] });
    // 「营收」命不中 entity:order 的任何文字路，只有向量理由
    expect(r.find(x => x.entry.id === 'entity:order')?.reasons).toEqual([{ lane: 'vector', matched: ['0.40'] }]);
    expect(r.map(x => x.entry.id)).not.toContain('metric:gone');
    expect(rank(rows, c, '营收')).toEqual(rank(rows, c, '营收', {}, 20, []));
  });

  it('别名出现被别的条目更长的名称命中覆盖时不算：order.channel 的名称「渠道」在自身说明里延长成「下单渠道」，盖住 touch.channel 的别名「渠道」', () => {
    const ch = buildCatalog({ definitions: [], knowledge: { byTarget: new Map([['field:touch.channel', { aliases: ['渠道'] }]]) } });
    const r = rank(deriveProjection(ch, 'full'), ch, '各下单渠道的订单数');
    const touch = r.find(x => x.entry.id === 'field:touch.channel');
    expect(touch?.reasons.some(h => h.lane === 'alias') ?? false).toBe(false);
    const at = (id: string) => r.findIndex(x => x.entry.id === id);
    expect(at('field:order.channel')).toBeGreaterThanOrEqual(0);
    if (touch) expect(at('field:order.channel')).toBeLessThan(at('field:touch.channel'));
    // 查询没有被更长名称覆盖时别名照常命中
    expect(rank(deriveProjection(ch, 'full'), ch, '各渠道触达次数').find(x => x.entry.id === 'field:touch.channel')?.reasons)
      .toContainEqual({ lane: 'alias', matched: ['渠道'] });
  });

  /** spend 是 sum(amount)、没写说明：检索文字里没有「消费金额」，只能靠度量字段 order.amount 被命中 */
  const spendCatalog = buildCatalog({ definitions: [{ kind: 'metric', key: 'spend', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\n', spaceId: SPACE_A }] });
  const spendRows = deriveProjection(spendCatalog, 'full');
  const lanesOf = (r: ReturnType<typeof rank>, id: string) => r.find(x => x.entry.id === id)?.reasons.map(h => h.lane) ?? [];

  it('度量说法：含「金额」时外键字段不进关键词一路，度量字段被命中的指标进 measure 一路、理由列出度量字段', () => {
    expect(MEASURE_WORDS).toContain('金额');
    const r = rank(spendRows, spendCatalog, '消费金额', {}, 10_000);
    expect(r[0]!.entry.id).toBe('metric:spend');
    // #1533 起 spend 的中文口径（实付金额 求和）也让关键词一路直接命中「金额」：只有 1 个二元组，#1550 同分先按稀有度排——
    // 命中「金额」的行（金额字段与口径）比命中「消费」的行（消费者到处都是）少，spend 在该路第 9 名（改稀有度前按标识是第 22 名）
    // （measure 一路只有一个已发布指标，字段 order.amount 不是已发布指标，spend 在该路是第 1 名）
    expect(r[0]!.reasons).toEqual([{ lane: 'keyword', matched: ['金额'] }, { lane: 'measure', matched: ['field:order.amount'] }]);
    expect(r[0]!.score).toBeCloseTo(rrf(LANE_WEIGHTS.keyword, 9) + rrf(LANE_WEIGHTS.measure, 1), 12);
    // customer_id 的「消费者 ID」只靠「消费」命中：外键不进关键词一路
    for (const id of ['field:order.customer_id', 'field:coupon.customer_id', 'field:consent.customer_id']) expect(lanesOf(r, id), id).not.toContain('keyword');
    expect(lanesOf(r, 'field:order.amount')).toContain('keyword');
  });

  it('度量说法：不含度量词时外键字段照旧进关键词一路，没有 measure 一路', () => {
    const r = rank(spendRows, spendCatalog, '消费', {}, 10_000);
    expect(MEASURE_WORDS.some(w => '消费'.includes(w))).toBe(false);
    expect(r.flatMap(x => x.reasons).filter(h => h.lane === 'measure')).toEqual([]);
    expect(lanesOf(r, 'field:order.customer_id')).toEqual(['keyword']);
    expect(r.map(x => x.entry.id)).not.toContain('metric:spend');
  });

  /** 口语扩展（#1537）的目录：count 的订单口径（带 365 天窗口，中文口径是「最近一年内的行，订单数」）、count 的事件口径（「行为事件数」，不含「单数」）、days_since 的天数口径 */
  const colloq = buildCatalog({
    definitions: [
      { kind: 'metric' as const, key: 'order_count', version: 1, yaml: 'base: order\nmeasure: { agg: count }\nwindow: { field: created_at, days: 365 }\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'event_count', version: 1, yaml: 'base: event\nmeasure: { agg: count }\nwindow: { field: occurred_at, days: 365 }\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'order_idle_days', version: 1, yaml: 'base: order\nmeasure: { agg: days_since, field: created_at }\n', spaceId: SPACE_A },
    ],
  });
  const colloqRows = deriveProjection(colloq, 'full');

  it('口语扩展：「几单」补「单数」命中「订单数」，订单口径的 count 排第 1；「多久」补「天数」命中 days_since 的口径', () => {
    const r = rank(colloqRows, colloq, '近一年下了几单', {}, 10_000);
    expect(r[0]!.entry.id).toBe('metric:order_count');
    expect(r[0]!.reasons).toContainEqual({ lane: 'keyword', matched: expect.arrayContaining(['单数']) });
    // 事件口径是「行为事件数」，不含「单数」，排在订单口径之后
    expect(r.findIndex(x => x.entry.id === 'metric:order_count')).toBeLessThan(r.findIndex(x => x.entry.id === 'metric:event_count'));

    const idle = rank(colloqRows, colloq, '多久没下单', {}, 10_000).find(x => x.entry.id === 'metric:order_idle_days');
    expect(idle?.reasons).toContainEqual({ lane: 'keyword', matched: expect.arrayContaining(['天数']) });
  });

  it('口语扩展：查询里没有口语说法时不生效，关键词一路命中的词都在 terms(query) 里', () => {
    for (const q of ['各城市的营收', '下单时间是什么字段', '消费金额']) {
      const ts = new Set(terms(q));
      expect(ts.size, q).toBeGreaterThan(0);
      for (const x of rank(colloqRows, colloq, q, {}, 10_000)) {
        for (const h of x.reasons) if (h.lane === 'keyword') expect(h.matched.every(w => ts.has(w)), q).toBe(true);
      }
    }
  });

  /** 窗口对齐（#1540）的目录：两个指标在「近一年 / 近三十天」两种问法下关键词命中数都相同——
   *  gross_amount_30d 的说明写「对照近一年」，补上 365 天口径的中文口径行「最近一年」里「近一 / 一年」那两个命中；
   *  revenue_365d 的说明写「不含已退款」，补上 30 天口径的说明里「退款 / 款的」那两个命中 */
  const winCatalog = buildCatalog({
    definitions: [
      { kind: 'metric' as const, key: 'gross_amount_30d', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 30 }\ndescription: 近 30 天营收（含已退款的订单，对照近一年的口径）\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'revenue_365d', version: 1, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nwindow: { field: created_at, days: 365 }\ndescription: 不含已退款的订单\n', spaceId: SPACE_A },
    ],
  });
  const winRows = deriveProjection(winCatalog, 'full');
  const kwHits = (r: ReturnType<typeof rank>, id: string) => r.find(x => x.entry.id === id)?.reasons.find(h => h.lane === 'keyword')?.matched?.length;

  it('窗口对齐：关键词命中数相同时，查询的窗口说法（近一年 / 近三十天）与 window.days 对得上的排第 1', () => {
    for (const [q, first] of [['近一年扣除退款的消费金额在哪里看', 'metric:revenue_365d'], ['近三十天扣除退款的消费金额在哪里看', 'metric:gross_amount_30d']] as const) {
      const r = rank(winRows, winCatalog, q, {}, 10_000);
      expect(kwHits(r, 'metric:gross_amount_30d'), q).toBe(kwHits(r, 'metric:revenue_365d'));
      expect(r[0]!.entry.id, q).toBe(first);
    }
  });

  it('窗口对齐：查询没有窗口说法时不生效，同分按标识排；queryWindowDays 识别几种窗口写法，没有窗口说法返回 undefined', () => {
    expect(queryWindowDays('近一年')).toBe(365);
    expect(queryWindowDays('最近365天')).toBe(365);
    expect(queryWindowDays('过去三个月')).toBe(90);
    expect(queryWindowDays('近7日')).toBe(7);
    expect(queryWindowDays('近半年')).toBe(180);
    expect(queryWindowDays('近两年')).toBe(730);
    expect(queryWindowDays('近2年')).toBe(730);
    expect(queryWindowDays('近十二个月')).toBe(365);
    expect(queryWindowDays('过去12个月')).toBe(365);
    expect(queryWindowDays('上半年销售额')).toBeUndefined();
    expect(queryWindowDays('扣除退款的消费金额')).toBeUndefined();
    const r = rank(winRows, winCatalog, '扣除退款的消费金额', {}, 10_000);
    expect(kwHits(r, 'metric:gross_amount_30d')).toBe(kwHits(r, 'metric:revenue_365d'));
    // 没有窗口说法时 windowFit 全是 1，同分比较退回按标识排，与改前相同
    expect(r.findIndex(x => x.entry.id === 'metric:gross_amount_30d')).toBeLessThan(r.findIndex(x => x.entry.id === 'metric:revenue_365d'));
  });

  it('命中词稀有度（#1550）：命中词数相同时按词的稀有度排——只在一行出现的「男女」（性别字段）排在几十行都有的「消费」前面', () => {
    // 空定义目录：customer.gender 的说明自带「男女」（#1547 起枚举取值配中文名进检索文本），投影行里只此一行有它；
    // 「消费」出现在能力、实体与「消费者 ID」字段的三十四行里。「消费」不在 MEASURE_WORDS（度量一路不生效），都只走关键词一路
    const cat = buildCatalog({ definitions: [] });
    const r = rank(deriveProjection(cat, 'full'), cat, '男女消费', {}, 10_000);
    expect(r[0]!.entry.id).toBe('field:customer.gender');
    expect(r[0]!.reasons).toContainEqual({ lane: 'keyword', matched: ['男女'] });
    // 都只命中一个词、关键词一路同分：改前同分按标识排，capability:metric-dsl 这类标识靠前的「消费」条目会排第 1，
    // gender 停在泛词后面进不了前 20（#1547 收窄到本票的缺口）；现在「男女」稀有（log2=0）排在「消费」（log2=5）前面
    expect(r[1]!.entry.id).toBe('capability:metric-dsl');
    expect(r[1]!.reasons).toContainEqual({ lane: 'keyword', matched: ['消费'] });
  });

  it('命中词稀有度：行数差在一倍以内算同分（log2 压成数量级），退回按标识排——「甲乙」2 行不比「丙丁」3 行更稀有', () => {
    const cat = buildCatalog({ definitions: [
      { kind: 'metric' as const, key: 'aaa', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndescription: 丙丁口径说明\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'mmm', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndescription: 丙丁别的行\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'nnn', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndescription: 丙丁再一行\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'zzz', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndescription: 甲乙口径的对照\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'zzz2', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndescription: 甲乙另一处\n', spaceId: SPACE_A },
    ] });
    // 五个条目各只命中一个词、同分；「甲乙」在 2 行、「丙丁」在 3 行，log2 取整后都是 1（差一倍内算同分）→ 按标识排。
    // 若按原始行数和比，命中更少见的「甲乙」的 zzz / zzz2 会排到 aaa 前面——「下单」16 行与「的订」11 行这类
    // 二元组粒度的噪声就是这样翻排序的（真实目录上「各下单渠道的订单数」的 order.created_at 曾被挤出前 20）
    const r = rank(deriveProjection(cat, 'full'), cat, '甲乙丙丁', {}, 10_000);
    expect(r.map(x => x.entry.id)).toEqual(['metric:aaa', 'metric:mmm', 'metric:nnn', 'metric:zzz', 'metric:zzz2']);
  });

  it('命中词稀有度同档时窗口对齐（#1540）接管：命中词集相同的两个扫码指标，窗口说法与 window.days 对得上的排第 1', () => {
    const cat = buildCatalog({ definitions: [
      { kind: 'metric' as const, key: 'aaa_scan', version: 1, yaml: 'base: event\nmeasure: { agg: count }\nwindow: { field: occurred_at, days: 90 }\ndescription: 近三十天的扫码次数，九十天的对照\n', spaceId: SPACE_A },
      { kind: 'metric' as const, key: 'zzz_scan', version: 1, yaml: 'base: event\nmeasure: { agg: count }\nwindow: { field: occurred_at, days: 30 }\ndescription: 近三十天的扫码次数\n', spaceId: SPACE_A },
    ] });
    const r = rank(deriveProjection(cat, 'full'), cat, '近三十天的扫码次数', {}, 10, []);
    const kwOf = (id: string) => r.find(x => x.entry.id === id)?.reasons.find(h => h.lane === 'keyword')?.matched;
    // 两个指标命中的词集一模一样 → 各词行数之和相同、稀有度同档，同分比较的第二级（窗口对齐）决定：
    // 「近三十天」对上 30 天窗口的 zzz_scan 排第 1，九十天窗口的 aaa_scan 标识靠前（丢掉窗口对齐这一级它就会赢）仍排第 2。
    // 真实目录上「近 30 天扫码次数」靠的也是这一级——原始行数和的版本里 46 行 vs 48 行的稀有度噪声会把 30 天的指标挤到第 6
    expect(kwOf('metric:zzz_scan')).toEqual(kwOf('metric:aaa_scan'));
    expect(r[0]!.entry.id).toBe('metric:zzz_scan');
    expect(r[1]!.entry.id).toBe('metric:aaa_scan');
  });
});
