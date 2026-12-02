// app/.server/catalog/rank.ts —— 检索排序（ADR-0047，设计文档 8.2–8.3）：在检索投影行上多路召回（精确标识、别名、名称、中文关键词二元组，加可选的向量一路），
// 用 RRF（Σ 权重 / (k + 名次)）融合。别名已经拼进了投影文字，单靠关键词分不出「别名命中」与「正文命中」，所以别名单独一路、权重高于关键词；
// 向量一路由调用方按余弦相似度排好传入（vector.ts，没配 embedding 时不传），rank 只融合不排序。
// 别名一路同分时先按别名以外的文字里的关键词命中数、再按标识排（多个近义指标挂同一别名很常见，按标识排会让近义项占第 1）；
// 查询里的别名出现如果落在别的条目更长的名称命中里（名称在查询里按该条目自身文字往两边延长，如 order.channel 的「渠道」延长成「下单渠道」），就不算，与点名排除的「最长匹配」一致。
// 作用域只加权不排除：成员这次明确说的（scope.subjects、scope.spaceIds、查询里出现的主题名）> 页面上下文 > 对话里已确定的主题 > 成员所属空间，
// 一个条目只取命中的最高一级；不命中作用域的不扣分、不去掉。
// 度量说法模式（#1192）：查询含 MEASURE_WORDS 里的词（金额、次数、人数……）时，外键字段（string、名字以 _id 结尾、不是本实体主键）不进关键词一路
// （「消费金额」的「消费」会命中「消费者 ID」，把 customer_id 们推到前排），另加 measure 一路：已发布指标按它的度量字段（sum(amount) 的 amount）
// 在关键词一路的命中数排，让「消费金额」找得到没写说明的 revenue_365d（已被标识、名称或别名命中的指标、度量字段名称被直接说出的、没说平均时的 avg 度量不进这一路，
// 免得「近 30 天营收」「实付金额合计」这类已经点名的查询被它改了第 1 名）。不含度量词时这两处都不生效，排序与分数和原来逐项相同。
// 口语扩展（#1537）：查询含「几单 / 多少单」时给关键词一路的检索词补「单数」，含「多久 / 多少天 / 几天」时补「天数」——都是口径文字里本来就有的词
// （「单数」只出现在「订单数」、「天数」只在 days_since 的口径模板里），让「近一年下了几单」「过了多少天」这类口语问法命中计数、天数类指标。
// 只在 rank() 的关键词一路与别名次级比较里生效：terms()、search() 回退路径与投影文字都不动；measureMode 仍只看查询原文，补词不会让查询进度量说法模式。
// 窗口对齐（#1540）：查询里的窗口说法（queryWindowDays：近一年 / 最近 365 天 / 过去三个月……）与指标 window.days 不一致时排后——
// 只当关键词一路的同分比较、度量说法一路关键词命中数之后的第二级，不加分：窗口一致的、没有 window 的条目（字段等）、查询没有窗口说法时排序都与原来相同。
// 命中词的稀有度（#1550）：关键词一路同分时先按命中词的稀有度（目录投影行里包含该词的行数，越少越稀有）排，再按窗口对齐——
// 「男女」命中性别说明的条目与十几个只中「金额」这类泛词的条目同分（分数都是命中词数），按标识排会停在泛词后面进不了前 20。
// 行数压成 log2 的数量级再比（子线性缩放，见 rank() 内的注释）：差在一倍以内算同分，只有数量级差才改变排序，免得二元组粒度的
// 噪声挤掉本该靠前的条目。稀有度在排序时刻对传入的投影行现算（每个检索词数一遍 row.text.includes 的行数），不落库、不进投影文字。
// 只影响同分条目的先后：不改命中集合、不改分数、不动别的路（度量一路的同分比较仍按 #1192/#1540 的两级）。
// 纯函数，不读库；能力条目不特殊处理，由调用方过滤
import { cmp } from '../../lib/compare';
import { expand } from './expand';
import { terms, type Catalog, type CatalogEntry, type MetricEntry } from './index';
import type { ProjectionRow } from './projection';
import type { VectorHit } from './vector';

export const RRF_K = 60;
// vector、measure 放在最后：计分循环按 Object.keys(lanes) 遍历，放最后原有各路的理由顺序不变
export const LANE_WEIGHTS = { id: 4, alias: 3, name: 2, keyword: 1, vector: 1, measure: 3 } as const;
/** 度量说法：查询里含其中任一个时进度量说法模式。不收「消费」：「消费者」到处都是，会让问消费者的查询也进这个模式 */
export const MEASURE_WORDS = ['金额', '营收', '收入', '销售额', '次数', '人数', '数量', '单数', '件数', '客单价'] as const;
/** 说了平均：平均类度量（avg）才进度量说法一路 */
export const AVERAGE_WORDS = ['平均', '均值', '人均', '客单价'] as const;
/** 口语说法 → 补进关键词一路的词（#1537）：左列是口语问法，右列的词是口径文字里本来就有的，不按某道题的原话凑词。
 *  「上次」不收（「上次下单的渠道」问的不是天数），「几次 / 多少人」这类量词也不收，等有题目暴露问题再说（见 #1537 的决定评论） */
export const COLLOQUIAL_TERMS = [
  [['几单', '多少单'], '单数'],
  [['多久', '多少天', '几天'], '天数'],
] as const;
/** 每一路最多取的名次 */
export const LANE_LIMIT = 30;
export const SCOPE_BOOST = { explicit: 1, page: 0.5, conversation: 0.25, member: 0.1 } as const;

export type Lane = keyof typeof LANE_WEIGHTS;
/** expand 是依赖展开补进来的（expand.ts），不是一路召回，不进 LANE_WEIGHTS */
export interface HitReason { lane: Lane | 'expand'; matched: string[] }
export interface Ranked { entry: CatalogEntry; score: number; reasons: HitReason[] }
/** 作用域：page / conversation 先留接口 */
export interface RankScope {
  subjects?: string[];
  spaceIds?: string[];
  pageSubjects?: string[];
  pageSpaceId?: string;
  conversationSubjects?: string[];
  memberSpaceId?: string;
}

interface LaneHit { entryId: string; score: number; matched: string[] }

/** 一路的名次：只留得分 > 0 的，按分降序、同分按 tie 降序（别名一路是别名以外的文字里的关键词命中数，关键词一路是命中词稀有度与 windowFit 编码成的两级，
 *  度量说法一路是关键词命中数与 windowFit 编码成的两级）、再按 entryId 升序，取前 LANE_LIMIT */
const ordered = (hits: LaneHit[], tie?: (entryId: string) => number) => hits
  .filter(h => h.score > 0)
  .sort((a, b) => b.score - a.score || (tie ? tie(b.entryId) - tie(a.entryId) : 0) || cmp(a.entryId, b.entryId))
  .slice(0, LANE_LIMIT);

interface Span { entryId: string; start: number; end: number; text: string }

/** 名称命中跨度：名称在 q 里的每处出现，只要往左右多取一个字后仍包含在该条目自身文字里就继续延长；只留比名称长的 */
function nameSpans(entryId: string, name: string, text: string, q: string): Span[] {
  const t = name.toLowerCase();
  if (!t) return [];
  const out: Span[] = [];
  for (let i = q.indexOf(t); i >= 0; i = q.indexOf(t, i + 1)) {
    let start = i, end = i + t.length;
    for (let grew = true; grew;) {
      grew = false;
      if (start > 0 && text.includes(q.slice(start - 1, end))) { start--; grew = true; }
      if (end < q.length && text.includes(q.slice(start, end + 1))) { end++; grew = true; }
    }
    if (end - start > t.length) out.push({ entryId, start, end, text: q.slice(start, end) });
  }
  return out;
}

/** 别名的每处出现都落在别的条目更长的名称跨度里（且本条目文字不含该跨度）时，这个别名不算 */
function uncovered(hit: LaneHit, text: string, spans: Span[], q: string): LaneHit {
  const covered = (alias: string) => {
    const u = alias.toLowerCase();
    for (let i = q.indexOf(u); i >= 0; i = q.indexOf(u, i + 1)) {
      if (!spans.some(s => s.entryId !== hit.entryId && s.start <= i && i + u.length <= s.end && s.end - s.start > u.length && !text.includes(s.text))) return false;
    }
    return true;
  };
  const matched = hit.matched.filter(a => !covered(a));
  return { entryId: hit.entryId, score: matched[0]?.length ?? 0, matched };
}

/** 文字列表里出现在 q 中的那些（q 已小写，比较不分大小写），matched 放原文、按小写去重、按长度降序；分是最长的长度 */
function contained(entryId: string, texts: string[], q: string): LaneHit {
  const seen = new Map<string, string>();
  for (const t of texts) {
    const lower = t.toLowerCase();
    if (lower && q.includes(lower) && !seen.has(lower)) seen.set(lower, t);
  }
  const matched = [...seen.values()].sort((a, b) => b.length - a.length);
  return { entryId, score: matched[0]?.length ?? 0, matched };
}

/** 外键字段：string 类型、名字以 _id 结尾、不在本实体的主键里 */
const isForeignKey = (e: CatalogEntry, entities: Map<string, string[]>) => e.kind === 'field' && e.type === 'string' && e.field.endsWith('_id')
  && !(entities.get(e.entity) ?? []).includes(e.field);

/** 指标的度量字段：依赖字段里属于基础实体、名字出现在度量文字（如 sum(amount)）里的 */
const measureFields = (m: MetricEntry) => {
  const names = new Set(m.measure.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  const prefix = `field:${m.base.slice(m.base.indexOf(':') + 1)}.`;
  return m.dependencies.fields.filter(f => f.startsWith(prefix) && names.has(f.slice(prefix.length)));
};

const intersects = (a: readonly string[], b: ReadonlySet<string>) => a.some(x => b.has(x.toLowerCase()));

/** 关键词一路的检索词：terms() 的二元组加上口语说法补进的词（#1537，拿小写后的 q 匹配说法），去重 */
const searchWords = (query: string, q: string) => {
  const extra = COLLOQUIAL_TERMS.flatMap(([sayings, word]) => (sayings.some(s => q.includes(s)) ? [word] : []));
  return [...new Set([...terms(query), ...extra])];
};

/** 中文数字 → 数值（#1540）：只收实际问法里出现的这几种；不在表里的组合（如「二十」）识别不到，当作没有窗口说法 */
const CN_NUMBERS: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 六: 6, 七: 7, 十: 10, 十二: 12, 三十: 30 };

/** 查询里的窗口说法（#1540）：「近 / 最近 / 过去」+ 数量 + 单位换算成天数（年 365×n、月 30×n（12 的整数倍按年算）、周 7×n、天/日 n；「近半年」按 6 个月 180，「上半年」这类日历说法不算），
 *  识别不到返回 undefined。只当排序的同分比较用；不复用 expand.ts 的 WINDOW——它要求带数字、决定的是依赖展开，改了会影响别的题 */
export function queryWindowDays(q: string): number | undefined {
  // 只认「近 / 最近 / 过去」+「半年」；「上半年 / 下半年」是日历区间，不是滚动窗口
  if (/(?:最近|过去|近)\s*半年/.test(q)) return 180;
  const m = q.match(/(?:最近|过去|近)\s*(\d+|[一两二三六七十]+)\s*(个?月|年|周|天|日)/);
  if (!m) return undefined;
  const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : CN_NUMBERS[m[1]!];
  if (n === undefined) return undefined;
  const unit = m[2]!;
  if (unit === '年') return n * 365;
  // 月数是 12 的整数倍时按年算：「近十二个月 / 过去12个月」说的就是一年，目录里一年口径的指标 window.days 是 365，按 30×12=360 会对不上
  if (unit.endsWith('月')) return n % 12 === 0 ? (n / 12) * 365 : n * 30;
  if (unit === '周') return n * 7;
  return n;
}

export function rank(rows: ProjectionRow[], c: Catalog, query: string, scope: RankScope = {}, limit = 20, vector: VectorHit[] = []): Ranked[] {
  const q = query.toLowerCase();
  const byId = new Map(c.entries.map(e => [e.id, e]));
  const present = rows.flatMap(row => {
    const entry = byId.get(row.entryId);
    return entry ? [{ row, entry }] : [];
  });
  const presentIds = new Set(present.map(p => p.row.entryId));
  // 窗口对齐（#1540）：查询说了窗口而指标 window.days 对不上时在两路的同分比较里排后（1 是不受影响，0 是对不上）。
  // window 不进检索文字（index.ts），所以从条目上直接读；没有 window 的条目（字段等）与查询没有窗口说法时都是 1
  const qDays = queryWindowDays(q);
  const windowFit = (id: string) => {
    if (qDays === undefined) return 1;
    const e = byId.get(id);
    return e?.kind === 'metric' && e.window && e.window.days !== qDays ? 0 : 1;
  };
  const words = searchWords(query, q);
  const measureMode = MEASURE_WORDS.some(w => q.includes(w));
  const entityKeys = new Map(c.entries.flatMap(e => (e.kind === 'entity' ? [[e.entity, e.key] as const] : [])));
  const keywordHits = present.map(({ row: r, entry }) => {
    const matched = measureMode && isForeignKey(entry, entityKeys) ? [] : words.filter(w => r.text.includes(w));
    return { entryId: r.entryId, score: matched.length, matched };
  });
  // 命中词的稀有度（#1550）：每个检索词出现在多少行投影里（越少越稀有），条目的稀有度是它 matched 里各词的行数之和，
  // 再取 log2 向下取整压成数量级：和差在一倍以内算同分，免得「下单」16 行与「的订」11 行这类二元组粒度的噪声改变排序
  // （「各下单渠道的订单数」里 order.created_at 会被 relation:*.order_id 挤出前 20）；数量级差才生效（只有一行的「男女」
  // 对上十几行都有的「金额」），子线性缩放在 IR 里是常规做法。排序时刻对传入的行现算，不落库、不进投影文字；
  // 口语扩展补进的词（「单数」「天数」）也在 words 里，照样计数。matched 非空时和至少是 1，log2 不会取到负无穷
  const rowsWith = new Map(words.map(w => [w, present.filter(({ row }) => row.text.includes(w)).length]));
  const rarity = new Map(keywordHits.map(h => [h.entryId, Math.floor(Math.log2(Math.max(1, h.matched.reduce((s, w) => s + (rowsWith.get(w) ?? 0), 0))))]));
  // 别名一路的次级比较：别名以外的文字里命中的关键词数。别名本身已经在别名一路记过分，再算进来会让只靠别名带上这个词的条目多一票
  const evidence = new Map(present.map(({ row: r }) => {
    const aliases = new Set(r.aliases.map(a => a.toLowerCase()));
    const rest = r.text.split('\n').filter(line => !aliases.has(line)).join('\n');
    return [r.entryId, words.filter(w => rest.includes(w)).length];
  }));
  const nameHits = present.map(({ row: r, entry }) => contained(r.entryId, [entry.name], q));
  // 只用名称命中造跨度：别名命中不算（只能靠别名命中的条目不能被别人的说明文字压掉）
  const spans = present.flatMap(({ row: r, entry }, i) => (nameHits[i]!.score > 0 ? nameSpans(r.entryId, entry.name, r.text, q) : []));

  const idHits = ordered(present.map(({ row: r }) => contained(r.entryId, [r.entryId, r.entryId.slice(r.entryId.indexOf(':') + 1)], q)));
  const aliasHits = ordered(present.map(({ row: r }) => uncovered(contained(r.entryId, r.aliases, q), r.text, spans, q)), id => evidence.get(id) ?? 0);
  const keywordScore = new Map(keywordHits.map(h => [h.entryId, h.score]));
  // 度量说法一路：已发布指标按度量字段的关键词命中数排，同分按指标自身的关键词命中数、再按窗口对齐（#1540）、再按标识；matched 是命中了的度量字段。
  // 度量字段的名称直接出现在查询里（「实付金额」）时成员说的是字段本身，这个字段不给指标加分；平均类度量只在查询说了平均时算（金额、次数、人数说的是合计）
  const named = new Set(nameHits.filter(h => h.score > 0).map(h => h.entryId));
  const namedHere = new Set([...named, ...idHits.map(h => h.entryId), ...aliasHits.map(h => h.entryId)]);
  const wantsAverage = AVERAGE_WORDS.some(w => q.includes(w));
  const measureHits = measureMode
    ? present.flatMap(({ entry }) => {
      if (entry.kind !== 'metric' || namedHere.has(entry.id) || (entry.measure.startsWith('avg(') && !wantsAverage)) return [];
      const matched = measureFields(entry).filter(f => (keywordScore.get(f) ?? 0) > 0 && !named.has(f));
      return [{ entryId: entry.id, score: Math.max(0, ...matched.map(f => keywordScore.get(f)!)), matched }];
    })
    : [];

  const lanes: Record<Lane, LaneHit[]> = {
    id: idHits,
    alias: aliasHits,
    name: ordered(nameHits),
    // 关键词一路的同分比较有两级（#1550）：先按命中词稀有度的数量级（上面 log2 后的整数，越小越靠前，取负让大者在前）、
    // 再按窗口对齐（#1540），两者都相同时退回按标识排。稀有度是整数、windowFit 是 0/1，× 2 编码成一级数值，不会串级
    keyword: ordered(keywordHits, id => -(rarity.get(id) ?? 0) * 2 + windowFit(id)),
    // 向量一路的名次就是传入顺序（vectorLane 已按相似度排好）：过滤不在本目录里的 entryId，保持顺序截到 LANE_LIMIT；matched 是两位相似度
    vector: vector.filter(h => presentIds.has(h.entryId)).slice(0, LANE_LIMIT).map(h => ({ entryId: h.entryId, score: h.similarity, matched: [h.similarity.toFixed(2)] })),
    // 度量一路的同分比较有两级：先关键词命中数、再窗口对齐。关键词分是整数，× 2 加上 0/1 的 windowFit 就编码成一级数值，不会串级
    measure: ordered(measureHits, id => (keywordScore.get(id) ?? 0) * 2 + windowFit(id)),
  };

  const fused = new Map<string, { score: number; reasons: HitReason[] }>();
  for (const lane of Object.keys(lanes) as Lane[]) {
    lanes[lane].forEach((h, i) => {
      const f = fused.get(h.entryId) ?? { score: 0, reasons: [] };
      f.score += LANE_WEIGHTS[lane] / (RRF_K + i + 1);
      f.reasons.push({ lane, matched: h.matched });
      fused.set(h.entryId, f);
    });
  }

  const lower = (xs: string[] | undefined) => new Set((xs ?? []).map(x => x.toLowerCase()));
  const explicitSubjects = lower([...(scope.subjects ?? []), ...present.flatMap(p => p.row.subjects).filter(s => q.includes(s.toLowerCase()))]);
  const explicitSpaces = new Set(scope.spaceIds ?? []);
  const pageSubjects = lower(scope.pageSubjects);
  const conversationSubjects = lower(scope.conversationSubjects);
  const boost = (r: ProjectionRow) => {
    if (intersects(r.subjects, explicitSubjects) || (r.spaceId !== null && explicitSpaces.has(r.spaceId))) return SCOPE_BOOST.explicit;
    if (intersects(r.subjects, pageSubjects) || (r.spaceId !== null && r.spaceId === scope.pageSpaceId)) return SCOPE_BOOST.page;
    if (intersects(r.subjects, conversationSubjects)) return SCOPE_BOOST.conversation;
    if (r.spaceId !== null && r.spaceId === scope.memberSpaceId) return SCOPE_BOOST.member;
    return 0;
  };

  const direct = present
    .flatMap(({ row, entry }) => {
      const f = fused.get(row.entryId);
      return f ? [{ entry, score: f.score * (1 + boost(row)), reasons: f.reasons }] : [];
    })
    .sort((a, b) => b.score - a.score || cmp(a.entry.id, b.entry.id));
  return expand(direct, present, c, query, limit);
}
