// scripts/eval-requirements/gold.ts —— 对话评测「选对条目」的判定与汇总（#1556）：每道期望出计划的题标金标条目（gold），
// 计划 selected 里命中任意一个就算选对；在原来的模式 / 状态通过率之外单独报选对条目的比例（按模型、按题分组各报一次），
// 不影响 passed 与 Sandcastle 门槛。纯函数、只 import type，不能 import conversation.ts（它顶层 import conversation-env，
// 会把连接切到评测库，值导入会把副作用带进来——real-cases.ts / collect.ts 同样的坑）
import type { CaseGroup } from './real-cases';
import type { ConversationRun } from './conversation';

/** 出了计划（#1556 分母的一半）：基础设施错误与 failed 的运行不算（那是环境 / 配置的问题，不是选错的），
 *  mode 还得是三种出计划的模式之一——期望出计划的题被判成追问（clarify）或 mode 为 null，只记在模式通过率里，不算选错 */
export function producedPlan(r: Pick<ConversationRun, 'mode' | 'infraError' | 'failed'>): boolean {
  return !r.infraError && !r.failed && (r.mode === 'reuse_result' || r.mode === 'draft_definition' || r.mode === 'draft_query');
}

/** 选对条目（#1556 分子的口径）：计划的 selected 与金标有交集就算命中——金标是「这些里命中任意一个」 */
export function goldHit(selected: string[], gold: string[]): boolean {
  return gold.some(g => selected.includes(g));
}

/** 按组的选对条目汇总：runs 是分母（有金标且出了计划的运行数），hits 是分子 */
export interface GoldGroup { runs: number; hits: number }

/** 出了计划但选错的题：misses 是错了几次，selected 是每次选错的当次 selected（按次序） */
export interface GoldMiss { id: string; group: CaseGroup; misses: number; selected: string[][] }

/** 一个模型的选对条目汇总（#1556 验收标准 2）：放 ModelSummary 的可选顶层字段 gold，不进 groups——toBaseline 会把
 *  groups 复制进入库的基线 JSON，本票不改基线格式 */
export interface GoldSummary { groups: Partial<Record<CaseGroup, GoldGroup>>; misses: GoldMiss[] }

/** 汇总选对条目（纯函数）：分母是「有金标且 producedPlan 的运行」，按题的 group 分开计，某组分母为 0 时不出这组；
 *  misses 只列至少错了一次的题（同一题的多次选错合并成一条） */
export function summarizeGold(
  cases: { id: string; group: CaseGroup; gold?: string[]; runs: ConversationRun[] }[],
): GoldSummary {
  const groups: Partial<Record<CaseGroup, GoldGroup>> = {};
  const misses: GoldMiss[] = [];
  for (const c of cases) {
    const gold = c.gold;
    if (!gold) continue;
    const counted = c.runs.filter(r => producedPlan(r));
    if (!counted.length) continue;
    const hitRuns = counted.filter(r => goldHit(r.selected, gold));
    const missed = counted.filter(r => !goldHit(r.selected, gold));
    const g = groups[c.group] ?? { runs: 0, hits: 0 };
    g.runs += counted.length;
    g.hits += hitRuns.length;
    groups[c.group] = g;
    if (missed.length) misses.push({ id: c.id, group: c.group, misses: missed.length, selected: missed.map(r => r.selected) });
  }
  return { groups, misses };
}
