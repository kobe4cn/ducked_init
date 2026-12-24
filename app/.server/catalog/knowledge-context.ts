// app/.server/catalog/knowledge-context.ts —— 知识上下文公共模块（ADR-0063，#1601）：按操作者与原话一次给出——按成员权限可见的目录（visibleCatalog，
// ADR-0005）、rankedSearch 的检索结果与回退标记（持久化投影，租户开了 hybrid_search 时带向量一路，ADR-0047）、judgeAmbiguity 的原始歧义判定
// （ADR-0056；投影不可用回退时它会一律判成歧义，怎么处理由调用方决定：助手按没有歧义、起草不提示）与实体条目的业务说明（#1569）。
// AI 助手（平台候选与原话歧义，tools.ts 的 memberSearch）与定义起草（draft-search.ts）都从这里取，两处不再自己调 rankedSearch；
// 后面的工作台接入、多跳、缺口判定只改这一处。目录模块不依赖 assistant：原话里点名的空间（spaceIds）由调用方（助手一侧）决定，这里只透传给 rankedSearch
import { eq } from 'drizzle-orm';
import type { CurrentMember } from '../auth';
import { getDb } from '../db/client';
import { tenants } from '../db/schema';
import { judgeAmbiguity, type Ambiguity } from './ambiguity';
import { CAPABILITIES } from './capabilities';
import type { Catalog } from './index';
import { tenantCatalog } from './load';
import { rankedSearch, visibilityClass, visibleCatalog } from './projection';
import type { Ranked } from './rank';

/** 知识上下文（ADR-0063）：catalog 是按成员权限裁剪的目录；ranked 是检索结果（capabilities: false 时已去掉能力条目并截到 limit）；
 *  fallback 是检索投影不可用的回退标记（得分全为 0）；ambiguity 是 judgeAmbiguity 的原始结果；
 *  notes 是实体条目 id → 业务说明——现在只有实体与字段条目会带出所属实体的说明，指标、标签不带（扩大范围在工作台接入那张票） */
export interface KnowledgeContext {
  catalog: Catalog; ranked: Ranked[]; fallback: boolean;
  ambiguity: Ambiguity;
  notes: Map<string, string>;
}

/**
 * 取一份知识上下文：检索走 rankedSearch（与助手 catalog_search 同一条路），歧义判定走 judgeAmbiguity（词的默认指向 ADR-0056 生效），
 * embedding 超时或不可用由 vectorHits 自己吞掉，只少向量一路，不失败。opts.limit 不传默认 20（助手正好用的候选条数）；
 * opts.capabilities 为 false 时（起草的用法，能力说明已在起草的系统里，不占名额）多取 CAPABILITIES.length 条、去掉能力条目、
 * 截到 limit，**然后**才判歧义（与起草原来的顺序一致）；opts.spaceIds 是原话里点名的空间（助手按成员原话挑出来传进来，起草不传）
 */
export async function knowledgeContext(actor: CurrentMember, query: string,
  opts?: { limit?: number; spaceIds?: string[]; capabilities?: boolean }): Promise<KnowledgeContext> {
  const cls = visibilityClass(actor.role);
  const limit = opts?.limit ?? 20;
  const catalog = visibleCatalog(await tenantCatalog(actor.tenant.id), cls);
  const [tenant] = await getDb().select({ hybridSearch: tenants.hybridSearch }).from(tenants).where(eq(tenants.id, actor.tenant.id));
  const { ranked, fallback } = await rankedSearch(actor.tenant.id, cls, catalog, query,
    { memberSpaceId: actor.space.id, spaceIds: opts?.spaceIds },
    opts?.capabilities === false ? limit + CAPABILITIES.length : limit,
    { hybrid: tenant?.hybridSearch ?? false });
  const hits = opts?.capabilities === false
    ? ranked.filter(r => !r.entry.id.startsWith('capability:')).slice(0, limit)
    : ranked;
  return { catalog, ranked: hits, fallback, ambiguity: judgeAmbiguity(hits, catalog, query), notes: entityNotes(catalog) };
}

/** 实体条目的业务说明（#1569）：目录里带说明的实体条目，id → 说明原文 */
export const entityNotes = (catalog: Catalog): Map<string, string> =>
  new Map(catalog.entries.flatMap(e => (e.kind === 'entity' && e.knowledge?.note ? [[e.id, e.knowledge.note] as const] : [])));
