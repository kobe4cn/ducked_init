// app/.server/catalog/ambiguity.ts —— 歧义判定（ADR-0047：歧义由服务端发现，#384 方案 A）：在 rank() 的结果上，把名称或别名出现在查询里的
// 同类候选（指标和指标、字段和字段）按这个词分组，逐维度对比口径（指标：度量、粒度、窗口、时间字段、过滤、口径声明；字段：粒度）。
// 先做点名排除（「成员明确说的永远不被覆盖」）：查询里点到的粒度、时间字段、过滤取值只留取值被点名的候选，窗口只留原话里数字天数被点到的（#1580）；再判定：
// 剩 1 个或各维度都相同（只是重名）不歧义，剩 1 个时记进 narrowed（词与留下的条目，合并检索判定时以原话为准），否则只有得分拉开且口径声明完全一致、不含未知时不追问；投影回退（得分全为 0）一律按差异追问。
// 本来要追问的组先看「词的默认指向」（ADR-0056）：候选里恰好一个是这个词的有效默认（knowledge.termDefaults，不分大小写）就不追问、记进 defaults，点名 > 默认 > 追问。
// 业务概念也参与（ADR-0063）：词既对上概念、又对上不在其关联条目里的同名指标 / 标签时另起概念组按「含义」追问，关联里的不算歧义；纯标签之间、指标之间、字段之间的判定不动。
// 查询里的词按最长匹配认：被更长的词覆盖的出现不算（「订单明细」里的「订单」、「触达渠道」里的「渠道」）。纯函数，只用传进来的目录，不读库
import { CLAIM_TYPE_ORDER, claimTypeLabel, claimValueLabel, type ClaimType } from '../../lib/semantic-claims';
import type { Catalog, CatalogEntry, ConceptEntry, FieldEntry, MetricEntry, TagEntry } from './index';
import type { Ranked } from './rank';

/** 第 1 名减第 2 名不小于它算得分拉开（RRF 分：别名一路相邻名次差约 0.001，多命中一路约 0.03） */
export const SCORE_GAP = 0.01;

export type Dimension = 'measure' | 'grain' | 'window' | 'timeField' | 'filter' | 'claims' | 'meaning';
export interface AmbiguityGroup {
  term: string;
  /** 组里的候选标识，按 rank() 名次（原有组是点名排除后剩下的；概念组概念在前） */
  candidates: string[];
  /** 实际不同的维度，values 是每个候选的取值文字 */
  diffs: { dimension: Dimension; label: string; values: Record<string, string> }[];
  /** 每个不同的维度一句追问 */
  questions: string[];
}
/** groups 只列判为歧义的组；defaults 是按「词的默认指向」处理掉、没有追问的组（词与默认条目）；
 * narrowed 是原话点名排除后只剩一个候选的组（词与留下的条目，#1580）：合并检索判定时这个词以原话为准，不再被检索加回组；
 * named 是原话点名的指标词（词与候选，单候选也算，#1579）：组判不成的词（如 GMV 只挂一条指标）记录在这里，
 * 供 validatePlan 判「计划只用原始字段绕开它」时用；已由 groups / defaults / narrowed 处理的词不重复收 */
export interface Ambiguity {
  ambiguous: boolean;
  groups: AmbiguityGroup[];
  defaults: { term: string; entryId: string }[];
  narrowed?: { term: string; entryId: string }[];
  named?: { term: string; candidates: string[] }[];
}

const DIMENSION_LABEL: Record<Dimension, string> = {
  measure: '度量', grain: '粒度', window: '窗口', timeField: '时间字段', filter: '过滤', claims: '口径声明', meaning: '含义',
};

/** 追问模板：{term} 是分组的词，{values} 是各候选的取值用「还是」连起来 */
const DIMENSION_QUESTION: Record<Dimension, string> = {
  measure: '{term}算的是{values}？',
  grain: '{term}按{values}统计？',
  window: '{term}看{values}？',
  timeField: '{term}按{values}算？',
  filter: '{term}的过滤条件是{values}？',
  claims: '{term}的口径声明是{values}？',
  meaning: '{term}指的是{values}？',
};

/** 原话点名单候选指标的追问模板（#1579，ADR-0047 修订）：{term} 是原话里的指标词，{names} 是候选名（去 metric: 前缀）用「、」连接。
 *  工具返回文字，按 ADR-0060 保持原文，不走 msg() 翻译 */
export const NAMED_METRIC_QUESTION = '按{term}（{names}）算，还是按原始字段另算？';

/** 缺必备口径的追问模板（#1615，票里「已定的决定」）：{term} 是原话里的词表词。文字一字不改、由代码出题（模型不改写），
 *  按 ADR-0060 保持原文，不走 msg() 翻译 */
export const MISSING_CONCEPT_QUESTION = '『{term}』在目录里还没有定义，你说的 {term} 是指什么？可以直接给数字条件';

/** 枚举取值的中文标签；没有的用原值 */
const VALUE_LABELS: Record<string, string> = {
  paid: '已支付', shipped: '已发货', completed: '已完成', refunded: '已退款', cancelled: '已取消', created: '已下单',
  login: '登录', view: '浏览', add_to_cart: '加购',
};

const NONE = '无';
const OP_TEXT: Record<string, string> = {
  eq: '：', in: '：', ne: '不是', not_in: '不是', gt: '大于', gte: '不小于', lt: '小于', lte: '不大于', is_null: '为空', not_null: '不为空',
};

type Condition = NonNullable<MetricEntry['filter']>[number];
const valueLabel = (v: unknown) => VALUE_LABELS[String(v)] ?? String(v);
function conditionValues(f: Condition): unknown[] {
  if (f.value === undefined) return [];
  return Array.isArray(f.value) ? f.value : [f.value];
}

/** 查询里按最长匹配出现了的那些词（q 已小写）：长的先认，被已认的出现覆盖的不算。缺失判定（missing-concepts）也用它认词表 */
export function named(labels: Iterable<string>, q: string): Set<string> {
  const covered: [number, number][] = [];
  const out = new Set<string>();
  for (const label of [...new Set(labels)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    const l = label.toLowerCase();
    for (let i = q.indexOf(l); i >= 0; i = q.indexOf(l, i + 1)) {
      if (covered.some(([s, e]) => i >= s && i + l.length <= e)) continue;
      out.add(label);
      covered.push([i, i + l.length]);
    }
  }
  return out;
}

/** values 是口径声明以外各维度的取值文字（字段只有粒度）；claims 是每种口径声明的取值，没声明的是 unknown */
interface Facts { grain: string; values: Partial<Record<Dimension, string>>; timeField?: string; filterLabels: string[]; claims: Map<ClaimType, string> }

/** 口径声明：指标用 system.claims，按类型用 knowledge.claims 覆盖；字段只有 knowledge.claims。没声明的类型记为 unknown（未声明即未知）。plan.ts 的口径检查也用它 */
export function claimsOf(e: MetricEntry | FieldEntry): Map<ClaimType, string> {
  const out = new Map<ClaimType, string>(CLAIM_TYPE_ORDER.map(t => [t, 'unknown']));
  for (const x of [...(e.kind === 'metric' ? e.system.claims : []), ...(e.knowledge?.claims ?? [])]) out.set(x.type, x.value);
  return out;
}

/** 一个候选在各维度上的取值；粒度、时间字段、过滤另留点名排除用的标签 */
function factsOf(e: MetricEntry | FieldEntry, c: Catalog): Facts {
  const byId = (id: string) => c.entries.find(x => x.id === id);
  const entityName = (id: string) => byId(id)?.name ?? id.replace(/^entity:/, '');
  if (e.kind === 'field') {
    const grain = entityName(e.entity);
    return { grain, values: { grain }, filterLabels: [], claims: claimsOf(e) };
  }
  const grain = entityName(e.base);
  const base = e.base.replace(/^entity:/, '');
  const fieldName = (entity: string, field: string) => byId(`field:${entity}.${field}`)?.name ?? field;
  // 窗口字段可以是 a.b -> c.d 的路径：取最后一跳的字段名称
  const last = e.window?.field.split('->').at(-1)?.trim();
  let timeField: string | undefined;
  if (last?.includes('.')) timeField = fieldName(last.slice(0, last.indexOf('.')), last.slice(last.indexOf('.') + 1));
  else if (last) timeField = fieldName(base, last);
  const filter = e.filter ?? [];
  return {
    grain,
    timeField,
    claims: claimsOf(e),
    filterLabels: filter.flatMap(f => conditionValues(f).map(valueLabel)),
    values: {
      measure: e.measure,
      grain,
      window: e.window ? `${e.window.days} 天` : NONE,
      timeField: timeField ?? NONE,
      filter: filter.length ? filter.map(f => `${fieldName(base, f.field)}${OP_TEXT[f.op] ?? f.op}${conditionValues(f).map(valueLabel).join('、')}`).join('；') : NONE,
    },
  };
}

const termsOf = (e: CatalogEntry) => [e.name, ...('knowledge' in e ? e.knowledge?.aliases ?? [] : [])];

/** 概念组取值文字的种类中文名（局部表，不改 app/routes/catalog.changes.tsx 的 KIND_LABELS） */
const KIND_TEXT: Record<'concept' | 'metric' | 'tag', string> = { concept: '业务概念', metric: '指标', tag: '标签' };

/** 概念组「含义」维度每个候选的取值文字：概念是定义（需复核或没写定义的写名称加注），指标 / 标签是名称（有说明接说明） */
const meaningText = (e: ConceptEntry | MetricEntry | TagEntry): string => {
  if (e.kind === 'concept') {
    if (e.needsReview) return `${KIND_TEXT.concept}：${e.name}（定义待复核）`;
    return e.definition ? `${KIND_TEXT.concept}：${e.definition}` : `${KIND_TEXT.concept}：${e.name}（未写定义）`;
  }
  return e.description ? `${KIND_TEXT[e.kind]}：${e.name}，${e.description}` : `${KIND_TEXT[e.kind]}：${e.name}`;
};

export function judgeAmbiguity(ranked: Ranked[], c: Catalog, query: string): Ambiguity {
  const q = query.toLowerCase();
  // 跳过只有依赖展开理由的条目：它们不是查询直接点到的
  const direct = ranked.filter((r): r is Ranked & { entry: MetricEntry | FieldEntry } =>
    (r.entry.kind === 'metric' || r.entry.kind === 'field') && r.reasons.some(x => x.lane !== 'expand'));
  const present = named(direct.flatMap(r => termsOf(r.entry)), q);
  // 键是种类 + 小写的词：别名与名称大小写不同也算同一个词，term 取第一个候选上的原文
  const groups = new Map<string, { term: string; members: typeof direct }>();
  for (const r of direct) {
    for (const term of new Set(termsOf(r.entry).filter(t => present.has(t)))) {
      const key = `${r.entry.kind}\n${term.toLowerCase()}`;
      const g = groups.get(key) ?? { term, members: [] };
      g.members.push(r);
      groups.set(key, g);
    }
  }

  const out: AmbiguityGroup[] = [];
  const defaults: Ambiguity['defaults'] = [];
  const narrowed: Ambiguity['narrowed'] = [];
  // 原话点名的指标词（#1579）：先照原样收「成员全是指标」的组（单候选的词在这里才有——上面的组判定从 members.length < 2 起就看不见它们），
  // 循环结束再剔除最终进了 groups / defaults / narrowed 的词（那些已由 #1566 / 默认指向 / #1580 处理，不重复收）
  const namedAll: NonNullable<Ambiguity['named']> = [];
  let ambiguous = false;
  for (const { term, members } of groups.values()) {
    if (members.every(r => r.entry.kind === 'metric')) namedAll.push({ term, candidates: members.map(r => r.entry.id) });
    if (members.length < 2) continue;
    const facts = new Map(members.map(r => [r.entry.id, factsOf(r.entry, c)]));
    let left = members;
    // 点名排除：粒度、时间字段只留取值被点名的；过滤留取值包含全部被点名取值的（没有过滤的视为不包含）。没有候选取值被点名的维度不起作用
    const keep = (labelsOf: (f: Facts) => string[], ok: (f: Facts, hit: Set<string>) => boolean) => {
      const hit = named(left.flatMap(r => labelsOf(facts.get(r.entry.id)!)), q);
      if (!hit.size) return;
      const kept = left.filter(r => ok(facts.get(r.entry.id)!, hit));
      if (kept.length) left = kept;
    };
    keep(f => [f.grain], (f, hit) => hit.has(f.grain));
    keep(f => (f.timeField ? [f.timeField] : []), (f, hit) => f.timeField !== undefined && hit.has(f.timeField));
    keep(f => f.filterLabels, (f, hit) => [...hit].every(l => f.filterLabels.includes(l)));
    // 点名排除（窗口天数，#1580）：原话里的阿拉伯数字加「天」——正则提整数，「130 天」不误中 30、无空格的「近30天」也算；
    // 只留窗口天数被点名的指标（没有窗口的不是），字段组不适用；没有候选命中时不起作用（语义照 keep）
    const days = new Set([...q.matchAll(/(\d+)\s*天/g)].map(m => Number(m[1])));
    if (days.size) {
      const kept = left.filter(r => r.entry.kind === 'metric' && r.entry.window !== undefined && days.has(r.entry.window.days));
      if (kept.length) left = kept;
    }
    if (left.length < 2) {
      // 组原本 ≥2 个候选、点名排除后只剩一个：这个词在原话里已唯一指向这个条目，记进 narrowed（#1580）
      if (left.length === 1) narrowed.push({ term, entryId: left[0]!.entry.id });
      continue;
    }

    const factsLeft = left.map(r => [r.entry.id, facts.get(r.entry.id)!] as const);
    // 口径声明只比指标；取值文字只列各候选实际不同的那几种
    const claimTypes = CLAIM_TYPE_ORDER.filter(t => new Set(factsLeft.map(([, f]) => f.claims.get(t))).size > 1);
    const textOf = (f: Facts, dimension: Dimension) => {
      if (dimension !== 'claims') return f.values[dimension] ?? NONE;
      if (f.values.measure === undefined) return NONE;
      return claimTypes.map(t => `${claimTypeLabel(t)}：${claimValueLabel(t, f.claims.get(t)!)}`).join('；');
    };
    const diffs = (Object.keys(DIMENSION_LABEL) as Dimension[]).flatMap(dimension => {
      const values = Object.fromEntries(factsLeft.map(([id, f]) => [id, textOf(f, dimension)]));
      return new Set(Object.values(values)).size > 1 ? [{ dimension, label: DIMENSION_LABEL[dimension], values }] : [];
    });
    if (!diffs.length) continue;

    // 不追问只有一种情况：得分拉开，并且口径声明完全一致、不含 unknown；投影回退（得分全为 0）一律追问
    const scores = left.map(r => r.score).sort((a, b) => b - a);
    const fallback = left.every(r => r.score === 0);
    const settled = !fallback && scores[0] - scores[1] >= SCORE_GAP
      && !claimTypes.length && factsLeft.every(([, f]) => ![...f.claims.values()].includes('unknown'));
    if (settled) continue;

    // 词的默认指向（ADR-0056）：这个组本来要追问时才看默认——left 里恰好一个候选带这个词的有效默认就不追问、按默认条目处理；
    // 零个或多个（数据错误）照常追问。默认条目被点名排除后不在 left 里，自然走原逻辑。一定不分大小写比较（组的 term 取候选原文，默认存的是提案时的大小写）
    const withDefault = left.filter(r => r.entry.knowledge?.termDefaults?.some(t => t.toLowerCase() === term.toLowerCase()));
    if (withDefault.length === 1) {
      defaults.push({ term, entryId: withDefault[0]!.entry.id });
      continue;
    }

    ambiguous = true;
    out.push({
      term, candidates: left.map(r => r.entry.id), diffs,
      questions: diffs.map(d => DIMENSION_QUESTION[d.dimension].replace('{term}', term).replace('{values}', [...new Set(Object.values(d.values))].join('还是'))),
    });
  }

  // 概念组（ADR-0063）：同一个词既是一个业务概念的名称、又是不在该概念关联条目里的同名指标 / 标签（名称或别名）时，按含义追问；
  // 这些指标 / 标签都在该概念的 related 里时不算歧义。概念的 related 已按可见目录裁过（projection.ts），判定只用传入的 c / ranked。
  // 词已进原有组时这里照样加：两组 term 相同、候选不同，调用方按组展示。概念没有别名、也没有可与指标比较的口径声明，
  // settled（得分拉开且口径一致）不适用，投影回退（得分全为 0）同样追问。进 out / defaults 的 term 由 handled 收进，不再进 named
  const conceptRows = ranked.filter((r): r is Ranked & { entry: ConceptEntry } =>
    r.entry.kind === 'concept' && r.reasons.some(x => x.lane !== 'expand'));
  const mtRows = ranked.filter((r): r is Ranked & { entry: MetricEntry | TagEntry } =>
    (r.entry.kind === 'metric' || r.entry.kind === 'tag') && r.reasons.some(x => x.lane !== 'expand'));
  const presentConcepts = named(conceptRows.map(r => r.entry.name), q);
  // 原有组已对这个词点名排除（narrowed）时概念组不看默认指向、照样追问：点名 > 默认（ADR-0056，#1637 评论代拍板选 a）
  const narrowedTerms = new Set(narrowed.map(n => n.term.toLowerCase()));
  for (const r of conceptRows) {
    const concept = r.entry;
    const term = concept.name;
    if (!presentConcepts.has(term)) continue;
    const relatedIds = new Set(concept.related.map(x => x.id));
    const others = mtRows.filter(x => !relatedIds.has(x.entry.id) && termsOf(x.entry).some(t => t.toLowerCase() === term.toLowerCase()));
    if (!others.length) continue;
    // 词的默认指向照 ADR-0056，只看这些指标 / 标签：恰好一个带这个词的有效默认就不追问、按默认条目处理
    const withDefault = others.filter(x => x.entry.knowledge?.termDefaults?.some(t => t.toLowerCase() === term.toLowerCase()));
    if (withDefault.length === 1 && !narrowedTerms.has(term.toLowerCase())) {
      const entryId = withDefault[0]!.entry.id;
      // 原有指标组可能已把同一个词、同一条目记进 defaults，不重复推（否则 plan 会补两条一样的默认口径假设）
      if (!defaults.some(d => d.term.toLowerCase() === term.toLowerCase() && d.entryId === entryId)) defaults.push({ term, entryId });
      continue;
    }
    ambiguous = true;
    const values = { [concept.id]: meaningText(concept), ...Object.fromEntries(others.map(x => [x.entry.id, meaningText(x.entry)])) };
    out.push({
      term, candidates: [concept.id, ...others.map(x => x.entry.id)],
      diffs: [{ dimension: 'meaning', label: DIMENSION_LABEL.meaning, values }],
      questions: [DIMENSION_QUESTION.meaning.replace('{term}', term).replace('{values}', [...new Set(Object.values(values))].join('还是'))],
    });
  }
  const handled = new Set([...out, ...defaults, ...narrowed].map(g => g.term.toLowerCase()));
  // 局部名避开上面的 named() 函数：过滤后剩下的才是带给调用方的 named
  const namedLeft = namedAll.filter(n => !handled.has(n.term.toLowerCase()));
  return narrowed.length || namedLeft.length
    ? { ambiguous, groups: out, defaults, ...(narrowed.length ? { narrowed } : {}), ...(namedLeft.length ? { named: namedLeft } : {}) }
    : { ambiguous, groups: out, defaults };
}
