// scripts/eval-requirements/collect.ts —— 从测试租户对话采评测候选题的纯函数（#1505，#1458 拆分 1）：
// 按 #1458 决定的三类信号（①多余追问、②检索了却没出计划卡、③假设被纠正）从存下来的对话里抽题，输出待人工标注的候选。
// 判定口径见 #1505 的 sandcastle:decided 评论：存下来的计划不带校验结果，status 只能给近似值（标注时以人工判断为准）；
// 存下来的数据里没有 searched，②按 missedPlan({ searched: false }) 判——只认用过 validate_plan / catalog_overview 且没走
// 起草类工具的轮次，免得只走 catalog_search 的知识问答被误报成「没出计划卡」；解读轮（原话是 SQL）整轮跳过。
// 纯函数：不连库、不碰文件系统，读库的部分由入口（scripts/eval-collect.ts）注入 load。
// 不 import conversation.ts 拿 EVAL_TENANT_SLUG：它顶层 import conversation-env.ts（会把连接切到测试库），值导入会把副作用带进来
// （baseline.ts 同样的坑），白名单里的 eval-requirements 与它同值，这里写字面量
import { missedPlan } from '../../app/.server/assistant/no-plan';
import type { AnalysisPlan, PlanMode, PlanStatus } from '../../app/.server/catalog/plan';
import type { StoredMessage } from '../../app/.server/assistant/conversations';
import { CONVERSATION_CASES, type ConversationCase } from './conversation-cases';

/** 只读这三个租户的对话（#1458 的隐私决定：客户租户一律不读），写死在代码里，不提供命令行参数扩展 */
export const ALLOWED_TENANT_SLUGS = ['fmcglab', 'crmlab-smoke', 'eval-requirements'] as const;

/** 三类信号（#1458）：①多余追问、②没出计划卡、③假设被纠正 */
export type SignalKind = 'over_clarify' | 'no_plan' | 'assumption_corrected';

/** 一条候选题在一轮里的部分（detectSignals 的输出）：tenant / conversationId 由 collectCandidates 补上 */
export interface TurnCandidate {
  signal: SignalKind;
  /** 轮次编号：从 0 开始，按 user/assistant 成对递增 */
  turn: number;
  /** 成员本轮的原话（已遮邮箱与手机号） */
  question: string;
  /** 计划卡的近似结构（status 是近似值，以人工标注为准）；没出计划卡的轮次为 null。
   *  只留 mode / status / selected / excluded 的条目 id / questions / assumptions，不带助手回复全文、工具输出与 rationale / reason / request / steps */
  plan: {
    mode: PlanMode;
    status: PlanStatus | null;
    selected: string[];
    excluded: string[];
    questions: string[];
    assumptions: { text: string; confirmed: boolean }[];
  } | null;
  /** 与现有对话评测题重复时的题 id（markExisting 填） */
  duplicateOf?: string;
}

/** 一条候选题：信号类别、原话、计划结构、来自哪个租户的哪条对话第几轮 */
export interface Candidate extends TurnCandidate { tenant: string; conversationId: string }

/** 采到候选的一条对话快照：入口脚本解密 sealed 后交给 collectCandidates */
export interface ConversationSnapshot { conversationId: string; updatedAt: Date; messages: StoredMessage[] }

/** 邮箱（不锚定的全局匹配）：参照 TEXT_FORMATS.email，但那条是整串锚定的登记表校验，这里要替换自由文本里的任何一段 */
const EMAIL_RE = /[^@\s]+@[^@\s]+\.[^@\s]+/g;
/** 大陆手机号（不锚定）：参照 TEXT_FORMATS.mobile。前后不能再是数字（订单号、时间戳这类更长的数字串不遮），
 *  国家码前缀允许 +86 / 86 后跟一个空格或连字符（自由文本里常见「+86 138…」的写法） */
const MOBILE_RE = /(?<!\d)(?:\+?86[ -]?)?1[3-9]\d{9}(?!\d)/g;

/** 遮掉原话里的邮箱与大陆手机号（#1458 的隐私决定：候选题只留成员原话，联系方式不留） */
export function maskPii(text: string): string {
  return text.replace(EMAIL_RE, '[邮箱]').replace(MOBILE_RE, '[手机号]');
}

/** 成员被追问后直接照默认口径走（①的判定）：回「按默认」之类或点选了候选（chosen），都没给新信息 */
const DEFAULT_ANSWER = /按默认|默认口径|默认的|就用默认/;
/** 纯肯定答复（③的跳过条件）：成员只是确认了假设、没改口径 */
const AFFIRMATIVE = /^\s*(好|好的|可以|对|是的?|没问题|确认|行|ok|嗯)[。！!.,，\s]*$/i;

/** 存下来的计划没有校验结果（status 只在运行时由 validate_plan 给出）：mode 是 clarify、带问题或带追问候选组就近似成
 *  needs_clarification，unsupported 照写，其余（valid 类）写 null */
const approximateStatus = (p: AnalysisPlan, choices?: StoredMessage['choices']): PlanStatus | null =>
  p.mode === 'clarify' || p.questions.length > 0 || (choices?.length ?? 0) > 0
    ? 'needs_clarification'
    : p.mode === 'unsupported' ? 'unsupported' : null;

/** 计划投影成候选里允许带的字段：条目只留 id，排除项不带 reason，假设不带 evidenceId */
const planOf = (p: AnalysisPlan, choices?: StoredMessage['choices']): Candidate['plan'] => ({
  mode: p.mode,
  status: approximateStatus(p, choices),
  selected: p.selected.map(s => s.id),
  excluded: (p.excluded ?? []).map(e => e.id),
  questions: [...p.questions],
  assumptions: p.assumptions.map(({ text, confirmed }) => ({ text, confirmed })),
});

interface Turn { user: StoredMessage; assistant?: StoredMessage }

/** 按 user/assistant 成对切轮（appendTurn / appendInterpretation 每轮固定写一条 user 加一条 assistant），
 *  轮次编号就是对的序号；开头就是 assistant 或一条 user 后连续两条 assistant 的畸形数据存储层不会写出，忽略多余的那条 */
const pairTurns = (messages: StoredMessage[]): Turn[] => {
  const turns: Turn[] = [];
  for (const m of messages) {
    if (m.role === 'user') turns.push({ user: m });
    else if (turns.length > 0 && turns.at(-1)!.assistant === undefined) turns.at(-1)!.assistant = m;
  }
  return turns;
};

/** 从一条对话的消息里抽候选（纯函数）。解读轮（user 带 query 或 assistant 标 source: 'interpretation'）整轮跳过——原话是 SQL；
 *  ①③ 都看下一轮 user 消息判断成员的反应，一轮命中多类信号时各出一条。原话已遮邮箱与手机号 */
export function detectSignals(messages: StoredMessage[]): TurnCandidate[] {
  const turns = pairTurns(messages);
  const out: TurnCandidate[] = [];
  turns.forEach(({ user, assistant }, turn) => {
    if (!assistant || user.query !== undefined || assistant.source === 'interpretation') return;
    const p = assistant.plan;
    const next = turns[turn + 1]?.user;
    const base = { turn, question: maskPii(user.content) };
    // ①多余追问：本轮计划要追问（mode / questions / choices 任一），成员下一条却照默认口径走（回「按默认」或点选候选）——追问是多余的
    if (p && (p.mode === 'clarify' || p.questions.length > 0 || (assistant.choices?.length ?? 0) > 0)
      && next && (next.chosen ?? DEFAULT_ANSWER.test(next.content))) {
      out.push({ signal: 'over_clarify', ...base, plan: planOf(p, assistant.choices) });
    }
    // ②没出计划卡：没出计划却用过 validate_plan / catalog_overview、也没走起草类工具（missedPlan 的 searched 按 false 算：
    //    存下来的数据里没有 searched，只走 catalog_search 的知识问答轮因此不算，宁可漏几条检索后只回文字的）
    if (!p && missedPlan({ toolsUsed: assistant.toolsUsed ?? [], searched: false, planned: false })) {
      out.push({ signal: 'no_plan', ...base, plan: null });
    }
    // ③假设被纠正：计划带未确认假设，成员下一条不是纯肯定答复、也没点选候选——按改了口径收，宁多收几条交给人工筛
    if (p && p.assumptions.some(a => a.confirmed === false) && next && !next.chosen && !AFFIRMATIVE.test(next.content)) {
      out.push({ signal: 'assumption_corrected', ...base, plan: planOf(p, assistant.choices) });
    }
  });
  return out;
}

/** 原话的规范化键：遮敏（防御性再遮一次）、去首尾空白、折叠连续空白 */
const questionKey = (question: string) => maskPii(question).trim().replace(/\s+/g, ' ');

/** 按原话去重：同一道题保留 updatedAt 最新的一次（采题以最近的行为准）；交回的候选不带 updatedAt（输出文件里没有这一项） */
export function dedupe(cands: (Candidate & { updatedAt: Date })[]): Candidate[] {
  const latest = new Map<string, Candidate & { updatedAt: Date }>();
  for (const c of cands) {
    const key = questionKey(c.question);
    const prev = latest.get(key);
    if (!prev || prev.updatedAt < c.updatedAt) latest.set(key, c);
  }
  return [...latest.values()].map(({ updatedAt, ...cand }) => cand);
}

/** 标出与现有对话评测题重复的候选：原话规范化后等于某道 ConversationCase.question 时带 duplicateOf: 题 id（人工标注不用重复收） */
export function markExisting(cands: Candidate[], cases: ConversationCase[] = CONVERSATION_CASES): Candidate[] {
  const existing = new Map(cases.map(c => [questionKey(c.question), c.id]));
  return cands.map(c => {
    const duplicateOf = existing.get(questionKey(c.question));
    return duplicateOf ? { ...c, duplicateOf } : c;
  });
}

/** 采集：只对白名单租户逐个调注入的 load（返回 null 表示租户不在当前库，跳过）→ 抽信号 → 去重 → 标重复。
 *  读库靠注入，单测能断言只读白名单租户 */
export async function collectCandidates(deps: { load: (slug: string) => Promise<ConversationSnapshot[] | null> }): Promise<Candidate[]> {
  const found: (Candidate & { updatedAt: Date })[] = [];
  for (const slug of ALLOWED_TENANT_SLUGS) {
    const conversations = await deps.load(slug);
    if (!conversations) continue;
    for (const { conversationId, updatedAt, messages } of conversations) {
      for (const t of detectSignals(messages)) found.push({ ...t, tenant: slug, conversationId, updatedAt });
    }
  }
  return markExisting(dedupe(found));
}
