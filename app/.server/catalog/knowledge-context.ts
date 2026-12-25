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
import { chainStarts, expandChain, knowledgeChainBudget, type ChainEntry } from './knowledge-chain';
import { missingReasons, missingTerms, type MissingTerm } from './missing-concepts';
import { tenantCatalog } from './load';
import { rankedSearch, visibilityClass, visibleCatalog } from './projection';
import type { Ranked } from './rank';

/** 知识上下文（ADR-0063）：catalog 是按成员权限裁剪的目录；ranked 是检索结果（capabilities: false 时已去掉能力条目并截到 limit）；
 *  fallback 是检索投影不可用的回退标记（得分全为 0）；ambiguity 是 judgeAmbiguity 的原始结果；
 *  notes 是实体条目 id → 业务说明——现在只有实体与字段条目会带出所属实体的说明，指标、标签不带（扩大范围在工作台接入那张票）；
 *  chain 是多跳展开的一段（#1657）：text 拼块头与条目行、entries 是实际放进文字的条目与来路，只在 opts.chain 时做，否则 text 为 ''；
 *  成员点选了歧义口径（opts.chosen，#1666）时，从没被选中的候选出发的那几支不进段，同组被选中的那支照常展开；
 *  missing 是缺的必备口径（#1614）：原话里的业务概念词在这次放进上下文的条目（ranked + chain.entries）与实体业务说明里都没有定义，
 *  投影回退时不判、原话给了数字条件时不判，为空数组；supplement 是只用缺的词定向补检索的一次结果（#1614，limit 10）：
 *  单独放、不并进 ranked、也不参与歧义判定，怎么用是后面票的事 */
export interface KnowledgeContext {
  catalog: Catalog; ranked: Ranked[]; fallback: boolean;
  ambiguity: Ambiguity;
  notes: Map<string, string>;
  chain: { text: string; entries: ChainEntry[]; dropped: string[] };
  missing: MissingTerm[];
  supplement: Ranked[];
}

/**
 * 取一份知识上下文：检索走 rankedSearch（与助手 catalog_search 同一条路），歧义判定走 judgeAmbiguity（词的默认指向 ADR-0056 生效），
 * embedding 超时或不可用由 vectorHits 自己吞掉，只少向量一路，不失败。opts.limit 不传默认 20（助手正好用的候选条数）；
 * opts.capabilities 为 false 时（起草的用法，能力说明已在起草的系统里，不占名额）多取 CAPABILITIES.length 条、去掉能力条目、
 * 截到 limit，**然后**才判歧义（与起草原来的顺序一致）；opts.spaceIds 是原话里点名的空间（助手按成员原话挑出来传进来，起草不传）；
 * opts.chain 为真时另做多跳展开（三个入口都传：助手 #1657、工作台与定义起草 #1613）：起点取检索结果的前几个非能力条目，按租户的 knowledge_max_hops 逐跳（跳数 0 就是关闭，text 为 ''），
 * 预算是 knowledgeChainBudget()，ranked 里已有的条目不重复输出（exclude 用整份 ranked）；多跳条目不并进 ranked，也不参与歧义判定（judgeAmbiguity 只吃 hits）。
 * opts.chosen 是成员为歧义词点选的口径（条目 id，#1666）：有歧义且检索没有回退时，点选过的组里没被选中的候选不再当起点（展开前的 chainStarts 里滤掉，
 * 空出来的名额不补第 6 个命中），选中的那支照常展开——先滤再展开，两支共享的依赖才不会被名次靠前的落选候选占走（visited 按起点名次先到先得）；
 * 落选候选只是不当起点，仍在 exclude 里（它们在 hits 中）：选中口径真的依赖某个落选候选时展开会经过它但不输出它，下游挂在选中那支下面，那是选中口径自己的依赖。
 * 不传 chosen、没有歧义或检索回退时一支不去，多跳段与没点选时逐字相同。chosen 在函数内部判（两个入口只检索一次，调用时还不知道有没有歧义），
 * 入口对 chosen 的核对（stale）不变：重新检索后已经没有歧义时这里因 ambiguous 为 false 不过滤，与入口「忽略 chosen」一致。
 * 缺失判定与补检索（#1614）：主检索不回退时按词表认原话里缺的必备口径（missingTerms，只认这次放进上下文的条目与实体业务说明），
 * 缺了就用缺的词再检索一次（同一 scope、limit 10、不调聊天模型）单独放进 supplement；补到的词不再缺失，剩下的按定义它的条目
 * 是不是在多跳因预算整条舍弃（chain.dropped）里给 reason。投影回退时不判缺失、不补检索（missing / supplement 都为空）。
 */
export async function knowledgeContext(actor: CurrentMember, query: string,
  opts?: { limit?: number; spaceIds?: string[]; capabilities?: boolean; chain?: boolean; chosen?: string[] }): Promise<KnowledgeContext> {
  const cls = visibilityClass(actor.role);
  const limit = opts?.limit ?? 20;
  const catalog = visibleCatalog(await tenantCatalog(actor.tenant.id), cls);
  const [tenant] = await getDb().select({ hybridSearch: tenants.hybridSearch, knowledgeMaxHops: tenants.knowledgeMaxHops }).from(tenants).where(eq(tenants.id, actor.tenant.id));
  const scope = { memberSpaceId: actor.space.id, spaceIds: opts?.spaceIds };
  const { ranked, fallback } = await rankedSearch(actor.tenant.id, cls, catalog, query, scope,
    opts?.capabilities === false ? limit + CAPABILITIES.length : limit,
    { hybrid: tenant?.hybridSearch ?? false });
  const hits = opts?.capabilities === false
    ? ranked.filter(r => !r.entry.id.startsWith('capability:')).slice(0, limit)
    : ranked;
  const hops = tenant?.knowledgeMaxHops ?? 0;
  // 歧义判定提到多跳之前（#1666）：点选过的组里没被选中的候选不当起点。fallback 时 judgeAmbiguity 会一律判成歧义（见文件头），
  // 那时不能拿 chosen 去滤（与入口回退时照常起草一致）；chosen 没传 / 为空时一支不去
  const ambiguity = judgeAmbiguity(hits, catalog, query);
  const dropStarts = new Set<string>();
  const chosen = ambiguity.ambiguous && !fallback ? opts?.chosen : undefined;
  if (chosen?.length) {
    for (const g of ambiguity.groups) {
      if (!g.candidates.some(id => chosen.includes(id))) continue;
      for (const id of g.candidates) if (!chosen.includes(id)) dropStarts.add(id);
    }
  }
  const chain = opts?.chain && hops > 0
    ? expandChain(catalog, chainStarts(hits).filter(s => !dropStarts.has(s.entry.id)), { hops, budget: knowledgeChainBudget(), exclude: new Set(hits.map(r => r.entry.id)) })
    : { text: '', entries: [] as ChainEntry[], dropped: [] as string[] };
  const notes = entityNotes(catalog);
  // 投影回退时不判缺失（票里的坑）；补检索只调一次、自己回退时 supplement 为空但缺的照样列出
  let missing: MissingTerm[] = [];
  let supplement: Ranked[] = [];
  if (!fallback) {
    const terms = missingTerms(query, [...hits, ...chain.entries].map(x => x.entry), notes.values());
    if (terms.length) {
      const found = await rankedSearch(actor.tenant.id, cls, catalog, terms.join(' '), scope, 10, { hybrid: tenant?.hybridSearch ?? false });
      // 补检索自己回退时 supplement 为空、缺的照样列出
      if (!found.fallback) supplement = found.ranked;
      const droppedEntries = chain.dropped.flatMap(id => { const e = catalog.entries.find(x => x.id === id); return e ? [e] : []; });
      missing = missingReasons(terms, supplement.map(r => r.entry), droppedEntries);
    }
  }
  return { catalog, ranked: hits, fallback, ambiguity, notes, chain, missing, supplement };
}

/** 实体条目的业务说明（#1569）：目录里带说明的实体条目，id → 说明原文 */
const entityNotes = (catalog: Catalog): Map<string, string> =>
  new Map(catalog.entries.flatMap(e => (e.kind === 'entity' && e.knowledge?.note ? [[e.id, e.knowledge.note] as const] : [])));
