// app/.server/workbench-knowledge.ts —— 工作台 AI 起草提示里的业务知识段（#1602，ADR-0063）：起草的 system 里表目录之后单独的一节，
// 按成员的需求检索一次（与助手、定义起草同一条路：knowledgeContext → rankedSearch，capabilities: false 不占名额），
// 把命中的实体、字段、指标、标签条目的业务说明、口径声明、别名写进去，指标与标签再带所属实体的说明——成员写的「已支付订单算哪些状态」
// 这类口径从这里进提示，不由系统文案硬编码。检索投影不可用（fallback，得分全 0）或没有命中条目时不放这一节，提示与原来相同。
// 每条一行、整节（含两行头部）限 MAX_KNOWLEDGE_TOKENS 个 token（estimateTokens 估算），超出从相关度最低的尾部逐条去掉（照 assistant/candidates.ts 的写法），
// 不挤占表目录自己的 MAX_CATALOG 预算。条目的表名只能取自调用方传入的映射（listCatalog 此刻列出的 silver / gold 表，成员看不到的表不在里面），
// 找不到对应表就不写表名段，免得模型编出表来；这一节是成员写的文本，头部带 dataOnlyNotice，且不进审计
import type { CurrentMember } from './auth';
import { estimateTokens, type CatalogEntry } from './catalog';
import { knowledgeContext, type KnowledgeContext } from './catalog/knowledge-context';
import { claimPhrase } from './knowledge/catalog';
import { dataOnlyNotice } from './llm-prompts';

/** 知识段整节（含头部）最多的 token（按 estimateTokens 估算） */
export const MAX_KNOWLEDGE_TOKENS = 2000;
/** 一个条目最多带几条口径声明（照 assistant/candidates.ts 的 CLAIM_LIMIT） */
const CLAIM_LIMIT = 5;

/** 检索 limit（与起草 draftSearch 同一个默认，这里显式写死：知识段自己的候选条数） */
const RANK_LIMIT = 20;

/** 条目 → 表引用：silver 按实体名（标准层表名就是实体名），gold 按 metric:<键> / tag:<键> 的归组键（goldSnapshots 给出） */
export interface KnowledgeTables { silver: Map<string, string>; gold: Map<string, string> }

/** 知识段的引导语：告诉模型这一节是什么、没有表名的条目不要编表名 */
const INTRO = '下面是按需求检索到的业务知识（成员维护的业务说明、口径声明、别名与所属实体的说明），帮你判断需求里的说法对应哪张表、该怎么过滤；条目没写「表」时不要编造表名，以「能读的表」目录为准。';

/** 知识段的头部：引导语 + 提示注入声明（条目说明是成员写的文本） */
const HEADER = [INTRO, dataOnlyNotice('这一节的业务知识', '业务说明、口径声明、别名、实体说明')];

const KIND_LABEL = { entity: '实体', field: '字段', metric: '指标', tag: '标签' } as const;

/** 知识段收的四种条目 */
type KnowledgeEntry = Extract<CatalogEntry, { kind: 'entity' | 'field' | 'metric' | 'tag' }>;

/** 一个条目的口径摘要（前 CLAIM_LIMIT 条，分号连接）：系统口径只取非 unknown 的（照 assistant/candidates.ts 的 claimSummary），再接成员声明的口径 */
function claimSummary(e: KnowledgeEntry): string {
  const system = (e.kind === 'metric' || e.kind === 'tag') ? e.system.claims.filter(c => c.value !== 'unknown') : [];
  return [...system, ...(e.knowledge?.claims ?? [])].slice(0, CLAIM_LIMIT).map(claimPhrase).join('；');
}

/** 一个条目行的说明段：实体、指标、标签取 knowledge.note，字段合并实体字段说明（note）与业务知识里的说明 */
const noteOf = (e: KnowledgeEntry): string => e.kind === 'field'
  ? [...new Set([e.note, e.knowledge?.note].filter((n): n is string => !!n))].join('；')
  : e.knowledge?.note ?? '';

/** 条目行里写的名称：实体用实体名（与标准层表名一致）、字段用「实体.字段」、指标与标签用键 */
const displayOf = (e: KnowledgeEntry): string =>
  e.kind === 'entity' ? e.entity : e.kind === 'field' ? `${e.entity.replace(/^entity:/, '')}.${e.field}` : e.key;

/** 条目对应的表引用：实体与字段取所属实体的 silver 表，已发布的指标 / 标签取归组键的 gold 快照表；映射里没有时 undefined（不写表名段） */
const tableOf = (e: KnowledgeEntry, tables: KnowledgeTables): string | undefined =>
  e.kind === 'entity' ? tables.silver.get(e.entity)
    : e.kind === 'field' ? tables.silver.get(e.entity.replace(/^entity:/, ''))
      : tables.gold.get(`${e.kind}:${e.key}`);

/** 要带实体说明的实体标识：指标取基础实体加依赖的实体，标签取依赖的实体（实体与字段条目的说明写在它们自己那行） */
const entityIdsOf = (e: KnowledgeEntry): string[] =>
  e.kind === 'metric' ? [e.base, ...e.dependencies.entities] : e.kind === 'tag' ? [...e.dependencies.entities] : [];

/**
 * 一个检索命中条目的行（没有可写的知识时返回空串、不占行）：「- 类型 名称 | 表 | 说明 | 口径 | 别名」，缺的段省略；
 * 指标与标签行尾再接所属实体的说明（`实体 <名> 的说明: …`）。同一实体的说明整节只出现一次（notes 里实体的说明就是实体条目的
 * knowledge.note，是同一段文字），seen 记下说明已经写过的实体：实体排在前面时，实体行写自己的说明并记进 seen，后面的指标 / 标签行不再带；
 * 指标 / 标签排在前面时，说明跟着第一个带它的行走，后面的实体行见 seen 里已有自己就省掉说明段（别的段照写）
 */
function entryLine(e: CatalogEntry, tables: KnowledgeTables, notes: ReadonlyMap<string, string>, seen: Set<string>): string {
  if (e.kind !== 'entity' && e.kind !== 'field' && e.kind !== 'metric' && e.kind !== 'tag') return '';
  const segments: string[] = [];
  const ref = tableOf(e, tables);
  if (ref) segments.push(`表 ${ref}`);
  const note = e.kind === 'entity' && seen.has(e.id) ? '' : noteOf(e);
  if (note) segments.push(`说明: ${note}`);
  if (e.kind === 'entity' && note) seen.add(e.id);
  const claims = claimSummary(e);
  if (claims) segments.push(`口径: ${claims}`);
  const aliases = e.knowledge?.aliases?.join('、');
  if (aliases) segments.push(`别名: ${aliases}`);
  for (const id of entityIdsOf(e)) {
    if (seen.has(id)) continue;
    seen.add(id);
    const entityNote = notes.get(id);
    if (entityNote) segments.push(`实体 ${id.replace(/^entity:/, '')} 的说明: ${entityNote}`);
  }
  return segments.length ? `- ${KIND_LABEL[e.kind]} ${displayOf(e)} | ${segments.join(' | ')}` : '';
}

/**
 * 排好知识段：ctx 是 knowledgeContext 的结果（ranked 已按相关度排好），tables 是表名映射。
 * 整段（含两行头部）超过 budget 时从 ranked 尾部（相关度最低）逐条去掉，每个 n 都按前 n 条重算实体说明的 seen；
 * 连第一条都放不下、没有可写的条目或 ranked 为空时返回空字符串（draftMessages 不加这一节，提示与原来相同）
 */
export function knowledgeBlock(
  ctx: Pick<KnowledgeContext, 'catalog' | 'ranked' | 'notes'>,
  tables: KnowledgeTables,
  budget: number = MAX_KNOWLEDGE_TOKENS,
): string {
  const linesOf = (n: number) => {
    const seen = new Set<string>();
    return ctx.ranked.slice(0, n).map(r => entryLine(r.entry, tables, ctx.notes, seen)).filter(Boolean);
  };
  const blockOf = (n: number) => [...HEADER, ...linesOf(n)].join('\n');
  let n = ctx.ranked.length;
  while (n > 0 && (estimateTokens(blockOf(n)) > budget || !linesOf(n).length)) n--;
  return n > 0 ? blockOf(n) : '';
}

/**
 * 工作台起草的知识段：按操作者与需求取知识上下文（走 knowledgeContext，会刷新检索投影，租户开 hybrid_search 时可能调 embedding，
 * 调用方要在 withLlmContext 内、判定过模型服务可用之后调），排成段；投影不可用（fallback）或没有命中条目时返回空字符串。
 * 表名映射由调用方从 listCatalog 的结果给出，成员看不到的表天然不在里面
 */
export async function workbenchKnowledge(actor: CurrentMember, request: string, tables: KnowledgeTables): Promise<string> {
  const ctx = await knowledgeContext(actor, request, { limit: RANK_LIMIT, capabilities: false });
  if (ctx.fallback || !ctx.ranked.length) return '';
  return knowledgeBlock(ctx, tables);
}
