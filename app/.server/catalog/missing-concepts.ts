// app/.server/catalog/missing-concepts.ts —— 必备口径的缺失判定（ADR-0063 缺口一节，#1614）：按内置的业务概念词表在成员原话里认词
// （复用 named 的最长匹配），再看这次放进知识上下文的条目与实体业务说明里有没有定义；原话给了数字条件（金额、次数、百分比、
// 前 N 名、N 天没下单）就整句不判——那是成员自己的口径，不缺平台的口径。宁可漏问不乱问：只有词表里的词才可能判缺失。
// 纯函数，不连库、不调模型。词表与正则里的汉字是匹配原话用的运行时数据，不是界面文字（ADR-0060），按棘轮的显式调高处理
import { named } from './ambiguity';
import type { CatalogEntry } from './index';

/** 平台内置的业务概念词表（#1614）：原话里出现这些词才可能判缺失 */
export const CONCEPT_TERMS: readonly string[] = ['忠诚', '高价值', '优质', '核心', '重点', '高潜', '潜力', '流失', '沉睡', '活跃', '新客', '老客', '铁杆'];

/** 数字：阿拉伯数字或中文数字（一二三…十百千万，「两」也认） */
const NUM = '[0-9零一二两三四五六七八九十百千万]';
/** 数字条件（#1614）：金额、次数、百分比、前 N 名、N 天没 / 未 / 不。只说时间窗口（近 30 天）不算数字条件 */
const NUMERIC_CONDITIONS: RegExp[] = [
  new RegExp(`${NUM}+\\s*(?:元|块|万|w)`),
  new RegExp(`${NUM}+\\s*(?:次|单|笔)`),
  /%|％|百分之/,
  new RegExp(`前\\s*${NUM}+\\s*(?:名|位|个)?`),
  new RegExp(`top\\s*${NUM}+`, 'i'),
  new RegExp(`${NUM}+\\s*天(?:以上|内)?[没未不]`),
];

/** 原话里有没有数字条件：有就整句不判缺失（missingTerms 返回空） */
export function hasNumericCondition(query: string): boolean {
  return NUMERIC_CONDITIONS.some(re => re.test(query));
}

/** 名称或别名与词相等时认的形态：词本身，或词加「客户 / 会员 / 用户 / 人群」（只是包含不算：「高价值扫码人群」不是「高价值」的定义） */
const MEMBER_SUFFIXES = ['', '客户', '会员', '用户', '人群'];

/** 一个条目里能与词相等的名称与别名：指标 / 标签的中文名在 aliases 里（需复核的别名照常生效），模板只看 name（label），概念只看 name（没有别名） */
function nameCandidates(e: CatalogEntry): string[] {
  if (e.kind === 'metric' || e.kind === 'tag') return [e.name, ...(e.knowledge?.aliases ?? [])];
  if (e.kind === 'concept' || e.kind === 'template') return [e.name];
  return [];
}

/** 这次放进知识上下文的条目与实体业务说明里，哪些词算有了定义（#1614 的判定第 2、4 条）：
 *  - 名称或别名与词（或词加客户 / 会员 / 用户 / 人群）相等；概念需复核或定义为空时不算（需复核的业务概念按没有定义处理）；
 *  - 某个标签的取值就是这个词（如会员生命周期标签的「流失」）；
 *  - 任一条实体业务说明的文字包含这个词（如「活跃会员」）。
 */
export function definedTerms(terms: string[], entries: CatalogEntry[], notes: Iterable<string>): Set<string> {
  const noteText = [...notes].join('\n');
  const out = new Set<string>();
  for (const t of terms) {
    const forms = MEMBER_SUFFIXES.map(s => (t + s).toLowerCase());
    const byName = entries.some(e => {
      if (e.kind === 'concept' && (e.needsReview || !e.definition)) return false;
      return nameCandidates(e).some(label => forms.includes(label.toLowerCase()));
    });
    if (byName || entries.some(e => e.kind === 'tag' && e.values.map(String).includes(t)) || noteText.includes(t)) out.add(t);
  }
  return out;
}

/** 原话里缺的必备口径（#1614）：有数字条件时整句不判；否则按词表在原话里认词（最长匹配，「老客户」认作「老客」），
 *  认到但没有定义的按原话里出现的先后返回，同一个词只出一次 */
export function missingTerms(query: string, entries: CatalogEntry[], notes: Iterable<string>): string[] {
  if (hasNumericCondition(query)) return [];
  const q = query.toLowerCase();
  const present = named(CONCEPT_TERMS, q);
  const defined = definedTerms([...present], entries, notes);
  return [...present].filter(t => !defined.has(t)).sort((a, b) => q.indexOf(a) - q.indexOf(b));
}

/** 一个缺失的必备口径（#1614）：term 是原话里认到的词表词；reason 是 undefined（没有定义）或 budget（定义它的条目在多跳里因预算整条舍弃） */
export interface MissingTerm { term: string; reason: 'undefined' | 'budget' }

/** 补检索后仍缺的词给原因（#1614）：先用补检索的条目去掉补到的词；剩下的词，定义它的条目在多跳因预算整条舍弃的（dropped）里就是 budget，否则是 undefined */
export function missingReasons(terms: string[], supplement: CatalogEntry[], dropped: CatalogEntry[]): MissingTerm[] {
  const defined = definedTerms(terms, supplement, []);
  return terms.filter(t => !defined.has(t)).map(t => ({ term: t, reason: definedTerms([t], dropped, []).has(t) ? 'budget' : 'undefined' }));
}
