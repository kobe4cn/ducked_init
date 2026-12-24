// app/.server/catalog/draft-search.ts —— 定义起草与一句话解析共用的检索（#827）：知识上下文来自公共模块 knowledge-context（ADR-0063，#1601），
// 与助手同一次给出的内容（rankedSearch 的检索加 judgeAmbiguity 的歧义判定，ADR-0047、0056）；这里只做起草自己的两件事——
// 默认条目提前（词的默认指向生效的组不再歧义，其余保持名次）与同组重名候选的区分（#1319）。
// 能力说明已在起草的 system 里，检索走 capabilities: false（多取 CAPABILITIES.length 条再去掉能力条目，不占名额，判歧义在截断之后）；
// 投影不可用回退（fallback: true、得分全为 0）时 judgeAmbiguity 会一律判成歧义，这种情况不提示、只照常起草（#827 的决定）
import type { CurrentMember } from '../auth';
import { knowledgeContext } from './knowledge-context';
import type { Catalog, CatalogEntry } from './index';

/** 歧义提示（#827）：判为歧义的词与候选，只放标识与名称（不放口径取值），候选链到业务知识页；
 *  同组重名的候选带区分（#1319）：字段条目写「实体名称 · 字段名称」，其他种类在名称后加「（标识）」 */
export type DraftAmbiguity = { groups: { term: string; candidates: { id: string; name: string }[] }[] };

/**
 * 起草用的检索：按成员权限可见的目录、与需求相关的条目（能力条目除外）与歧义判定。
 * embedding 超时或不可用由 vectorHits 自己吞掉，只少向量一路，起草不失败
 */
export async function draftSearch(actor: CurrentMember, query: string, limit: number): Promise<{ catalog: Catalog; entries: CatalogEntry[]; ambiguity: DraftAmbiguity | null }> {
  const { catalog, ranked: hits, fallback, ambiguity } = await knowledgeContext(actor, query, { limit, capabilities: false });
  const defaulted = new Set(ambiguity.defaults.map(d => d.entryId));
  const entries = [...hits.filter(r => defaulted.has(r.entry.id)), ...hits.filter(r => !defaulted.has(r.entry.id))].map(r => r.entry);
  const names = new Map(catalog.entries.map(e => [e.id, e.name]));
  // 同组重名的候选带区分信息（#1319）：字段条目写成「实体名称 · 字段名称」（FieldEntry.entity 就是实体条目的标识 entity:<实体>，
  // 实体名称取目录里同名条目，找不到时用去掉前缀的实体标识），其他种类在名称后加「（标识）」；不重名的候选保持条目自己的名称
  const candidatesOf = (ids: string[]) => {
    const counts = new Map<string, number>();
    for (const name of ids.map(id => names.get(id) ?? id)) counts.set(name, (counts.get(name) ?? 0) + 1);
    return ids.map(id => {
      const name = names.get(id) ?? id;
      if ((counts.get(name) ?? 0) < 2) return { id, name };
      const entry = catalog.entries.find(e => e.id === id);
      return { id, name: entry?.kind === 'field'
        ? `${names.get(entry.entity) ?? entry.entity.replace(/^entity:/, '')} · ${name}`
        : `${name}（${id}）` };
    });
  };
  return {
    catalog, entries,
    ambiguity: ambiguity.ambiguous && !fallback
      ? { groups: ambiguity.groups.map(g => ({ term: g.term, candidates: candidatesOf(g.candidates) })) }
      : null,
  };
}
