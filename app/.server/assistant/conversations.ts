// app/.server/assistant/conversations.ts —— AI 助手对话的保存与只读分享（ADR-0043）。
// 对话按成员存在 platform.assistant_conversations：标题与消息用租户数据密钥加密后存一个字段（ADR-0009），表里没有明文。
// 消息只有成员与助手的文字和用过的工具名，不存工具输出、不存查询结果行；工作台的结果解读另存 SQL、行数与发送的列名（query）；
// 解读那条 assistant 消息标 source: 'interpretation'（#1259），续写时以引用形式（user 角色、<interpretation> 边界）发给模型，不当作助手说过的话。
// 分析计划（ADR-0050）随校验它的那轮 assistant 消息保存（plan）：只存计划本身（条目 id、版本与语义哈希），不存检索结果与工具原文（ADR-0043）；
// 本轮 prefill_workbench 通过校验的 SQL 也随那条 assistant 消息保存（workbenchSql），只存进加密的消息体、不写进 content（content 会作为历史发给模型）。
// 歧义追问的结构化候选（⑥-3，ADR-0047）随判出歧义的那轮 assistant 消息保存（choices：词与候选条目 id，名称读时按读者目录组装，#539）；
// 说法未命中时同一字段存 kind: 'missing' 的候选组（⑥-5，候选是按名称、描述检索最接近的 metric / tag / entity / field 条目）；
// 点选候选回答时服务端生成的 user 消息带 chosen（词与所选条目 id，ADR-0046），下一张票按它生成知识提案。只有本人能读、续写与分享；
// 被分享人（同租户成员）只能读。按 id 访问别人没分享给自己的对话一律 404（管理员也一样）。
// 「这次回答不对」反馈（#1506）随该轮 assistant 消息加密保存（feedback），不进发给模型的历史（historyTurns 不取它）；
// 成员被移出租户时，其对话与分享经外键级联删除
import { and, desc, eq } from 'drizzle-orm';
import type { AnalysisPlan } from '../catalog/plan';
import { recordAudit, type Tx } from '../audit';
import type { CurrentMember } from '../auth';
import { getDb } from '../db/client';
import { assistantConversations, assistantConversationShares, members } from '../db/schema';
import { decryptForTenant, encryptForTenant } from '../secrets';
import { normalizeEmail, UUID } from '../tenants';
import { MAX_CONTENT, type ChatTurn } from './loop';

export const ASSISTANT_CONTEXT = 'assistant.conversation';
/** 列表最多列出的对话数 */
const LIST_LIMIT = 50;
const TITLE_LENGTH = 40;
/** 解读对话的标题里 SQL 的字数 */
const SQL_TITLE_LENGTH = 30;

export class ConversationError extends Error {
  constructor(message: string, readonly status: 400 | 403 | 404) { super(message); }
}

/** 工作台结果解读的查询：SQL、发给模型服务的行数与列名，不含取值 */
export interface InterpretedQuery { sql: string; rows: number; columns: string[] }
/** 追问候选组：歧义追问（⑥-3，不带 kind）或说法未命中的候选（⑥-5，kind: 'missing'），只存词与候选条目 id */
export interface ChoiceGroup { term: string; candidates: string[]; kind?: 'missing' }
/** 「这次回答不对」的原因（#1506）：依次对应 不该追问 / 没出计划 / 口径不对 / 其他 */
export const FEEDBACK_REASONS = ['needless_clarify', 'no_plan', 'wrong_definition', 'other'] as const;
export type FeedbackReason = typeof FEEDBACK_REASONS[number];
/** 「这次回答不对」的反馈（#1506，#1458 拆分 2）：成员对某一条助手回复的标注，存进那条 assistant 消息供采题；note 去首尾空白、最多 200 字 */
export interface MessageFeedback { reason: FeedbackReason; note?: string; at: string }
/** note 的上限（route 组装 feedback 时截断用；面板的输入框同样限制 200 字） */
export const FEEDBACK_NOTE_MAX = 200;
export interface StoredMessage {
  role: 'user' | 'assistant'; content: string; toolsUsed?: string[]; query?: InterpretedQuery; plan?: AnalysisPlan; workbenchSql?: string;
  /** 「这次回答不对」的反馈（#1506）：只有本人能提交、可覆盖；旧消息没有这个字段 */
  feedback?: MessageFeedback;
  /** 那一轮最后一次 catalog_search 判为歧义（⑥-3）或说法未命中（⑥-5）的追问候选：只存词与候选条目 id，读回时按读者自己的目录组装成带名称的视图 */
  choices?: ChoiceGroup[];
  /** 点选候选回答的那条 user 消息带的选择（⑥-3 / ⑥-5，ADR-0046：用户的回答只当数据，content 由服务端按它生成） */
  chosen?: { term: string; entryId: string; kind?: 'missing' };
  /** 工作台结果解读写进来的 assistant 消息（#1259）：存储与面板仍是 assistant，发给模型时改成引用（user 角色、包在 <interpretation> 里） */
  source?: 'interpretation';
}
interface SealedBody { title: string; messages: StoredMessage[] }
export interface ConversationSummary { id: string; title: string; updatedAt: Date }
export interface Conversation extends SealedBody {
  id: string;
  /** 是不是本人的对话：只有本人能续写与分享 */
  owned: boolean;
  /** 本人的对话分享给了谁（邮箱）；被分享人看到的是空列表 */
  sharedWith: string[];
}

const NOT_FOUND = () => new ConversationError('没有这个对话', 404);

async function unseal(tenantId: string, sealed: string): Promise<SealedBody> {
  return JSON.parse((await decryptForTenant(tenantId, ASSISTANT_CONTEXT, sealed)).body);
}

const seal = (tenantId: string, body: SealedBody) => encryptForTenant(tenantId, ASSISTANT_CONTEXT, { body: JSON.stringify(body) });

/** 按 rows 的顺序解密出标题，其余字段原样带上 */
async function summaries<T extends { id: string; sealed: string; updatedAt: Date }>(tenantId: string, rows: T[]) {
  return Promise.all(rows.map(async ({ sealed, ...rest }) => ({ ...rest, title: (await unseal(tenantId, sealed)).title })));
}

const SUMMARY_COLUMNS = { id: assistantConversations.id, sealed: assistantConversations.sealed, updatedAt: assistantConversations.updatedAt };

/** 自己最近更新的 LIST_LIMIT 个对话 */
export async function listMyConversations(actor: CurrentMember): Promise<ConversationSummary[]> {
  const rows = await getDb().select(SUMMARY_COLUMNS)
    .from(assistantConversations)
    .where(and(eq(assistantConversations.tenantId, actor.tenant.id), eq(assistantConversations.memberId, actor.memberId)))
    .orderBy(desc(assistantConversations.updatedAt)).limit(LIST_LIMIT);
  return summaries(actor.tenant.id, rows);
}

/** 别人分享给自己的最近更新的 LIST_LIMIT 个对话，带主人的邮箱 */
export async function listSharedWithMe(actor: CurrentMember): Promise<(ConversationSummary & { owner: string })[]> {
  const rows = await getDb().select({ ...SUMMARY_COLUMNS, owner: members.email })
    .from(assistantConversationShares)
    .innerJoin(assistantConversations, eq(assistantConversations.id, assistantConversationShares.conversationId))
    .innerJoin(members, eq(members.id, assistantConversations.memberId))
    .where(and(eq(assistantConversationShares.memberId, actor.memberId), eq(assistantConversations.tenantId, actor.tenant.id)))
    .orderBy(desc(assistantConversations.updatedAt)).limit(LIST_LIMIT);
  return summaries(actor.tenant.id, rows);
}

/** 读对话 id：本人或被分享人可读，否则（包括管理员、其他租户、id 不合法）404 */
export async function readConversation(actor: CurrentMember, id: string): Promise<Conversation> {
  if (!UUID.test(id)) throw NOT_FOUND();
  const db = getDb();
  const [row] = await db.select().from(assistantConversations)
    .where(and(eq(assistantConversations.id, id), eq(assistantConversations.tenantId, actor.tenant.id)));
  if (!row) throw NOT_FOUND();
  const owned = row.memberId === actor.memberId;
  const shares = await db.select({ memberId: members.id, email: members.email }).from(assistantConversationShares)
    .innerJoin(members, eq(members.id, assistantConversationShares.memberId))
    .where(eq(assistantConversationShares.conversationId, id));
  if (!owned && !shares.some(s => s.memberId === actor.memberId)) throw NOT_FOUND();
  return { id, owned, sharedWith: owned ? shares.map(s => s.email).sort() : [], ...await unseal(actor.tenant.id, row.sealed) };
}

/** appendTurn 的一轮问答：plan / workbenchSql / choices 随 assistant 消息、chosen 随 user 消息加密保存（⑥-3 / ⑥-5） */
export interface TurnInput {
  userText: string; reply: string; toolsUsed: string[];
  plan?: AnalysisPlan; workbenchSql?: string; choices?: ChoiceGroup[]; chosen?: { term: string; entryId: string; kind?: 'missing' };
}

/**
 * 把一轮问答（成员的问题、助手的答复与用过的工具名）记进自己的对话 id；id 为 null 时新建，标题取问题的前 TITLE_LENGTH 字。
 * plan 是本轮 validate_plan 收到的最后一份结构合法的计划（ADR-0050），workbenchSql 是本轮 prefill_workbench 通过校验的 SQL（#437），
 * choices 是本轮最后一次 catalog_search 判为歧义的追问候选（⑥-3），chosen 是点选候选回答时记在 user 消息上的选择（⑥-3），
 * 都随消息加密保存。返回对话 id。不是自己的对话时 404（被分享人也不能续写）
 */
export async function appendTurn(actor: CurrentMember, id: string | null, turn: TurnInput): Promise<string> {
  const { userText, reply, toolsUsed, plan, workbenchSql, choices, chosen } = turn;
  return appendMessages(actor, id, titleOf(userText, TITLE_LENGTH) || '新对话', [
    { role: 'user', content: userText.slice(0, MAX_CONTENT), ...(chosen ? { chosen } : {}) },
    { role: 'assistant', content: reply.slice(0, MAX_CONTENT), toolsUsed, ...(plan ? { plan } : {}), ...(workbenchSql ? { workbenchSql } : {}), ...(choices ? { choices } : {}) },
  ]);
}

/** 最后一条 assistant 消息的追问候选（⑥-3 歧义 / ⑥-5 未命中）：路由核对 /assistant 的 choice 入参用，词从这里反查（不收客户端传来的词或候选列表） */
export function lastChoices(conversation: Conversation): ChoiceGroup[] | undefined {
  for (let i = conversation.messages.length - 1; i >= 0; i--) {
    if (conversation.messages[i]!.role === 'assistant') return conversation.messages[i]!.choices;
  }
  return undefined;
}

/**
 * 把工作台的一次结果解读记进自己的对话 id（ADR-0043）：成员消息带 query（SQL、行数与列名），内容里也写上 SQL，
 * 在侧栏续写时模型能看到；助手消息是解读文字。不存结果行。id 为 null 时新建，标题是「解读：」加 SQL 的前 SQL_TITLE_LENGTH 字。
 * 返回对话 id。不是自己的对话时 404
 */
export async function appendInterpretation(actor: CurrentMember, id: string | null, query: InterpretedQuery, text: string): Promise<string> {
  const sql = query.sql.trim();
  const prefix = '请解读这段查询的结果：\n```sql\n';
  const suffix = '\n```';
  return appendMessages(actor, id, `解读：${titleOf(sql, SQL_TITLE_LENGTH)}`, [
    // 截的是 SQL，代码块照样闭合
    { role: 'user', content: `${prefix}${sql.slice(0, MAX_CONTENT - prefix.length - suffix.length)}${suffix}`, query },
    { role: 'assistant', content: text.slice(0, MAX_CONTENT), source: 'interpretation' },
  ]);
}

/**
 * 保存的对话转成发给模型的最近 keep 条历史（#1259）：解读标上 source: 'interpretation'，assistantTurn 会把它改成引用发出。
 * 旧对话里的解读没有 source，按「前一条 user 带 query」认出来；所以先在完整消息上标记再切片，切片切掉前一条也不丢标记
 */
export function historyTurns(messages: StoredMessage[], keep: number): ChatTurn[] {
  return messages.map(({ role, content, source }, i): ChatTurn =>
    source === 'interpretation' || (role === 'assistant' && messages[i - 1]?.query)
      ? { role, content, source: 'interpretation' }
      : { role, content }).slice(-keep);
}

/** 标题：text 合并空白后的前 length 字 */
const titleOf = (text: string, length: number) => text.trim().replace(/\s+/g, ' ').slice(0, length);

/** 确认 id 是自己的对话（不锁行），不是自己的或没有时 404。请求模型服务之前先校验，免得结果已经发出去才报错 */
export async function assertOwnConversation(actor: CurrentMember, id: string): Promise<void> {
  if (!UUID.test(id)) throw NOT_FOUND();
  const [row] = await getDb().select({ id: assistantConversations.id }).from(assistantConversations)
    .where(and(eq(assistantConversations.id, id), eq(assistantConversations.tenantId, actor.tenant.id), eq(assistantConversations.memberId, actor.memberId)));
  if (!row) throw NOT_FOUND();
}

/** 把 turn 追加到自己的对话 id；id 为 null 时以 title 新建。返回对话 id */
async function appendMessages(actor: CurrentMember, id: string | null, title: string, turn: StoredMessage[]): Promise<string> {
  const tenantId = actor.tenant.id;
  const db = getDb();
  if (id === null) {
    const [row] = await db.insert(assistantConversations)
      .values({ tenantId, memberId: actor.memberId, sealed: await seal(tenantId, { title, messages: turn }) })
      .returning({ id: assistantConversations.id });
    return row.id;
  }
  return db.transaction(async tx => {
    const row = await ownConversation(tx, actor, id);
    const body = await unseal(tenantId, row.sealed);
    await tx.update(assistantConversations)
      .set({ sealed: await seal(tenantId, { ...body, messages: [...body.messages, ...turn] }), updatedAt: new Date() })
      .where(eq(assistantConversations.id, id));
    return id;
  });
}

/**
 * 把成员对对话 id 里第 index 条 assistant 消息的「这次回答不对」反馈存进那条消息（#1506）：覆盖旧的，随对话加密保存，
 * 不更新 updatedAt（反馈不算对话内容，列表不因此重排）。每次提交记一条审计 assistant.feedback（只记 index 与 reason，不记 note 原文，
 * ADR-0043）。整个读改写在 ownConversation 锁住的同一个事务里，与并发续写互斥。不是自己的对话 404；
 * index 越界或指向 user 消息也 404（与 route 的前置校验同一判据，锁内重查防并发续写改掉下标）
 */
export async function setFeedback(actor: CurrentMember, id: string, index: number, feedback: MessageFeedback): Promise<void> {
  const tenantId = actor.tenant.id;
  await getDb().transaction(async tx => {
    const row = await ownConversation(tx, actor, id);
    const body = await unseal(tenantId, row.sealed);
    const message = body.messages[index];
    if (message?.role !== 'assistant') throw NOT_FOUND();
    message.feedback = feedback;
    await tx.update(assistantConversations)
      .set({ sealed: await seal(tenantId, body) })
      .where(eq(assistantConversations.id, id));
    await recordAudit(tx, { tenantId, actor, action: 'assistant.feedback', targetType: 'assistant_conversation', targetId: id, detail: { index, reason: feedback.reason } });
  });
}

// 分享与撤销照 workbench.ts 的 shareSandboxTable / unshareSandboxTable（锁住自己的行 → 按邮箱找本租户成员 → 增删分享行 → 记审计），
// memberByEmail 也与那边相同：再有第三处只读分享时，把这副骨架抽成共用的模块（深化候选）
/**
 * 把自己的对话 id 只读分享给本租户成员 email（已分享过时不变、不再记审计），记审计；返回规范化后的邮箱。
 * 不是自己的对话 404；对方不是本租户成员或是自己 400
 */
export async function shareConversation(actor: CurrentMember, id: string, email: string) {
  const target = normalizeEmail(email);
  await getDb().transaction(async tx => {
    await ownConversation(tx, actor, id);
    const member = await memberByEmail(tx, actor, target);
    if (member.id === actor.memberId) throw new ConversationError('不用分享给自己', 400);
    const inserted = await tx.insert(assistantConversationShares).values({ conversationId: id, memberId: member.id }).onConflictDoNothing().returning();
    if (inserted.length) await recordAudit(tx, { tenantId: actor.tenant.id, actor, action: 'assistant.conversation_shared', targetType: 'assistant_conversation', targetId: id, detail: { member: target } });
  });
  return target;
}

/** 撤销把自己的对话 id 分享给 email，记审计；返回规范化后的邮箱。不是自己的对话 404，没有分享给对方 400 */
export async function unshareConversation(actor: CurrentMember, id: string, email: string) {
  const target = normalizeEmail(email);
  await getDb().transaction(async tx => {
    await ownConversation(tx, actor, id);
    const member = await memberByEmail(tx, actor, target);
    const deleted = await tx.delete(assistantConversationShares)
      .where(and(eq(assistantConversationShares.conversationId, id), eq(assistantConversationShares.memberId, member.id))).returning();
    if (!deleted.length) throw new ConversationError(`这个对话没有分享给 ${target}`, 400);
    await recordAudit(tx, { tenantId: actor.tenant.id, actor, action: 'assistant.conversation_unshared', targetType: 'assistant_conversation', targetId: id, detail: { member: target } });
  });
  return target;
}

/** 自己的对话 id（锁住这一行，续写互斥）；不是自己的或没有时 404 */
async function ownConversation(tx: Tx, actor: CurrentMember, id: string) {
  if (!UUID.test(id)) throw NOT_FOUND();
  const [row] = await tx.select({ sealed: assistantConversations.sealed }).from(assistantConversations)
    .where(and(eq(assistantConversations.id, id), eq(assistantConversations.tenantId, actor.tenant.id), eq(assistantConversations.memberId, actor.memberId)))
    .for('update');
  if (!row) throw NOT_FOUND();
  return row;
}

/** 本租户邮箱为 email 的成员；没有时（包括其他租户的成员）400 */
async function memberByEmail(tx: Tx, actor: CurrentMember, email: string) {
  const [member] = await tx.select({ id: members.id }).from(members)
    .where(and(eq(members.tenantId, actor.tenant.id), eq(members.email, email)));
  if (!member) throw new ConversationError(`本租户没有成员 ${email}`, 400);
  return member;
}
