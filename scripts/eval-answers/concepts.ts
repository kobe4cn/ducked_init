// scripts/eval-answers/concepts.ts —— 概念题评测的存撤（#1683）：评测开始前给被测租户存概念、结束后（包括回调抛错时）
// 撤掉，不在租户留下残留。撤是停用（retireConcept），行与审计、目录版本都留着（ADR-0054），验收只看生效列表回到存之前。
// 已有同名生效概念时先报错、一条都不存：自动撤会动到别人存的概念（kill -9 杀进程时 finally 不跑，残留的同名概念
// 也走这条报错提示人手动停用）
import type { CurrentMember } from '../../app/.server/auth';
import type { ConceptInput } from '../../app/.server/knowledge/concepts';
import { listConcepts, retireConcept, saveConcept } from '../../app/.server/knowledge/concepts';
import { getDb } from '../../app/.server/db/client';

/**
 * 存 specs 里的概念后跑 fn，fn 返回（或抛出）后逐条撤掉已存的：生效列表与跑之前一致。存到一半失败时也撤已存的那几条。
 * 存之前先查同名（不分大小写）的生效概念，有就抛错、一条不存，提示到 /knowledge/concepts 手动停用
 */
export async function withEvalConcepts<T>(actor: CurrentMember, specs: ConceptInput[], fn: () => Promise<T>): Promise<T> {
  const tenantId = actor.tenant.id;
  const active = await listConcepts(getDb(), tenantId);
  const dup = specs.find(s => active.some(c => c.name.toLowerCase() === s.name.trim().toLowerCase()));
  if (dup) {
    throw new Error(`评测概念与已有的生效业务概念重名：「${dup.name}」。请先到 /knowledge/concepts 手动停用它再跑概念题（进程被杀时撤概念不会执行，会留下残留）`);
  }
  const saved: string[] = [];
  try {
    for (const spec of specs) saved.push((await saveConcept(actor, spec)).conceptId);
    return await fn();
  } finally {
    // 撤概念的失败打警告、不盖掉 fn 抛出的错误：下次运行会在这里报重名，照提示手动停用
    for (const conceptId of saved) {
      try {
        await retireConcept(actor, conceptId);
      } catch (e) {
        console.warn(`撤评测概念失败（concept ${conceptId}，请到 /knowledge/concepts 手动停用）：${e instanceof Error ? e.message : e}`);
      }
    }
  }
}
