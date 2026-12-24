// app/.server/assistant/candidates.ts —— 助手系统提示里的平台候选块（ADR-0062）：助手循环每轮开局用成员原话检索一次（tools.ts 的 memberSearch），
// 检索到的前 20 个条目由这里的纯函数 candidateBlock 排成一块文本拼进系统提示：前 5 个展开（id、名称、类型、version、语义哈希、口径声明摘要，
// 业务概念另带种类中文名与定义 / 关联，#1639），
// 其余每个一行（id、名称、语义哈希），整块超过预算（默认 2000 token，按 estimateTokens 估算）就从尾部逐个删条目；
// 块里实际展示的条目由助手循环记进 ToolCtx.retrieved / shown（被截掉的没给模型哈希，不算展示过，模型要引用得再检索）。
// 块里展示的条目所属实体若挂了业务说明（#1569），条目列表后再拼一节 entity_notes:（每行一条，同一实体只出现一次），
// 起草 SQL 的口径（如订单状态过滤）从这里进上下文，不由系统提示硬编码。
// 块头与字段键用英文（照 loop.ts 的 prior_plan: 写法，ADR-0060 的 i18n 棘轮按含汉字的非注释行计，新文件从 0 起），
// 口径声明的中文说法是运行时数据（claimPhrase 渲染目录里的声明），不算提示词文案
import { estimateTokens, type CatalogEntry } from '../catalog';
import { claimPhrase } from '../knowledge/catalog';
import { semanticHash } from '../catalog/plan';
import type { Ranked } from '../catalog/rank';

/** 候选块最多取的条目数（ADR-0062：前 20 个作为本轮候选） */
export const CANDIDATE_LIMIT = 20;
/** 候选块展开写（含口径声明摘要）的条目数，其余每个一行 */
export const CANDIDATE_EXPANDED = 5;
/** 候选块的默认 token 预算（按 estimateTokens 估算），超过从尾部截断 */
export const CANDIDATE_BUDGET = 2000;
/** 一个条目最多带几条口径声明摘要 */
const CLAIM_LIMIT = 5;

/** 一个条目的口径声明摘要（前 CLAIM_LIMIT 条，分号连接）：系统口径只取非 unknown 的（检索文字同款过滤，catalog/index.ts 的检索路径），
 *  再拼业务知识里的声明；没有的返回空串 */
function claimSummary(e: CatalogEntry): string {
  if (e.kind !== 'metric' && e.kind !== 'tag') return '';
  const claims = [...e.system.claims.filter(c => c.value !== 'unknown'), ...(e.knowledge?.claims ?? [])];
  return claims.slice(0, CLAIM_LIMIT).map(claimPhrase).join('; ');
}

/** 一个候选条目的行：前 CANDIDATE_EXPANDED 个展开（口径声明摘要另起一行，前导空格对齐编号），其余一行只带 id、名称与语义哈希；
 *  业务概念（#1639）再带种类中文名（kindLabel）与定义 / 关联行：需复核的不写定义原文（旧定义不当有效口径），没写定义与没有关联的行不出现 */
function entryLines(r: Ranked, i: number): string[] {
  const e = r.entry;
  const head = `${i + 1}.`;
  if (i >= CANDIDATE_EXPANDED) return [`${head} ${e.id} | ${e.name} | ${semanticHash(e)}`];
  const version = e.kind === 'metric' || e.kind === 'tag' || e.kind === 'template' ? ` | version: ${e.version}` : '';
  const claims = claimSummary(e);
  const kindLabel = e.kind === 'concept' ? ' | kindLabel: 业务概念' : '';
  const conceptLines: string[] = [];
  if (e.kind === 'concept') {
    if (e.definition) conceptLines.push(`   definition: ${e.needsReview ? '需复核，不作为有效定义' : e.definition}`);
    if (e.related.length) conceptLines.push(`   related: ${e.related.map(x => x.id).join(', ')}`);
  }
  return [
    `${head} id: ${e.id} | name: ${e.name} | kind: ${e.kind}${version}${kindLabel} | semanticHash: ${semanticHash(e)}`,
    ...conceptLines,
    ...(claims ? [`   claims: ${claims}`] : []),
  ];
}

/** 一个候选条目所属实体的目录标识（#1569）：entity 条目取自身，field 条目取 e.entity（entity:<名>），其余种类没有所属实体 */
const entityOfEntry = (e: CatalogEntry): string | undefined => (e.kind === 'entity' ? e.id : e.kind === 'field' ? e.entity : undefined);

/** 前 n 个候选条目所属实体的业务说明行（#1569）：同一实体只取一次，有说明的才给；一条都没有时不加这一节 */
function entityNoteLines(top: Ranked[], n: number, entityNote: (entity: string) => string | undefined): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const r of top.slice(0, n)) {
    const entity = entityOfEntry(r.entry);
    if (!entity || seen.has(entity)) continue;
    seen.add(entity);
    const note = entityNote(entity);
    if (note) lines.push(`- ${entity}: ${note}`);
  }
  return lines.length ? ['entity_notes:', ...lines] : [];
}

/**
 * 平台候选块（ADR-0062）：取 ranked 的前 CANDIDATE_LIMIT 个排成一块文本，token 超预算从尾部逐个删（写法照 model-draft.ts 的截断循环）；
 * entityNote 给了时（#1569，助手循环从目录取实体说明传入），块里实际展示的条目所属实体的说明以 entity_notes: 一节拼在条目列表后，
 * 估算 token 时把这一节算进去（每个 n 都按前 n 个条目重算）。ranked 为空或预算连第一个条目都放不下时返回空文本（systemPrompt 不加块）。
 * ids 是块里实际展示的条目 id（与 text 一致，截掉的不在里面），助手循环用它把展示过的条目记进 ToolCtx.retrieved / shown
 */
export function candidateBlock(ranked: Ranked[], opts: { budget?: number; entityNote?: (entity: string) => string | undefined } = {}): { text: string; ids: string[] } {
  const budget = opts.budget ?? CANDIDATE_BUDGET;
  const top = ranked.slice(0, CANDIDATE_LIMIT);
  const notes = (n: number) => (opts.entityNote ? entityNoteLines(top, n, opts.entityNote) : []);
  let n = top.length;
  while (n > 0 && estimateTokens(['candidates:', ...top.slice(0, n).flatMap((r, i) => entryLines(r, i)), ...notes(n)].join('\n')) > budget) n--;
  if (!n) return { text: '', ids: [] };
  return {
    text: ['candidates:', ...top.slice(0, n).flatMap((r, i) => entryLines(r, i)), ...notes(n)].join('\n'),
    ids: top.slice(0, n).map(r => r.entry.id),
  };
}
