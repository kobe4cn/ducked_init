// app/.server/catalog/draft-search.ts —— 定义起草与一句话解析共用的检索（#827）：知识上下文来自公共模块 knowledge-context（ADR-0063，#1601），
// 与助手同一次给出的内容（rankedSearch 的检索加 judgeAmbiguity 的歧义判定，ADR-0047、0056）；这里只做起草自己的三件事——
// 默认条目提前（词的默认指向生效的组不再歧义，其余保持名次）、同组重名候选的区分（#1319），
// 以及把歧义判定 + 回退拦截抽成纯函数 draftAmbiguityOf（#1626，工作台起草遇到一词多义时先停下，也用它判）。
// 能力说明已在起草的 system 里，检索走 capabilities: false（多取 CAPABILITIES.length 条再去掉能力条目，不占名额，判歧义在截断之后）；
// notes（实体条目 id → 业务说明，#1635）透传给起草提示、回退时为空（提示与原来逐字相同）；
// 投影不可用回退（fallback: true、得分全为 0）时 judgeAmbiguity 会一律判成歧义，这种情况不提示、只照常起草（#827 的决定）
import type { CurrentMember } from '../auth';
import { knowledgeContext, type KnowledgeContext } from './knowledge-context';
import type { Catalog, CatalogEntry } from './index';
import type { MissingTerm } from './missing-concepts';

/** 歧义提示（#827）：判为歧义的词与候选，只放标识与名称（不放口径取值），候选链到业务知识页；
 *  同组重名的候选带区分（#1319）：字段条目写「实体名称 · 字段名称」，其他种类在名称后加「（标识）」 */
export type DraftAmbiguity = { groups: { term: string; candidates: { id: string; name: string }[] }[] };

/**
 * 起草的歧义判定（#1626 抽成纯函数，工作台起草也用它先停下）：知识上下文里判为歧义（judgeAmbiguity 的 ambiguous，
 * 词的默认指向已由它处理——有默认的组进 defaults 不进 groups）且检索没有回退时，给出候选命名后的待选组；否则 null。
 * 回退（fallback: true、得分全为 0）时 judgeAmbiguity 会一律判成歧义，这里靠 !fallback 拦住、照常起草（#827 的决定）
 */
export function draftAmbiguityOf(ctx: Pick<KnowledgeContext, 'catalog' | 'ambiguity' | 'fallback'>): DraftAmbiguity | null {
  const names = new Map(ctx.catalog.entries.map(e => [e.id, e.name]));
  // 同组重名的候选带区分信息（#1319）：字段条目写成「实体名称 · 字段名称」（FieldEntry.entity 就是实体条目的标识 entity:<实体>，
  // 实体名称取目录里同名条目，找不到时用去掉前缀的实体标识），其他种类在名称后加「（标识）」；不重名的候选保持条目自己的名称
  const candidatesOf = (ids: string[]) => {
    const counts = new Map<string, number>();
    for (const name of ids.map(id => names.get(id) ?? id)) counts.set(name, (counts.get(name) ?? 0) + 1);
    return ids.map(id => {
      const name = names.get(id) ?? id;
      if ((counts.get(name) ?? 0) < 2) return { id, name };
      const entry = ctx.catalog.entries.find(e => e.id === id);
      return { id, name: entry?.kind === 'field'
        ? `${names.get(entry.entity) ?? entry.entity.replace(/^entity:/, '')} · ${name}`
        : `${name}（${id}）` };
    });
  };
  return ctx.ambiguity.ambiguous && !ctx.fallback
    ? { groups: ctx.ambiguity.groups.map(g => ({ term: g.term, candidates: candidatesOf(g.candidates) })) }
    : null;
}

/**
 * 起草用的检索：按成员权限可见的目录、与需求相关的条目（能力条目除外）与歧义判定，外加多跳段 chain（#1613，ADR-0063）。
 * chosen 是成员为歧义词点选的口径（条目 id，#1666）：透传给 knowledgeContext，从没被选中的候选出发的那几支不进多跳段（核对仍在入口做）。
 * missing 是缺的必备口径（#1673，ADR-0063）：透传给起草入口，缺定义的词先停下让成员补一句；回退时 knowledgeContext 不判缺失、本来就是 []。
 * embedding 超时或不可用由 vectorHits 自己吞掉，只少向量一路，起草不失败
 */
export async function draftSearch(actor: CurrentMember, query: string, limit: number, chosen?: string[]): Promise<{ catalog: Catalog; entries: CatalogEntry[]; ambiguity: DraftAmbiguity | null; missing: MissingTerm[]; notes: Map<string, string>; chain: string }> {
  const { catalog, ranked: hits, fallback, ambiguity, missing, notes, chain } = await knowledgeContext(actor, query, { limit, capabilities: false, chain: true, chosen });
  const defaulted = new Set(ambiguity.defaults.map(d => d.entryId));
  const entries = [...hits.filter(r => defaulted.has(r.entry.id)), ...hits.filter(r => !defaulted.has(r.entry.id))].map(r => r.entry);
  // notes（实体条目 id → 业务说明）透传给起草提示（#1635，knowledgeContext 的 notes 是全目录带说明的实体、与命中了什么无关）：
  // 检索回退（fallback、得分全 0）时为空，起草提示与原来逐字相同（与工作台的做法一致：workbench-ai 回退时知识段整节不放）
  // 多跳段（#1613）同理：回退时为空、提示与原来逐字相同，文字（chain.text）带自己的 1500 预算裁好的英文块头，直接透传
  return { catalog, entries, ambiguity: draftAmbiguityOf({ catalog, ambiguity, fallback }), missing, notes: fallback ? new Map() : notes, chain: fallback ? '' : chain.text };
}
