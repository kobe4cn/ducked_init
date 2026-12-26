// app/.server/catalog/plan.ts —— 分析计划的确定性校验（ADR-0050，#409 / #410，设计文档 9.1 / 9.2）：助手提交计划 JSON，
// 这里只吃传入的可见目录（catalogFor 已按角色裁剪：条目在目录里就等于已发布且有权限）与本次检索到的候选 id，
// 不读库、不信任 JSON 里的租户与操作者（出现也忽略）。校验分五层：结构（JSON Schema + 步骤业务检查，步骤动作是受控枚举
// PLAN_ACTIONS、每种动作有自己的输入约束）、硬性（选中条目必须来自本次检索、在目录里，版本与语义哈希和当前一致；
// excluded 只查 id 来自本次检索且不与 selected 重复，不查目录，#539）、
// 口径（reuse_result 与 draft_query 选中的指标，用户明确要求的单位 / 时间含义 / 含税 / 扣退款 / 币种与口径声明比较；
// 窗口天数只对 reuse_result 比较——draft_query 自己写 SQL，窗口按要求写即可，#1184；复用须口径完全吻合（#1471）：
// reuse_result 选中的标签比档位（要求必须是已有档位的子集，部分吻合不算吻合）、经依赖的指标比窗口天数，指标再比度量与
// 过滤，request 的 tiers / measure / filter 按成员原话填、没提就不比；校验通过的计划由代码把本轮检索到、口径不吻合的
// 同类条目补进 excluded 并附原因，不靠模型自觉）、代码判定的追问与补假设（#1438，
// 决议 #1430：ctx.ambiguity 传本轮检索的歧义分组，选中的条目落在没有生效默认指向的组里时 status 改成 needs_clarification、
// 问题换成检索给出的候选对比；成员没点名的待复核声明与按默认指向的作答各补一条未确认的假设，模型填的 confirmed 不再采用，
// clarifyNeeded 只在代码判定必须追问时为 true）、缺必备口径先问（#1615，ADR-0063：ctx.missing 传原话里没定义的词表词——
// 只有 validate_plan 工具从知识上下文传，一个词出一道固定追问、status 判 needs_clarification；存草稿、填工作台、计划卡重算
// 不传、行为不变）、可加性（aggregate 的
// sum / avg 不能作用在比率 / 平均值 / 去重计数 / 最新值这类不可加的度量上）、平台能力（DSL 只能算到统一消费者粒度）。
// 接入助手工具在 ⑮。
// 结果 status：invalid（结构或硬性不过、口径不相容）> unsupported（mode 是 unsupported）> needs_clarification
// （mode 是 clarify，或点名的口径声明未知 / 需复核，或选中条目落在没有默认指向的歧义组里，或原话里有没定义的必备口径 #1615）> valid；mode 是 clarify / unsupported
// 时计划本身合法，但对话的下一步是追问或说明做不到，所以 status 直接取这两种。「必须追问」只对成员原话点了名的口径判
// （ctx.memberText，#1475：有原话只看原话，不要求 request 字段已填；原话没点、request 却填了的待复核声明照样补未确认假设；
// 拿不到原话的调用方沿用 request 字段判），knowledge 没声明的派生 unknown（如 sum / avg 的单位）
// 不算「未声明」、不追问，mode 是 unsupported 的计划也不判追问。request 里 unit / timeMeaning / taxIncluded /
// refundDeducted / currency 写 unknown / not_applicable 不算明确要求，跳过该项比较；含税 / 扣退款 / 币种的定义声明为
// not_applicable（如订单数）视为相容。语义哈希读时现算，不写进条目、不存库（写进去会让 diffCatalog 判全部条目有改动）。
// 纯函数：同样的计划与目录每次结果相同
import { Ajv, type ValidateFunction } from 'ajv';
import { CLAIM_TYPE_ORDER, CLAIM_TYPES, claimTypeLabel, claimValueLabel, namedClaimTypes, type ClaimType } from '../../lib/semantic-claims';
import { sha256 } from '../auth';
import { stableJson } from '../knowledge/basis';
import { describeSchemaError } from '../pipeline/mapping-spec';
import { CONSUMER_ENTITY, FILTER_SCHEMA, type MetricSpec } from '../pipeline/dsl/metric-spec';
import { claimsOf, MISSING_CONCEPT_QUESTION, NAMED_METRIC_QUESTION, type Ambiguity, type AmbiguityGroup } from './ambiguity';
import type { MissingTerm } from './missing-concepts';
import { expand, type Catalog, type CatalogEntry, type MetricEntry, type TagEntry } from './index';
import { stripEntryStats } from './versions';

export type PlanMode = 'reuse_result' | 'draft_definition' | 'draft_query' | 'clarify' | 'unsupported';
export const PLAN_MODES: readonly PlanMode[] = ['reuse_result', 'draft_definition', 'draft_query', 'clarify', 'unsupported'];

/** 选中的条目：指标、标签、模板必须带 version 且与目录一致；实体、字段没有版本（带了也忽略） */
export interface SelectedRef { id: string; version?: number; semanticHash: string }

/** 用户的要求；unit / timeMeaning / taxIncluded / refundDeducted / currency 的取值限定在登记表（app/lib/semantic-claims.ts）里 */
export interface PlanRequest {
  asOf?: string;
  grain?: string;
  dimensions: string[];
  population?: string;
  unit?: (typeof CLAIM_TYPES.unit.values)[number]['value'];
  timeMeaning?: (typeof CLAIM_TYPES.time_meaning.values)[number]['value'];
  taxIncluded?: (typeof CLAIM_TYPES.tax_included.values)[number]['value'];
  refundDeducted?: (typeof CLAIM_TYPES.refund_deducted.values)[number]['value'];
  currency?: (typeof CLAIM_TYPES.currency.values)[number]['value'];
  /** 用户明确要求的窗口天数 */
  windowDays?: number;
  /** 用户明确要求的档位（标签）：必须是标签已有档位的子集才吻合（#1471） */
  tiers?: (string | number)[];
  /** 用户明确要求的度量（measureText 写法，如 sum(amount)，#1471） */
  measure?: string;
  /** 用户明确要求的过滤（指标 DSL 的 Conditions，#1471），stableJson 比较 */
  filter?: MetricSpec['filter'];
}

/** aggregate 步骤的汇总方式：计划只声明「分组汇总」这一个动作，怎么汇总集中写在 agg 上 */
export const AGGREGATE_FNS = ['sum', 'avg', 'count', 'min', 'max'] as const;
export type AggregateFn = (typeof AGGREGATE_FNS)[number];

/**
 * 步骤的动作（受控枚举，设计文档 9.1），各自的输入输出：
 * - fetch：selected 里条目的逐消费者结果——inputs ≥1，只能引用 selected 条目，不能引用步骤；
 * - filter：按标签 / 条件收窄人群——inputs ≥1（步骤或条目）；
 * - aggregate：把逐消费者的值按 request.dimensions 分组汇总（dimensions 为空就是全体汇总）——必带 agg，inputs 恰好 1 个；
 * - compare：对比几个结果——inputs ≥2；
 * - answer：给出回答——inputs ≥1（步骤或条目）
 */
export const PLAN_ACTIONS = ['fetch', 'filter', 'aggregate', 'compare', 'answer'] as const;
export type PlanAction = (typeof PLAN_ACTIONS)[number];

export interface PlanStep { id: string; action: PlanAction; inputs: string[]; agg?: AggregateFn }
export interface PlanAssumption { text: string; evidenceId?: string; confirmed: boolean }

/** 计划结构（设计文档 9.1），另加 request 的口径要求（unit 等五类）/ windowDays 与 unsupported 模式的 reason */
export interface AnalysisPlan {
  schemaVersion: 1;
  mode: PlanMode;
  selected: SelectedRef[];
  request: PlanRequest;
  steps: PlanStep[];
  assumptions: PlanAssumption[];
  questions: string[];
  /** mode 为 unsupported 时必填：平台表达不了的原因与可行的下一步 */
  reason?: string;
  /** 为何选这些条目，给成员看（计划卡「为何选」） */
  rationale?: string;
  /** 检索到但没选的口径及原因，给成员看（计划卡「排除了哪些口径」）；id 也必须来自本轮检索，但不查可见目录、版本与哈希 */
  excluded?: { id: string; reason: string }[];
}

export type PlanStatus = 'valid' | 'needs_clarification' | 'unsupported' | 'invalid';

/** 未确认假设的来源：waived 是字段组豁免（#1499）、measure 是度量限定放行（#1675）、answered 是问过的组按成员回答放行（#1513）、default 是按默认指向作答 */
type AssumedKind = 'waived' | 'measure' | 'answered' | 'default';

/** 一条问题：path 是 JSON 路径（点分隔，如 selected.0.version），entryId 是涉及的目录条目，next 是建议的下一步；
 *  kind 是问题类型，给助手按结构判断用（isHiddenIssue），不随 message 文字翻译（ADR-0060） */
export interface PlanIssue { path: string; entryId?: string; message: string; next?: string; kind?: 'hidden' }

/** 校验结果：结构合法时 plan 是原样解析回的计划（ctx.ambiguity 有值时是补过问题与假设的拷贝；validate_plan 工具一律传），否则为 null */
export interface PlanCheck {
  status: PlanStatus;
  plan: AnalysisPlan | null;
  issues: PlanIssue[];
  /** 代码判定必须追问（#1438）：选中的条目落在没有生效默认指向的歧义组里，或点名的口径在定义上未知 / 待复核。
   *  模型自己选 clarify 不算，供兜底票 #1441 区分两种 needs_clarification */
  clarifyNeeded: boolean;
  /** 问过的组放行（#1513）：被放行的组的候选 id（成员回答过、这轮计划选一排余的组）；助手循环用它把放行的组从追问候选里去掉 */
  released?: string[];
  /** 判追问的原话点名单候选指标（#1579）：词与候选——没有歧义组时助手循环用它给前端候选按钮 */
  askedNamed?: { term: string; candidates: string[] }[];
  /** 判追问的缺失必备口径（#1615）：词本身。缺失项没有候选（不生成 ChoiceGroup，kind: 'missing' 已被「说法未命中」占用） */
  askedMissing?: string[];
}

/** 语义哈希：去掉统计后的条目（stripEntryStats）稳定 JSON 的 sha256 */
export const semanticHash = (e: CatalogEntry): string => sha256(stableJson(stripEntryStats(e)));

/** 登记表里某种口径声明的全部取值 */
const claimEnum = (t: ClaimType) => CLAIM_TYPES[t].values.map(v => v.value);

/** 计划的 JSON Schema：clarify 必须有问题、unsupported 必须有原因 */
export const PLAN_SCHEMA = {
  type: 'object',
  required: ['schemaVersion', 'mode', 'selected', 'request', 'steps', 'assumptions', 'questions'],
  properties: {
    schemaVersion: { enum: [1] },
    mode: { enum: PLAN_MODES },
    selected: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'semanticHash'],
        properties: { id: { type: 'string', minLength: 1 }, version: { type: 'integer', minimum: 1 }, semanticHash: { type: 'string', minLength: 1 } },
      },
    },
    request: {
      type: 'object',
      required: ['dimensions'],
      properties: {
        asOf: { type: 'string', minLength: 1 },
        grain: { type: 'string', minLength: 1 },
        dimensions: { type: 'array', items: { type: 'string', minLength: 1 } },
        population: { type: 'string', minLength: 1 },
        unit: { enum: claimEnum('unit') },
        timeMeaning: { enum: claimEnum('time_meaning') },
        taxIncluded: { enum: claimEnum('tax_included') },
        refundDeducted: { enum: claimEnum('refund_deducted') },
        currency: { enum: claimEnum('currency') },
        windowDays: { type: 'integer', minimum: 1 },
        tiers: { type: 'array', items: { type: ['string', 'number'] } },
        measure: { type: 'string', minLength: 1 },
        filter: FILTER_SCHEMA,
      },
    },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'action', 'inputs'],
        properties: {
          id: { type: 'string', minLength: 1 },
          action: { enum: PLAN_ACTIONS },
          inputs: { type: 'array', items: { type: 'string', minLength: 1 } },
          agg: { enum: AGGREGATE_FNS },
        },
        // 每种动作的输入约束（见 PLAN_ACTIONS 的注释）；aggregate 的 agg 必带、其他动作不许带
        allOf: [
          { if: { properties: { action: { const: 'aggregate' } }, required: ['action'] }, then: { required: ['agg'], properties: { inputs: { minItems: 1, maxItems: 1 } } } },
          { if: { properties: { action: { not: { const: 'aggregate' } } }, required: ['action'] }, then: { not: { required: ['agg'] } } },
          { if: { properties: { action: { enum: ['fetch', 'filter', 'answer'] } }, required: ['action'] }, then: { properties: { inputs: { minItems: 1 } } } },
          { if: { properties: { action: { const: 'compare' } }, required: ['action'] }, then: { properties: { inputs: { minItems: 2 } } } },
        ],
      },
    },
    assumptions: {
      type: 'array',
      items: {
        type: 'object',
        required: ['text', 'confirmed'],
        properties: { text: { type: 'string', minLength: 1 }, evidenceId: { type: 'string' }, confirmed: { type: 'boolean' } },
      },
    },
    questions: { type: 'array', items: { type: 'string', minLength: 1 } },
    reason: { type: 'string', minLength: 1 },
    rationale: { type: 'string', minLength: 1 },
    excluded: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'reason'],
        properties: { id: { type: 'string', minLength: 1 }, reason: { type: 'string', minLength: 1 } },
      },
    },
  },
  allOf: [
    { if: { properties: { mode: { const: 'clarify' } }, required: ['mode'] }, then: { required: ['questions'], properties: { questions: { minItems: 1 } } } },
    { if: { properties: { mode: { const: 'unsupported' } }, required: ['mode'] }, then: { required: ['reason'] } },
  ],
} as const;

const validateSchema: ValidateFunction = new Ajv({ allErrors: true, strict: false }).compile(PLAN_SCHEMA);

const SEVERITY: Record<PlanStatus, number> = { valid: 0, needs_clarification: 1, unsupported: 2, invalid: 3 };

/** selected 与 excluded 的 id 并集：读回重新校验（计划卡、存草稿、填入工作台）把两类都当作检索过，带 excluded 的计划不会因此被判「不在本次检索结果里」 */
export const planRetrievedIds = (plan: AnalysisPlan): Set<string> =>
  new Set([...plan.selected.map(s => s.id), ...(plan.excluded ?? []).map(x => x.id)]);

/** 计划合法时对话的下一步：clarify 要追问，unsupported 说明做不到，其余模式校验过了就是 valid */
const modeStatus = (mode: PlanMode): PlanStatus => {
  if (mode === 'clarify') return 'needs_clarification';
  if (mode === 'unsupported') return 'unsupported';
  return 'valid';
};

/**
 * 口径吻合检查（#1471）：一份需求与一个目录条目逐项比较，不吻合的项列出来（path 是问题码，如 request.tiers），
 * 复用检查（reuse_result 选中的条目）与补排除列表（检索到的同类条目）共用。指标比窗口天数、度量（measureText 写法）
 * 与过滤（stableJson，条件顺序敏感）；标签比档位（要求必须是标签已有档位的子集——部分吻合不算吻合），窗口天数经
 * dependencies.metrics 展开到它引用的指标去比。request 没提的项不比较（同五类口径声明）。纯函数，不读写库
 */
export const fitIssues = (request: PlanRequest, e: MetricEntry | TagEntry, catalog: Catalog): { path: string; message: string }[] => {
  const out: { path: string; message: string }[] = [];
  if (e.kind === 'metric') {
    if (request.windowDays !== undefined) {
      const days = e.window?.days;
      if (days === undefined) out.push({ path: 'request.windowDays', message: `要求近 ${request.windowDays} 天，定义没有时间窗口` });
      else if (days !== request.windowDays) out.push({ path: 'request.windowDays', message: `要求近 ${request.windowDays} 天，定义的窗口是 ${days} 天` });
    }
    if (request.measure !== undefined && request.measure !== e.measure) {
      out.push({ path: 'request.measure', message: `要求的度量是 ${request.measure}，定义的度量是 ${e.measure}` });
    }
    if (request.filter !== undefined && stableJson(request.filter) !== stableJson(e.filter ?? null)) {
      out.push({ path: 'request.filter', message: `要求的过滤是 ${stableJson(request.filter)}，定义的过滤${e.filter ? `是 ${stableJson(e.filter)}` : '为空'}` });
    }
  } else {
    if (request.tiers !== undefined) {
      const missing = request.tiers.filter(t => !e.values.includes(t));
      if (missing.length) out.push({
        path: 'request.tiers',
        message: `要求 ${request.tiers.length} 档（${request.tiers.join('、')}），标签只有 ${e.values.join('、')}`,
      });
    }
    if (request.windowDays !== undefined) {
      const windows = [...new Set(e.dependencies.metrics.flatMap(id => {
        const m = expand(catalog, id);
        return m?.kind === 'metric' && m.window ? [m.window.days] : [];
      }))];
      if (!windows.length) out.push({ path: 'request.windowDays', message: `要求近 ${request.windowDays} 天，标签依赖的指标都没有时间窗口` });
      else if (windows.some(d => d !== request.windowDays)) out.push({ path: 'request.windowDays', message: `要求近 ${request.windowDays} 天，标签依赖的指标窗口是 ${windows.join(' / ')} 天` });
    }
  }
  return out;
};

/**
 * 校验一份分析计划。结构不合法时 plan 为 null；结构合法时原样解析回 plan（ctx.ambiguity 有值时问题与假设由代码补齐，#1438），
 * 硬性与口径的问题（若有）照样列出，status 取最严重的。
 * ctx.ambiguity 是本轮 catalog_search 判好的歧义分组（judgeAmbiguity 的完整结果）：纯函数不读库，歧义只能从参数传进来；
 * 传了（validate_plan 工具一律传，本轮没搜索时传空的判定）就补待复核与默认指向的假设、模型假设改为未确认；
 * 不传（存草稿、填工作台的重新校验）时问题与假设原样返回，行为与 #1438 之前一致。
 * ctx.memberText 是成员本轮的原话（#1475）：「点了名的口径」用它判（namedClaimTypes）。助手对话轮经 ToolCtx.memberText
 * 把原话带给 validate_plan 与存草稿、填工作台的重新校验（#1476）；不传的只剩计划卡（plan-card.ts 读时重算，拿不到原话）与
 * 外部 MCP 调用，沿用 request 字段判。有原话时点名不看 request 字段：原话点了、request 没填，待复核 / 未知声明照样追问；
 * 原话没点、request 却填了，待复核声明补未确认假设。两处都只改「必须追问」的判定，口径相容性照旧只在 request 字段写了具体值时比较
 * status 收口（#1501）：valid 且输出计划的 questions 非空一律收成 needs_clarification——计划卡 / 存草稿 / 填工作台的
 * 不带歧义的重算（拿不到本轮的歧义分组）靠存下的问题保持追问，不再出现「status valid 但带追问问题」的卡片。
 * ctx.answered 是上一份计划问过的组的候选 id（#1513）：成员回答追问后助手循环带上它，上一轮问过的组这一轮选一排余
 * 就放行（不再 needs_clarification，补「按成员回答的 … 理解『…』」的未确认假设，输出计划里去掉照抄的组问题）
 * ctx.missing 是原话里缺的必备口径（#1615，ADR-0063）：词表词在目录里没人定义、成员也没给数字条件时必须先问，不自己编口径。
 * 只有 validate_plan 工具传（从知识上下文的 missing 取，'undefined' 与 'budget' 两种 reason 都要问）；存草稿、填工作台、
 * 计划卡重算与评测脚本都不传，行为不变。问题由代码出（MISSING_CONCEPT_QUESTION 的固定文字，一个词一道，模型自己写的问题被替换掉），
 * mode 是 unsupported 的计划在说明做不到，不追问
 */
export function validatePlan(input: unknown, ctx: {
  catalog: Catalog;
  retrieved: ReadonlySet<string>;
  ambiguity?: Ambiguity;
  /** 成员本轮的原话：判「点了名的口径」用，只影响「必须追问」（#1475） */
  memberText?: string;
  /** 上一轮问过的组的候选 id（#1513）：组的 candidates 与它有交集即视为问过，问过的组选一排余放行（补「按成员回答的 …」假设） */
  answered?: string[];
  /** 原话里缺的必备口径（#1615）：validate_plan 工具从知识上下文传（已去掉成员回答过的词），其余调用方不传、行为不变 */
  missing?: MissingTerm[];
}): PlanCheck {
  const issues: PlanIssue[] = [];
  if (!validateSchema(input)) {
    const seen = new Set<string>();
    for (const e of validateSchema.errors ?? []) {
      const d = describeSchemaError(e);
      if (!d) continue;
      const issue = { path: d.path.join('.'), message: d.message };
      if (seen.has(`${issue.path}\n${issue.message}`)) continue;
      seen.add(`${issue.path}\n${issue.message}`);
      issues.push(issue);
    }
    return { status: 'invalid', plan: null, issues, clarifyNeeded: false };
  }
  const plan = input as AnalysisPlan;

  // 步骤业务检查：id 不重复；inputs 只能引用前面出现的步骤或 selected 里的条目——引用自己或后面的步骤就是成环
  const entryIds = new Set(plan.selected.map(s => s.id));
  const stepAt = new Map<string, number>();
  const structural = (path: string, message: string) => issues.push({ path, message });
  for (const [i, step] of plan.steps.entries()) {
    if (stepAt.has(step.id)) structural(`steps.${i}.id`, `步骤 id 重复：${step.id} 已在第 ${stepAt.get(step.id)} 步出现过`);
    else stepAt.set(step.id, i);
  }
  for (const [i, step] of plan.steps.entries()) {
    for (const [j, dep] of step.inputs.entries()) {
      const at = stepAt.get(dep);
      if (at === undefined && !entryIds.has(dep)) structural(`steps.${i}.inputs.${j}`, `inputs 引用了不存在的步骤或条目：${dep}`);
      else if (at !== undefined && at >= i) {
        structural(`steps.${i}.inputs.${j}`, at === i
          ? `inputs 不能引用步骤自己（${dep}），会成环`
          : `inputs 引用了第 ${at} 步才定义的步骤 ${dep}，会成环；只能引用前面出现的步骤或 selected 里的条目`);
      } else if (step.action === 'fetch' && at !== undefined) {
        structural(`steps.${i}.inputs.${j}`, `fetch 只能引用 selected 里的条目，${dep} 是步骤`);
      }
    }
  }
  if (issues.length) return { status: 'invalid', plan: null, issues, clarifyNeeded: false };

  // 硬性检查：引用的条目必须来自本轮的平台候选 / 工具检索，或对话里最近一份计划（ADR-0062 修订 ADR-0050），且在可见目录里，版本与语义哈希与当前一致
  const KIND_LABEL: Record<string, string> = { metric: '指标', tag: '标签', template: '模板', concept: '业务概念' };
  let status = modeStatus(plan.mode);
  const raise = (s: PlanStatus) => { if (SEVERITY[s] > SEVERITY[status]) status = s; };
  for (const [i, s] of plan.selected.entries()) {
    const e = expand(ctx.catalog, s.id);
    if (!ctx.retrieved.has(s.id)) {
      issues.push({ path: `selected.${i}.id`, entryId: s.id, message: '选中的条目不在本次检索结果里' });
      raise('invalid');
    }
    if (!e) {
      issues.push({ path: `selected.${i}.id`, entryId: s.id, message: '选中的条目不在可见目录里（无权限、未发布或已停用）', kind: 'hidden' });
      raise('invalid');
      continue;
    }
    // 业务概念不是可计算的度量（ADR-0063）：指出该改选它关联的哪些指标 / 标签（related 已按读者可见目录裁过），
    // 没有关联的就提示先起草成指标或标签；不挡后面的哈希检查（概念有 semanticHash）
    if (e.kind === 'concept') {
      const computable = e.related
        .filter(r => r.id.startsWith('metric:') || r.id.startsWith('tag:'))
        .map(r => `${KIND_LABEL[r.id.split(':')[0]!]} ${r.name}（${r.id}）`)
        .join('、');
      issues.push(computable
        ? { path: `selected.${i}.id`, entryId: s.id, message: `「${e.name}」是业务概念，不能当作度量计算；请改选它关联的${computable}` }
        : {
          path: `selected.${i}.id`, entryId: s.id,
          message: `「${e.name}」是业务概念，还没有关联的指标或标签，不能计算`,
          next: `先用 draft_definition 把「${e.name}」做成指标或标签，再改选那个定义计算`,
        });
      raise('invalid');
    }
    if (e.kind === 'metric' || e.kind === 'tag' || e.kind === 'template') {
      if (s.version === undefined) {
        issues.push({ path: `selected.${i}.version`, entryId: s.id, message: `${KIND_LABEL[e.kind]}必须带 version` });
        raise('invalid');
      } else if (s.version !== e.version) {
        issues.push({ path: `selected.${i}.version`, entryId: s.id, message: `版本不一致：计划里是 v${s.version}，目录里是 v${e.version}` });
        raise('invalid');
      }
    }
    if (s.semanticHash !== semanticHash(e)) {
      issues.push({ path: `selected.${i}.semanticHash`, entryId: s.id, message: '语义哈希与当前目录不一致（条目内容变了）' });
      raise('invalid');
    }
  }

  // excluded（#539）只是说明检索到但没选的口径：只查 id 来自平台候选 / 本轮工具检索 / 最近一份计划（同 selected 的三个来源，ADR-0062）、不与 selected 重复；不查可见目录、版本与哈希，
  // id 也不进 entryIds——步骤 inputs 不能引用被排除的条目（上面的结构检查只认 selected）
  for (const [i, x] of plan.excluded?.entries() ?? []) {
    if (!ctx.retrieved.has(x.id)) {
      issues.push({ path: `excluded.${i}.id`, entryId: x.id, message: '排除的条目不在本次检索结果里' });
      raise('invalid');
    }
    if (entryIds.has(x.id)) {
      issues.push({ path: `excluded.${i}.id`, entryId: x.id, message: '同一条目不能既选中又排除' });
      raise('invalid');
    }
  }

  // 口径检查：reuse_result 与 draft_query 选中的指标比较五类口径声明（draft_query 以指标为口径依据写 SQL，照抄就带错，
  // #1184），窗口天数只对 reuse_result；request 没提的口径不检查
  const NEXT_DRAFT = '改选口径匹配的定义，或改为 draft_definition 起草新定义';
  const REQUEST_FIELD = {
    unit: 'unit',
    time_meaning: 'timeMeaning',
    tax_included: 'taxIncluded',
    refund_deducted: 'refundDeducted',
    currency: 'currency',
  } as const satisfies Record<ClaimType, keyof PlanRequest>;
  // 代码补的假设（#1438）：成员没点名的待复核声明与按默认指向的作答，都往计划卡上加未确认的假设
  const assumptions: PlanAssumption[] = [];
  let clarifyNeeded = false;
  // 原话点了名的口径（#1475）：有原话按原话判，不看 request 字段；没原话沿用 request 字段
  const namedInText = ctx.memberText === undefined ? undefined : namedClaimTypes(ctx.memberText);
  const checkClaim = (type: ClaimType, e: MetricEntry) => {
    const asked = plan.request[REQUEST_FIELD[type]];
    // 没原话时 request 写 not_applicable 整项跳过（#1475 之前的行为，不补假设）
    if (!namedInText && asked === 'not_applicable') return;
    const concrete = asked !== undefined && asked !== 'unknown' && asked !== 'not_applicable';
    const named = namedInText ? namedInText.has(type) : concrete;
    const member = e.knowledge?.claims?.find(c => c.type === type);
    if (!named) {
      // 成员没点名的口径，定义上的声明待复核时不追问（#1438）：照常复用 / 起草，计划卡补一条未确认的假设。
      // 有原话时「原话没点、request 却填了」也算没点名，同样补假设
      if (member?.needsReview) {
        assumptions.push({
          text: member.previous ? `${claimTypeLabel(type)}待复核，原为『${claimValueLabel(type, member.previous)}』` : `${claimTypeLabel(type)}待复核，依据已变`,
          confirmed: false,
        });
      }
    }
    const label = claimTypeLabel(type);
    const declared = claimsOf(e).get(type) ?? 'unknown';
    // 含税 / 扣退款 / 币种对这个指标不适用（如订单数）时，任何要求都相容；unit / time_meaning 维持「不相等就不合」
    if (declared === 'not_applicable' && type !== 'unit' && type !== 'time_meaning') return;
    if (declared === 'unknown') {
      // 点名的口径在定义上未知 / 待复核才追问（#1438 决议第 1 条 b；点名 #1475 起按成员原话判，没原话沿用 request 字段）：
      // knowledge 没声明的派生 unknown（如 sum / avg 的单位）不算「未声明」，追问也补不出声明，不追问、不列问题
      if (!named || !member) return;
      let why: string;
      if (member.needsReview) why = member.previous ? `需复核（原为「${claimValueLabel(type, member.previous)}」，依据已变）` : '需复核（依据已变）';
      else why = '成员声明为未知';
      issues.push({ path: `request.${REQUEST_FIELD[type]}`, entryId: e.id, message: `定义的「${label}」口径未知：${why}`, next: `先追问成员确认${label}口径` });
      // clarifyNeeded 记下来给兜底票用（#1441 靠它区分「必须追问」与模型自己选的 clarify）
      clarifyNeeded = true;
      raise('needs_clarification');
      return;
    }
    // 相容性只在 request 写了具体值时比较（#1470 代拍板第 2 条），与点没点名无关
    if (!concrete) return;
    if (declared !== asked) {
      issues.push({
        path: `request.${REQUEST_FIELD[type]}`,
        entryId: e.id,
        message: `${label}口径不相容：要求「${claimValueLabel(type, asked)}」，定义声明「${claimValueLabel(type, declared)}」`,
        next: NEXT_DRAFT,
      });
      raise('invalid');
    }
  };
  if (plan.mode === 'reuse_result' || plan.mode === 'draft_query') {
    for (const s of plan.selected) {
      const e = expand(ctx.catalog, s.id);
      if (e?.kind === 'metric') {
        for (const type of CLAIM_TYPE_ORDER) checkClaim(type, e);
      }
      // 复用须口径完全吻合（#1471）：标签比档位、指标比窗口 / 度量 / 过滤，抽成 fitIssues 与补排除列表共用；
      // draft_query 自己写 SQL（#1184），只查五类口径声明，不比这四项
      if (plan.mode === 'reuse_result' && (e?.kind === 'metric' || e?.kind === 'tag')) {
        for (const { path, message } of fitIssues(plan.request, e, ctx.catalog)) {
          issues.push({ path, entryId: e.id, message, next: NEXT_DRAFT });
          raise('invalid');
        }
      }
    }
  }

  // 代码判定的追问与补假设（#1438，决议 #1430）：只看选中条目所在的组。组能进 ambiguity.groups 就说明它的默认指向没生效
  // （judgeAmbiguity 里有默认的组不进 groups、记进 defaults），选中的条目落在里面时计划改成追问：status 提到
  // needs_clarification（有更严重的问题仍取更严重的），问题换成检索给出的候选对比，不用模型自己写的问题；检索里其他
  // 没用到的歧义词不算。默认指向的组不追问，计划按默认条目作答（selected 里有 defaults 里的条目）时补一条「按默认口径 …」的假设。
  // 字段组豁免（#1499，ADR-0047 修订）：组内全是字段、只差粒度、原话没点实体时点名排除用不上，成员已显式排除组内其余
  // 候选、按选中的字段起草新定义（draft_definition）就不追问，补一条未确认假设；度量限定这一支（选中字段与度量同实体，
  // #1675）在普通查询（draft_query）下也生效（#1685——「各渠道的大单金额」金额就在订单上，渠道显然指订单渠道），「其余
  // 候选全排除」那支仍只限 draft_definition；指标组与标签组照旧追问（口径不同的同名指标必须先问，#1430 / ADR-0047），
  // 豁免条件里不放宽「组内全是字段」以外的类型。
  // 问过的组放行（#1513）：成员回答过上一轮的追问（文字回答，或点候选按钮）后，下一轮对这个组选一排余（组内只选一条、
  // 其余候选全在 selected 或 excluded）就不再追问，补「按成员回答的 … 理解『…』」的未确认假设；没问过的组、选多条或
  // 没排除干净的照旧追问。问过与否由 ctx.answered（上一份计划问过的组的候选 id）与组候选的交集判定，不限 mode 与种类。
  // 原始字段绕过指标组（#1566，ADR-0047 修订）：模型不选指标候选、用原始字段自己拼也能绕开上面的「选中条目所在的组」，
  // 指标组的词出现在原话里、没选组内任何候选、也没问过时照样判追问（问题仍用检索给的候选对比）；字段组与标签组不变
  // 原话点名单候选指标（#1579，ADR-0047 修订）：GMV 这类词只挂一条指标时组判不成（单成员组被丢掉），#1566 没有组可查——
  // 原话点了指标词（named，单候选也算）、并同时点到口径声明类型（namedInText，如「不扣退款」）、计划只用原始字段（没选任何指标，
  // 选了指标时口径疑问交给规则 b，避免两条规则同时追问）、没选这个词的任何候选、也没问过（answered 为空）时也判追问，
  // 问题用 NAMED_METRIC_QUESTION 生成
  const picked = new Set(plan.selected.map(s => s.id));
  const excludedIds = new Set(plan.excluded?.map(x => x.id) ?? []);
  /** 字段组豁免（#1499）：满足豁免时返回组里选中的那条候选，没豁免返回 undefined。mode 不再一刀切：「其余候选全排除」那支
   *  仍只限 draft_definition，度量限定那支（#1675）在 draft_definition 与 draft_query 下都生效（#1685）。其余条件（组内全是
   *  字段、组内只选一条）不放宽。度量限定：组内没选也没排除的候选都在别的实体上（计划里没有任何已选条目落在它的实体上）、
   *  选中那条的实体上还有另一条已选字段（度量就在这个实体上，pl2 的 order.channel 与 order.amount）时，度量所在实体已经
   *  限定了这些候选的粒度，当作已排除（#1675——「天猫渠道」与消费金额连在一起，指的是订单渠道，成组的 touch / consent
   *  渠道不用逐条排除也不再追问；放行的组照 #1499 补未确认假设，自动排除的候选进输出计划的 excluded） */
  const waivedFieldPick = (g: AmbiguityGroup): string | undefined => {
    if (!g.candidates.every(id => expand(ctx.catalog, id)?.kind === 'field')) return undefined;
    const pickedInGroup = g.candidates.filter(id => picked.has(id));
    if (pickedInGroup.length !== 1) return undefined;
    if (plan.mode === 'draft_definition' && g.candidates.every(id => picked.has(id) || excludedIds.has(id))) return pickedInGroup[0];
    if (plan.mode !== 'draft_definition' && plan.mode !== 'draft_query') return undefined;
    const pickId = pickedInGroup[0]!;
    const pickEntry = expand(ctx.catalog, pickId);
    if (pickEntry?.kind !== 'field') return undefined;
    // 字段所在的实体（实体条目 id，如 entity:order）；不是字段返回 undefined——实体条目不算「同实体的另一条已选字段」
    const fieldEntity = (id: string): string | undefined => {
      const e = expand(ctx.catalog, id);
      return e?.kind === 'field' ? e.entity : undefined;
    };
    // 选中那条的实体上得还有另一条已选字段：只有它自己落在这个实体上时，粒度并没有被度量钉住
    if (!plan.selected.some(s => s.id !== pickId && fieldEntity(s.id) === pickEntry.entity)) return undefined;
    // 已选条目所在的实体：实体条目按自己的 id（entity:touch）算，字段按它的 entity，和候选字段的 entity 同一格式
    const selectedEntity = (id: string): string | undefined => {
      const e = expand(ctx.catalog, id);
      return e?.kind === 'entity' ? e.id : e?.kind === 'field' ? e.entity : undefined;
    };
    // 没选也没排除的候选，其实体不在计划任何其他已选条目（字段或实体条目）上，才当作已排除（别的实体上有已选条目时照旧追问）
    return g.candidates.filter(id => !picked.has(id) && !excludedIds.has(id))
      .every(id => {
        const entity = fieldEntity(id);
        return entity === undefined || !plan.selected.some(s => s.id !== pickId && selectedEntity(s.id) === entity);
      }) ? pickId : undefined;
  };
  /** 问过的组放行（#1513）：ctx.answered 与组候选有交集（上一轮问过）、组内恰好选一条、其余候选全在 picked 或 excluded 时放行，
   *  返回选中的那条候选；不限 mode、不限字段 / 指标（与 #1499 的字段组豁免互不影响） */
  const answeredPick = (g: AmbiguityGroup): string | undefined => {
    if (!ctx.answered?.some(id => g.candidates.includes(id))) return undefined;
    const pickedInGroup = g.candidates.filter(id => picked.has(id));
    if (pickedInGroup.length !== 1) return undefined;
    return g.candidates.every(id => picked.has(id) || excludedIds.has(id)) ? pickedInGroup[0] : undefined;
  };
  /** 原始字段绕过指标组（#1566）：组的词出现在成员原话里（judgeAmbiguity 本来就只按原话里出现的词成组）、组内全是指标、
   *  计划没选组内任何候选（用 field:order.amount 等原始字段自己拼）、也没问过（answered 与组候选无交集，与 #1513 的判法一致）。
   *  词的命中用 includes（不导出 ambiguity.ts 的最长匹配 named，代拍板评论）；字段组与标签组不适用（字段组豁免 #1499 照旧） */
  const bypassedMetricGroup = (g: AmbiguityGroup): boolean =>
    ctx.memberText !== undefined
    && ctx.memberText.toLowerCase().includes(g.term.toLowerCase())
    && g.candidates.every(id => expand(ctx.catalog, id)?.kind === 'metric')
    && !g.candidates.some(id => picked.has(id))
    && !ctx.answered?.some(id => g.candidates.includes(id));
  const askedGroups = (ctx.ambiguity?.groups ?? []).filter(g =>
    (g.candidates.some(id => picked.has(id)) && waivedFieldPick(g) === undefined && answeredPick(g) === undefined)
    || bypassedMetricGroup(g));
  /** 原话点名单候选指标（#1579）：条件全成立才算——有原话（namedInText 非 undefined 即 memberText 非 undefined）且原话点到
   *  口径声明类型、计划没选任何指标（只用原始字段）、这个词的候选一个都没选也没排除、本轮没问过（answered 为空——上一轮带
   *  问题的计划被成员回答过就不再问，否则成员答「按原始字段」后下一轮计划仍只有字段，会无限追问） */
  const bypassedNamedMetric = (n: { term: string; candidates: string[] }): boolean =>
    namedInText !== undefined && namedInText.size > 0
    && !plan.selected.some(s => expand(ctx.catalog, s.id)?.kind === 'metric')
    && !n.candidates.some(id => picked.has(id) || excludedIds.has(id))
    && !ctx.answered?.length;
  const askedNamed = (ctx.ambiguity?.named ?? []).filter(bypassedNamedMetric);
  // 问题文本（#1579）：候选 id 去掉 metric: 前缀用「、」连接，例：按GMV（gross_revenue_30d）算，还是按原始字段另算？
  const namedQuestions = askedNamed.map(n =>
    NAMED_METRIC_QUESTION.replace('{term}', n.term).replace('{names}', n.candidates.map(id => id.replace(/^metric:/, '')).join('、')));
  // 缺必备口径先问（#1615）：原话里有词表词、放进上下文的条目与业务说明里都没有定义（missing 由 validate_plan 从知识上下文传，
  // 成员已经回答过的词工具侧已去掉）。口径缺失由代码判定，不靠模型自觉——宁可先问也不自己编口径；'undefined' 与 'budget'
  // 两种 reason 都要问（budget 是定义它的条目在多跳里因预算整条舍弃，成员没给数字条件时同样算缺）。mode 是 unsupported 的计划
  // 在说明做不到，不追问（与歧义组同一收口）；问题用 MISSING_CONCEPT_QUESTION 的固定文字，一个词一道，不由模型改写
  const askedMissingTerms = plan.mode === 'unsupported' ? [] : [...new Set((ctx.missing ?? []).map(m => m.term))];
  const missingQuestions = askedMissingTerms.map(t => MISSING_CONCEPT_QUESTION.replaceAll('{term}', t));
  if (askedMissingTerms.length) {
    clarifyNeeded = true;
    raise('needs_clarification');
  }
  // mode 是 unsupported 的计划在说明做不到，不再把选中条目落在歧义组里当成要追问（#1475）；clarify 模式照旧
  if ((askedGroups.length || askedNamed.length) && plan.mode !== 'unsupported') {
    clarifyNeeded = true;
    raise('needs_clarification');
  }
  // 先补字段组豁免与问过组放行的假设（同一组两个字段只取其一：豁免优先，不再重复补「按成员回答的」），再补按默认口径作答的假设；
  // 三种共用一个句式，只差「默认口径 / 成员回答的」几个字（前两种的文案与现状逐字一致，已有用例断言）。
  // 豁免组里靠度量限定放行的（组内还有没选没排除的候选，#1675）记成 measure，文案带上实体：按 <实体> 的 <字段> 理解
  const assumed: { term: string; entryId: string; kind: AssumedKind }[] = [
    ...(ctx.ambiguity?.groups ?? []).flatMap((g): typeof assumed => {
      const waived = waivedFieldPick(g);
      if (waived !== undefined) {
        return [{ term: g.term, entryId: waived, kind: g.candidates.every(id => picked.has(id) || excludedIds.has(id)) ? 'waived' : 'measure' }];
      }
      const answered = answeredPick(g);
      return answered === undefined ? [] : [{ term: g.term, entryId: answered, kind: 'answered' }];
    }),
    ...(ctx.ambiguity?.defaults ?? []).filter(d => picked.has(d.entryId)).map(d => ({ ...d, kind: 'default' as const })),
  ];
  // 句式里只差「默认口径 / 成员回答的」几个字（waived 与 measure 为空串，waived 与 #1499 落地时的文案逐字一致）
  const ASSUMED_LABEL: Record<AssumedKind, string> = { waived: '', measure: '', answered: '成员回答的', default: '默认口径' };
  const assumedName = (entryId: string, kind: AssumedKind): string => {
    const e = expand(ctx.catalog, entryId);
    if (kind === 'measure' && e?.kind === 'field') return `${expand(ctx.catalog, e.entity)?.name ?? e.entity} 的 ${e.name}`;
    return e?.name ?? entryId;
  };
  for (const { term, entryId, kind } of assumed) {
    assumptions.push({ text: `按${ASSUMED_LABEL[kind]} ${assumedName(entryId, kind)} 理解『${term}』`, confirmed: false });
  }

  // 可加性检查（ADR-0050）：比率、平均值、去重计数、最新 / 最早值不能在分组上直接求和或平均（平均值也不能再平均，#1503）——
  // 沿 inputs 追到 selected 条目（传递闭包；结构检查已保证只引用前面的步骤或条目，天然无环），度量前缀（measureText 的 agg(…)）不可加就报。
  // dimensions 为空（对全体汇总）同样算，所有 mode 都查。latest / earliest 文案相同，合写一行是给 avg 腾行数（i18n 棘轮只减不增，ADR-0060）。
  // cant 是「不能」后面接的短语：只有平均值给（不是「在分组上」的问题，是压根不能直接求和 / 再平均，#1503），缺省按 agg 取「在分组上求和 / 求平均」
  const NON_ADDITIVE: Record<string, { label: string; cant?: string; remedy: string }> = {
    ratio: { label: '比率', remedy: '要分别汇总分子与分母再相除，改用 draft_query' },
    count_distinct: { label: '去重计数', remedy: '要在分组上重新去重，改用 draft_query' },
    latest: { label: '最新值', remedy: '要改用 min / max，或改用 draft_query' }, earliest: { label: '最早值', remedy: '要改用 min / max，或改用 draft_query' },
    avg: { label: '平均值', cant: '直接求和 / 再平均', remedy: '要分别汇总分子（总额）与分母（笔数）再相除，改用 draft_query' },
  };
  /** 从步骤或条目出发沿 inputs 可达的 selected 条目（seen 只作兜底，结构检查已保证无环） */
  const reachedEntries = (id: string, seen: Set<string> = new Set()): string[] => {
    if (seen.has(id)) return [];
    seen.add(id);
    const at = stepAt.get(id);
    return at === undefined ? [id] : plan.steps[at]!.inputs.flatMap(dep => reachedEntries(dep, seen));
  };
  for (const [i, step] of plan.steps.entries()) {
    if (step.action !== 'aggregate' || (step.agg !== 'sum' && step.agg !== 'avg')) continue;
    const bad = new Map<string, { kind: string; measure: string }>();
    for (const dep of step.inputs) {
      for (const id of reachedEntries(dep)) {
        if (bad.has(id)) continue;
        const e = expand(ctx.catalog, id);
        if (e?.kind !== 'metric') continue;
        const kind = /^(\w+)\(/.exec(e.measure)?.[1];
        if (kind && NON_ADDITIVE[kind]) bad.set(id, { kind, measure: e.measure });
      }
    }
    for (const [id, { kind, measure }] of bad) {
      const na = NON_ADDITIVE[kind]!;
      issues.push({
        path: `steps.${i}.agg`,
        entryId: id,
        message: `${na.label}不能${na.cant ?? (step.agg === 'sum' ? '在分组上求和' : '在分组上求平均')}（${id} 的度量是 ${measure}）：${na.remedy}`,
      });
      raise('invalid');
    }
  }

  // 平台能力检查（ADR-0050）：DSL 只能算到统一消费者粒度，消费者以外的粒度只能走 draft_query 起草工作台 SQL。
  // 只看 request.grain——consumer.city 这类消费者属性维度是 DSL 支持的，不算换粒度；clarify / unsupported 模式的计划本身就是在追问或说明做不到，不查
  if ((plan.mode === 'reuse_result' || plan.mode === 'draft_definition')
    && plan.request.grain !== undefined && plan.request.grain !== CONSUMER_ENTITY) {
    issues.push({
      path: 'request.grain',
      message: `DSL 只能算到统一消费者粒度，算不了「${plan.request.grain}」粒度`,
      next: '改用 draft_query 起草工作台 SQL，按这个粒度汇总',
    });
    raise('unsupported');
  }

  // 「已确认」由代码判定（#1438，决议第 5 条）：成员原话里点名的口径（request 里该项不是 unknown）才算已确认。代码补的两类
  // 假设都不满足（待复核的口径成员没点名、默认指向没有对应的口径项），模型自己写的假设的 confirmed 也不再采用，一律未确认。
  // 问题与假设改在拷贝上（计划卡读的是 validate_plan 带走的 plan，传入对象不动）；status 不是 needs_clarification 时不换问题。
  // 不传 ambiguity 的两处调用（存草稿 tools.ts、填工作台 tools.ts）拿到的 plan 与原来完全一致（评测 score.ts 自 #1464 起带本轮歧义判定）
  // 校验通过的计划由代码补排除列表（#1471 验收 2）：本轮检索到、被判「不吻合」的同主题条目写进 excluded 并附原因，不靠模型
  // 自觉。「同主题」的判定就是「本轮检索到且同种类」，不另建分组；目标种类 reuse_result 取选中条目，draft_definition 填了
  // tiers 或原话含「标签」按标签、否则按指标，其余模式不补。候选按检索排名（retrieved 的插入顺序）取，fitIssues 非空才补、
  // reason 用第一条 message，最多 3 条免得计划卡被检索结果淹没。只在传了 ambiguity（validate_plan 工具一律传）且 status 是
  // valid 时补：存草稿、填工作台、计划卡的重校验不传 ambiguity、原样返回，不会重复补（planRetrievedIds 把补进的 id 也当检索过）
  const excludedKind = (): 'metric' | 'tag' | undefined => {
    if (plan.mode === 'reuse_result') {
      for (const s of plan.selected) {
        const e = expand(ctx.catalog, s.id);
        if (e?.kind === 'metric' || e?.kind === 'tag') return e.kind;
      }
      return undefined;
    }
    if (plan.mode === 'draft_definition') return plan.request.tiers !== undefined || ctx.memberText?.includes('标签') ? 'tag' : 'metric';
    return undefined;
  };
  const targetKind = excludedKind();
  const supplemented: { id: string; reason: string }[] = [];
  if (ctx.ambiguity !== undefined && status === 'valid' && targetKind !== undefined) {
    const already = new Set([...picked, ...(plan.excluded ?? []).map(x => x.id)]);
    for (const id of ctx.retrieved) {
      if (supplemented.length >= 3) break;
      if (already.has(id)) continue;
      const e = expand(ctx.catalog, id);
      if (e?.kind !== targetKind) continue;
      const fit = fitIssues(plan.request, e, ctx.catalog);
      if (fit.length) supplemented.push({ id, reason: fit[0]!.message });
    }
  }
  // 度量限定放行的组（#1675）把没选也没排除的候选自动补进 excluded（挂在 supplemented 旁边，同一个 {id, reason} 形状）：
  // 原因说明是度量所在实体钉住了粒度，不是模型排除的
  const measureExcluded: { id: string; reason: string }[] = (ctx.ambiguity?.groups ?? []).flatMap(g => {
    const pick = waivedFieldPick(g);
    const rest = g.candidates.filter(id => !picked.has(id) && !excludedIds.has(id));
    if (pick === undefined || rest.length === 0) return [];
    const fe = expand(ctx.catalog, pick);
    if (fe?.kind !== 'field') return [];
    const entName = expand(ctx.catalog, fe.entity)?.name ?? fe.entity;
    return rest.map(id => ({ id, reason: `度量在 ${entName} 上，按 ${entName} 的 ${fe.name} 理解` }));
  });
  // 放行的组（#1513）不再出现在输出计划的问题里：模型照抄上一轮的组问题时逐字去掉，否则下面 #1501 的收口会把刚放行的计划
  // 再判成 needs_clarification；模型自己写的别的问题保留、照旧被收口。released 带出被放行的组的候选 id，助手循环据此把
  // 放行的组从追问候选（choices）里去掉
  const released = (ctx.ambiguity?.groups ?? []).flatMap(g => (answeredPick(g) === undefined ? [] : g.candidates));
  const answeredQuestions = new Set((ctx.ambiguity?.groups ?? []).flatMap(g => (answeredPick(g) === undefined ? [] : g.questions)));
  // 输出计划（#1615）：不传 ambiguity 也不传 missing 时（存草稿、填工作台、计划卡重算，#1476 / #1501）原样返回；
  // 缺失追问的问题与组 / 点名的问题合在一起（缺失的在前），模型自己写的问题被替换掉——追问的词与固定文字都由代码定
  const planOut = ctx.ambiguity === undefined && !askedMissingTerms.length ? plan : {
    ...plan,
    questions: status === 'needs_clarification' && (askedGroups.length || askedNamed.length || askedMissingTerms.length)
      ? [...missingQuestions, ...askedGroups.flatMap(g => g.questions), ...namedQuestions]
      : plan.questions.filter(q => !answeredQuestions.has(q)),
    assumptions: [...plan.assumptions.map(a => a.confirmed ? { ...a, confirmed: false } : a), ...assumptions],
    ...(supplemented.length || measureExcluded.length ? { excluded: [...(plan.excluded ?? []), ...supplemented, ...measureExcluded] } : {}),
  };
  // 收口（#1501）：计划里带着没答的问题就不算可执行——status 判成 valid 而输出计划的 questions 非空时一律收成
  // needs_clarification。计划卡读时的重算（plan-card.ts）不传 ambiguity，规则 (a) 看不到歧义组，靠这一条兜住存下来的
  // 问题；clarifyNeeded 不动（它是「代码判定必须追问」的信号，模型自写的问题不算，#1441 的兜底票靠它区分）
  if (status === 'valid' && planOut.questions.length > 0) raise('needs_clarification');
  return {
    status, plan: planOut, issues, clarifyNeeded,
    ...(released.length ? { released } : {}),
    ...(askedNamed.length ? { askedNamed } : {}),
    ...(askedMissingTerms.length ? { askedMissing: askedMissingTerms } : {}),
  };
}
