// scripts/eval-requirements/score.ts —— 需求评测的跑分（ADR-0041）：对一个黄金样例走与产品相同的起草消息（definitionDraftMessages，固定目录）、
// 输出 Schema 与转 YAML，记下转出的定义能否过校验（checkMetric / checkTag），再与期望逐项比较结构。不读库、不写调用日志（用 callModel 而不是 chatJson）。
// 另有计划模式的评测（#423，ADR-0050）：runPlanCase 让模型对一条需求在五种模式里选一个并给出计划 JSON，validatePlan 解析出 mode，
// 与 plan-modes.ts 的期望比对。提示里带与助手共用的 validate_plan 说明（含 PLAN_EXAMPLE）与完整 PLAN_SCHEMA，不合格时把同样的校验文本回给模型修正（#1226）；
// system 末尾带与助手同源的 memberLimits(role)（#1405），评测测的才是线上的真实输入。#1464 起与线上同源：选模式文字取产品的 PLAN_MODE_RULE（经
// 助手 systemPrompt 同一个 planModeLines(role)）与 validate_plan 的说明，validatePlan 带本条检索的歧义判定（retrieve 里 judgeAmbiguity 的完整结果）
import { stringify } from 'yaml';
import { buildCatalog, expand, layeredContext, OVERVIEW_TOKENS, toMarkdown, type Catalog, type CatalogEntry } from '../../app/.server/catalog';
import { deriveProjection } from '../../app/.server/catalog/projection';
import { rank } from '../../app/.server/catalog/rank';
import { AGGREGATE_FNS, PLAN_MODES, PLAN_SCHEMA, semanticHash, validatePlan, type PlanCheck, type PlanMode, type PlanStatus } from '../../app/.server/catalog/plan';
import { CLAIM_TYPES } from '../../app/lib/semantic-claims';
import type { Role } from '../../app/.server/db/schema';
import { callModel, LlmError, schemaErrors, schemaForModel, validatorFor, type LlmMessage, type LlmProvider } from '../../app/.server/llm';
import { MAX_FIXES, memberLimits, planModeLines } from '../../app/.server/assistant/loop';
import { planCheckText, VALIDATE_PLAN_DESCRIPTION } from '../../app/.server/assistant/tools';
import { DSL_KINDS, type DslKind } from '../../app/.server/pipeline/dsl';
import type { MetricSpec, RatioPart } from '../../app/.server/pipeline/dsl/metric-spec';
import { completeDraftPaths, definitionDraftMessages, definitionDraftSchema, definitionOutputToYaml, METRIC_PARSE_SCHEMA, normalizeParseOutput, SEARCH_LIMIT, wholeUnsupported } from '../../app/.server/pipeline/dsl/model-draft';
import { tagMetrics, type TagSpec } from '../../app/.server/pipeline/dsl/tag-spec';
import { knowledgeKey } from '../../app/.server/knowledge/catalog';
import { CATALOG_INPUT, CONTEXT, type GoldenCase, type GoldenEntry } from './golden';
import { expectedMode } from './plan-modes';
import { retrieve, viewerView } from './retrieval';
import { ALIASES, RETRIEVAL_CATALOG } from './retrieval-catalog';

/**
 * 逐项比较的结构：指标比种类、实体（base、consumer_via 与 device_attribution）、度量（agg、字段与 ratio 的分子分母）、用到的字段、过滤条件（含时间窗口）与维度路径；
 * 标签没有实体、字段与维度，比种类、引用的指标与规则（rules、default 与 missing）。
 * 字段项只收度量与时间窗口的字段（与度量项有意重叠：写错度量字段会在两项上都不命中）；过滤字段只由过滤项评，
 * ratio 分子分母的过滤在度量项里评，多一条或少一条过滤只扣一项
 */
const STRUCTURE = {
  metric: ['kind', 'entity', 'measure', 'fields', 'filter', 'dimensions'],
  tag: ['kind', 'metrics', 'rules'],
} as const satisfies Record<DslKind, readonly string[]>;

/** 失败在哪一步：模型调用（含输出不合 Schema）、定义校验（期望做不到的样例给出了定义也记在这里），或普通样例上模型判断做不到 */
export type FailStage = 'model' | 'definition' | 'unsupported';

export interface CaseResult {
  id: string;
  kind: DslKind;
  /** 按本样例的期望计分通过：普通样例是转出的定义过了校验，期望做不到的样例是模型给出了 unsupported */
  valid: boolean;
  /** 模型给出的做不到的原因（标签的顶层 unsupported，指标收拢后非空的 unsupported） */
  unsupported?: string[];
  /** 样例期望做不到（#1210） */
  expectedUnsupported?: boolean;
  /** 各结构项是否与期望一致 */
  structure: Record<string, boolean>;
  hits: number;
  items: number;
  /** hits / items */
  hitRate: number;
  failed?: { stage: FailStage; message: string; issues?: number };
}

export interface Summary {
  cases: number;
  valid: number;
  /** 按期望计分通过的样例数 / 样例数 */
  validRate: number;
  hits: number;
  items: number;
  /** 按结构项加权：命中的项总数 / 结构项总数 */
  hitRate: number;
}

/** 键排好序的 JSON：同一结构不同写法比较时不看键的顺序 */
function canonical(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object') {
    const entries = Object.entries(x).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(x);
}

const sorted = (xs: unknown[]) => xs.map(canonical).sort();

type Condition = NonNullable<MetricSpec['filter']>[number];

/** 字段路径：去掉空白差异；基础实体上的字段写成 order.amount 与 amount 视为相同 */
const path = (base: string, p: string | undefined) => {
  if (p === undefined) return undefined;
  const s = p.replace(/\s*->\s*/g, ' -> ').trim();
  return !s.includes('->') && s.startsWith(`${base}.`) ? s.slice(base.length + 1) : s;
};

/** 过滤条件：eq 视同只有一个取值的 in，ne 视同 not_in，取值不看顺序 */
const normalizedCondition = (base: string, c: Condition) => {
  const op = c.op === 'eq' ? 'in' : c.op === 'ne' ? 'not_in' : c.op;
  const value = op === 'in' || op === 'not_in' ? sorted([c.value ?? []].flat()) : c.value;
  return { field: path(base, c.field), op, value };
};

const conditions = (base: string, cs: Condition[] | undefined) => sorted((cs ?? []).map(c => normalizedCondition(base, c)));

const part = (base: string, p: RatioPart | undefined) => p && ({ agg: p.agg, field: path(base, p.field), filter: conditions(base, p.filter) });

/** 用到的字段自己收集而不用 metricDependencies：模型输出可能没过校验，依赖分析要的是校验过的 spec */
function metricStructure(s: MetricSpec): Record<string, string> {
  const { base, measure: m } = s;
  const fields = [m.field, m.by, m.numerator?.field, m.denominator?.field, s.window?.field];
  return {
    kind: 'metric',
    entity: canonical({ base, consumer_via: path(base, s.consumer_via), device_attribution: s.device_attribution }),
    measure: canonical({ agg: m.agg, field: path(base, m.field), by: path(base, m.by), numerator: part(base, m.numerator), denominator: part(base, m.denominator) }),
    fields: canonical([...new Set(fields.flatMap(f => (f === undefined ? [] : [path(base, f)!])))].sort()),
    filter: canonical({ filter: conditions(base, s.filter), window: s.window && { field: path(base, s.window.field), days: s.window.days } }),
    dimensions: canonical((s.dimensions ?? []).map(d => path(base, d.path)!).sort()),
  };
}

const tagStructure = (s: TagSpec): Record<string, string> => ({
  kind: 'tag',
  metrics: canonical([...new Set(tagMetrics(s))].sort()),
  rules: canonical({ rules: s.rules, default: s.default, missing: s.missing }),
});

const structureOf = (kind: DslKind, spec: object) =>
  (kind === 'metric' ? metricStructure(spec as MetricSpec) : tagStructure(spec as TagSpec));

/** 模型输出相对期望的结构命中；模型没给出输出时（null）全不命中 */
function scoreStructure(kind: DslKind, expected: object, got: object | null): Pick<CaseResult, 'structure' | 'hits' | 'items' | 'hitRate'> {
  const want = structureOf(kind, expected);
  const have = got && structureOf(kind, got);
  const structure = Object.fromEntries(STRUCTURE[kind].map(k => [k, have !== null && have[k] === want[k]]));
  const hits = Object.values(structure).filter(Boolean).length;
  const items = STRUCTURE[kind].length;
  return { structure, hits, items, hitRate: hits / items };
}

/** 按需求排序目录条目（内存里派生的 full 投影再 rank，能力条目不占名额）：评测脚本不读库，用不了产品侧的 draftSearch（#827/#853 起检索在读库那一侧），
 *  用与它同一式子拼同一份消息 */
const rankedEntries = (catalog: Catalog, request: string): CatalogEntry[] =>
  rank(deriveProjection(catalog, 'full').filter(r => !r.entryId.startsWith('capability:')), catalog, request, {}, SEARCH_LIMIT).map(r => r.entry);

/** 起草用的目录（#1370）：CATALOG_INPUT 挂上检索黄金集的别名知识（ADR-0046），需求里的别名（如「PV」）才检索得到指向的字段条目、带得上业务说明——
 *  对齐产品侧 draftSearch 读租户别名的做法。不直接用 RETRIEVAL_CATALOG：它还多了近义指标、数据源与源表，会改变起草上下文 */
const DRAFT_CATALOG = buildCatalog({
  ...CATALOG_INPUT,
  knowledge: { byTarget: new Map(Object.entries(ALIASES).map(([id, aliases]) => [knowledgeKey(id), { aliases }])) },
});

/** 期望做不到的样例没有期望结构：结构项给空，items 为 0，不进命中率 */
const NO_STRUCTURE = { structure: {}, hits: 0, items: 0, hitRate: 1 };

/** 跑一个样例；期望本身不过校验、目录里没东西可用时直接抛错（黄金集写错了）。
 *  期望做不到的样例（#1210）：模型给出 unsupported 算通过，给出定义算失败（stage definition），不比结构；
 *  普通样例上模型给出 unsupported 算失败（stage unsupported，附原因），不再走定义校验 */
export async function runCase(provider: LlmProvider, c: GoldenCase): Promise<CaseResult> {
  const expectedUnsupported = c.expectedUnsupported === true;
  if (!expectedUnsupported) {
    if (!c.expected) throw new Error(`黄金样例 ${c.id} 既没有 expected 也没有标 expected_unsupported`);
    const want = DSL_KINDS[c.kind].check(stringify(c.expected), CONTEXT);
    if (!want.ok) throw new Error(`黄金样例 ${c.id} 的期望不过校验：${want.issues.map(i => i.message).join('；')}`);
  }
  const messages = definitionDraftMessages(c.kind, c.request, DRAFT_CATALOG, rankedEntries(DRAFT_CATALOG, c.request));
  if (!Array.isArray(messages)) throw new Error(`黄金样例 ${c.id} 无法起草：${messages.unavailable}`);

  const base = { id: c.id, kind: c.kind, ...(expectedUnsupported && { expectedUnsupported }) };
  const score = (got: object | null) => (expectedUnsupported ? NO_STRUCTURE : scoreStructure(c.kind, c.expected!, got));
  let out: object;
  try {
    out = await callModel<object>(provider, messages, definitionDraftSchema(c.kind));
  } catch (e) {
    if (!(e instanceof LlmError)) throw e;
    return { ...base, valid: false, ...score(null), failed: { stage: 'model', message: e.message } };
  }
  // 指标起草沿用一句话解析的输出形状（#1162）：模型答复是 spec 加三键（宽松 Schema 也放行平铺输出），照产品侧收拢进 spec
  // 再按严格 Schema 校验——不合形状算模型阶段失败（产品的 422 同归因），过了才转 YAML 打分。
  // 做不到：标签是顶层的 { unsupported }（同产品侧 dsl-definitions 的判法），指标是收拢后非空的 unsupported（spec 为空对象时是
  // 整条做不到，#1323；spec 非空时 Schema 要求它必有，见 #1210 决定，unsupported 只作说明）
  let spec: object | null = out;
  let unsupported: string[] | null = null;
  if (c.kind === 'metric') {
    const parsed = normalizeParseOutput(out as Record<string, unknown>);
    const whole = wholeUnsupported(parsed.output);
    if (whole) {
      unsupported = whole;
      spec = null;
    } else {
      const validate = validatorFor(METRIC_PARSE_SCHEMA);
      if (!validate(parsed.output)) {
        const message = `模型返回的 JSON 不符合 Schema：${schemaErrors(validate)}`;
        return { ...base, valid: false, ...score(null), failed: { stage: 'model', message } };
      }
      const output = parsed.output as { spec: object; unsupported?: string[] };
      spec = output.spec;
      if (output.unsupported?.length) unsupported = output.unsupported;
    }
  } else if ('unsupported' in out) {
    unsupported = (out as { unsupported: string[] }).unsupported;
    spec = null;
  }

  if (expectedUnsupported) {
    return unsupported
      ? { ...base, valid: true, unsupported, ...NO_STRUCTURE }
      : { ...base, valid: false, ...NO_STRUCTURE, failed: { stage: 'definition', message: '期望做不到，模型却给出了定义' } };
  }
  // 按产品实际存下的定义打分：路径首段补过实体名的（definitionOutputToYaml 内部也补）
  const completed = spec && completeDraftPaths(c.kind, spec);
  if (unsupported) {
    return { ...base, valid: false, unsupported, ...score(completed), failed: { stage: 'unsupported', message: `模型判断做不到：${unsupported.join('；')}` } };
  }
  const got = DSL_KINDS[c.kind].check(definitionOutputToYaml(c.kind, completed!), CONTEXT);
  const result = { ...base, valid: got.ok, ...score(completed) };
  return got.ok ? result : { ...result, failed: { stage: 'definition', message: `定义校验不过：${got.issues.length} 个问题`, issues: got.issues.length } };
}

/** 总体：通过率按样例数算（期望做不到的样例给出 unsupported 也算通过），命中率按结构项加权（期望做不到的样例 items 为 0，不计入） */
export function summarize(results: CaseResult[]): Summary {
  const valid = results.filter(r => r.valid).length;
  const hits = results.reduce((n, r) => n + r.hits, 0);
  const items = results.reduce((n, r) => n + r.items, 0);
  return { cases: results.length, valid, validRate: results.length ? valid / results.length : 1, hits, items, hitRate: items ? hits / items : 1 };
}

/** request.unit / timeMeaning 的可选值：取自 semantic-claims 登记表（PLAN_SCHEMA 的 claimEnum 同源） */
const claimValues = (t: 'unit' | 'time_meaning') => CLAIM_TYPES[t].values.map(v => v.value).join(' / ');

/** system 提示词：选模式规则取产品同一来源（planModeLines(role) 与 validate_plan 的说明，#1464），计划 JSON 的字段对齐 PLAN_SCHEMA 的约束，
 *  末尾带与助手同源的 memberLimits(role)（#1405），评测测的才是线上的真实输入 */
export const planSystem = (role: Role): string => [
  '你是 CRM 数据平台的分析助手：成员提一条数据分析需求，你先判断怎么回答，输出一份分析计划。只输出一个符合给定 JSON Schema 的 JSON 对象，不要输出别的文字。',
  '成员的消息里依次是语义目录的第一层分组与相关分组的组内列表、按需求搜出的目录条目、可选中条目的版本与语义哈希、需求原文。',
  `mode 只能取 ${PLAN_MODES.join(' / ')} 之一，怎么选按下面的规则与 validate_plan 的说明`,
  // 与助手 systemPrompt 同一个判断：能起草定义的角色带 PLAN_MODE_RULE（tools.ts）
  ...planModeLines(role),
  '计划 JSON 的字段（schemaVersion 恒为 1）：',
  '- selected：计划要用到的目录条目，每项 { id, version, semanticHash }——id 只能取「与需求相关的条目」里出现的，version 与 semanticHash 照抄「可选中条目」清单（实体、字段条目没有版本，不写 version）；用不上条目时给空数组。',
  `- request：成员的要求。dimensions 必填（按什么分组、汇总到什么粒度）；unit、timeMeaning、windowDays、grain 只在成员明确说了才写。unit 只能取 ${claimValues('unit')}，timeMeaning 只能取 ${claimValues('time_meaning')}；拿不准就不写 unit / timeMeaning。`,
  `- steps：计划步骤，每项 { id, action, inputs }。action 是 fetch（取 selected 条目的逐消费者结果，inputs 只能是条目）、filter（收窄人群）、aggregate（分组汇总，必带 agg，agg 只能取 ${AGGREGATE_FNS.join(' / ')} 之一，inputs 恰好一个）、compare（对比，inputs 至少两个）、answer（给出回答）之一；inputs 只能引用前面出现的步骤或 selected 里的条目。`,
  '- assumptions：你的假设，每项 { text, confirmed }，没有就空数组。',
  '- questions：要追问的问题，clarify 至少一条，其他模式空数组。',
  '- reason：mode 为 unsupported 时必填，其他模式不要写。',
  // 与助手共用：validate_plan 的工具说明（含 PLAN_EXAMPLE）与发给模型的计划结构（产品里是该工具的 inputSchema）
  `计划会交给 validate_plan 校验。${VALIDATE_PLAN_DESCRIPTION}`,
  `计划 JSON 的完整结构（JSON Schema）：${JSON.stringify(schemaForModel(PLAN_SCHEMA))}`,
  ...memberLimits(role),
].join('\n');

/** 该条目写进计划 selected 时的依据：指标 / 标签 / 模板带版本，语义哈希按当前目录现算（validatePlan 会比对） */
const selectableLine = (e: CatalogEntry) => {
  const versioned = e.kind === 'metric' || e.kind === 'tag' || e.kind === 'template';
  return `- ${e.id}（${versioned ? `第 ${e.version} 版，` : ''}semanticHash ${semanticHash(e)}）`;
};

export interface PlanCaseResult {
  id: string;
  /** 模型选的计划模式（validatePlan 解析出的最后一份 plan.mode）；模型调用失败或计划结构不合法时为 null */
  mode: PlanMode | null;
  /** 期望模式（plan-modes.ts 的标注） */
  expected: PlanMode;
  /** 最后一次校验的 status（#1464，validatePlan 的 check.status）；模型调用失败为 null，计划结构不合法时是 invalid */
  status: PlanStatus | null;
  /** #1464：期望 clarify 时判出要追问（status 是 needs_clarification）记对（与对话评测 conversation.ts 的 passed 同一判法）；
   *  否则 mode 与期望一致且没判出追问记对；解析失败为 false */
  correct: boolean;
  /** 第 1 份计划就合格（validatePlan 的 status 不是 invalid） */
  firstPass: boolean;
  /** 最后一份计划合格（含修正后合格） */
  passed: boolean;
  /** 修正回合数（不合格后再要计划的次数，最多 MAX_FIXES） */
  fixes: number;
  failed?: { stage: 'model' | 'plan'; message: string };
}

/** 「合格」：validatePlan 的 status 不是 invalid（clarify / unsupported 计划的 status 本来就不是 valid） */
const planOk = (check: PlanCheck) => check.status !== 'invalid';

/**
 * 跑一条需求的计划模式：目录按角色取可见的（查看者用 viewerView），selected 只能从 retrieve 的前 20 里选。
 * 对齐产品的 validate_plan：callModel 只要求输出是对象（对应工具的 inputCheck），结构错误交给 validatePlan 逐条报告；
 * 不合格时把 planCheckText 回给模型要一份完整计划，最多 MAX_FIXES 次、合格即停。产品里 validate_plan 不计修正次数，限次数是评测的约定。
 * 修正回合里模型调用失败就停下，按最后一份计划计。mode 取最后一份计划，计划里的问题（版本 / 口径 / 可加性）只影响合格率、不影响模式这一列。
 * #1464 起与线上同源：validatePlan 带本条检索的歧义判定（retrieve 用 judgeAmbiguity 算好的完整 Ambiguity，与线上 catalog_search 同一函数），
 * 选中没有默认指向的歧义组条目时判 needs_clarification；#1475 起把成员原话（g.request）传给 validatePlan，「点了名的口径」按原话判；
 * system 用 planSystem(role)，选模式文字与产品同一来源。
 * system 末尾带与助手同源的 memberLimits(role)（#1405）：查看者用例因此和线上一样知道「看不到数据源和源表」，不再把问源表 / 血缘的需求答成 draft_query
 */
export async function runPlanCase(provider: LlmProvider, g: GoldenEntry): Promise<PlanCaseResult> {
  const expected = expectedMode(g);
  const r = retrieve(g);
  const catalog: Catalog = g.role === 'viewer' ? viewerView(RETRIEVAL_CATALOG) : RETRIEVAL_CATALOG;
  const entries = r.top.flatMap(id => { const e = expand(catalog, id); return e ? [e] : []; });
  const user = [
    layeredContext(catalog, [], OVERVIEW_TOKENS),
    `# 与需求相关的条目\n\n${toMarkdown(entries)}`,
    `# 可选中条目的版本与语义哈希\n\n${entries.map(selectableLine).join('\n') || '无'}`,
    `# 需求\n\n${g.request}`,
  ].join('\n\n');
  const messages: LlmMessage[] = [
    { role: 'system', content: planSystem(g.role) },
    { role: 'user', content: user },
  ];
  const retrieved = new Set(r.top);

  let out: object;
  try {
    out = await callModel<object>(provider, messages, { type: 'object' });
  } catch (e) {
    if (!(e instanceof LlmError)) throw e;
    return { id: g.id, mode: null, expected, status: null, correct: false, firstPass: false, passed: false, fixes: 0, failed: { stage: 'model', message: e.message } };
  }
  let check = validatePlan(out, { catalog, retrieved, ambiguity: r.ambiguity, memberText: g.request });
  const firstPass = planOk(check);
  let fixes = 0;
  while (!planOk(check) && fixes < MAX_FIXES) {
    messages.push(
      { role: 'assistant', content: JSON.stringify(out) },
      { role: 'user', content: `validate_plan 的结果：\n${planCheckText(check)}\n请修正后重新输出完整的计划 JSON。` },
    );
    fixes++;
    try {
      out = await callModel<object>(provider, messages, { type: 'object' });
    } catch (e) {
      if (!(e instanceof LlmError)) throw e;
      break;
    }
    check = validatePlan(out, { catalog, retrieved, ambiguity: r.ambiguity, memberText: g.request });
  }
  const passed = planOk(check);
  const mode = check.plan?.mode ?? null;
  // 期望 clarify 的按 status 记对（判出要追问就对，mode 不查）；其余模式要 mode 一致且没判出追问——与对话评测 conversation.ts 的 passed 同一判法
  const correct = expected === 'clarify' ? check.status === 'needs_clarification' : mode === expected && check.status !== 'needs_clarification';
  return mode === null
    ? { id: g.id, mode: null, expected, status: check.status, correct: false, firstPass, passed, fixes, failed: { stage: 'plan', message: `计划结构不合法（${check.issues.length} 个问题）：${check.issues[0]?.message ?? ''}` } }
    : { id: g.id, mode, expected, status: check.status, correct, firstPass, passed, fixes };
}
