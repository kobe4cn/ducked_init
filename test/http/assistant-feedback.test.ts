// test/http/assistant-feedback.test.ts —— 助手回复的「这次回答不对」反馈（#1506，#1458 拆分 2）经 /assistant 的 HTTP 接缝：
// 本人对自己对话里任一助手回复提交 { reason, note? }（reason 走白名单、note 服务端去空白与截断），存进该轮 assistant 消息
// （随对话加密保存，库里没有 note 明文）并记审计（不记 note 原文，ADR-0043）；同一条再提交覆盖旧的；
// 被分享人只读：读回能看到已提交的反馈、自己提交 403；别人与不存在的 id 404；index 越界 / 指向 user 消息 / reason 非法 400；
// 提交不更新 updatedAt（对话列表不因此重排）
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../app/.server/db/client';
import { assistantConversations, auditLogs } from '../../app/.server/db/schema';
import { appendInterpretation, appendTurn, ASSISTANT_CONTEXT } from '../../app/.server/assistant/conversations';
import { decryptForTenant } from '../../app/.server/secrets';
import { memberOf, newTenant } from '../pipeline/fixtures';
import { platformDefault } from '../pipeline/llm-fixtures';
import { loginAs, resetDb, startApp, type Client, type TestApp } from './harness';

let app: TestApp;
beforeAll(async () => { app = await startApp(); });
afterAll(async () => { await app?.close(); await closeDb(); });
beforeEach(async () => {
  await resetDb();
  platformDefault();
});
afterEach(() => vi.unstubAllEnvs());

const post = (client: Client, body: unknown) =>
  client.request('/assistant', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function analystAndPeer() {
  const acme = await newTenant('acme');
  const analyst = await memberOf(acme, 'analyst@acme.com', 'analyst');
  await memberOf(acme, 'viewer@acme.com', 'viewer');
  return { acme, analyst, client: await loginAs(app, 'analyst@acme.com'), peer: await loginAs(app, 'viewer@acme.com') };
}

describe('助手回答的「这次回答不对」反馈', () => {
  it('本人提交后读回该消息带 feedback（note 去首尾空白）、再提交覆盖；被分享人读得到但提交 403；别人与不存在的 id 404；index 越界 / 指向 user 消息 / reason 非法 400', async () => {
    const { acme, analyst, client, peer } = await analystAndPeer();
    // 直接种一轮问答（不经模型）：反馈只落在已存下的 assistant 消息上
    const id = await appendTurn(analyst, null, { userText: '近 30 天的营收', reply: '营收按哪个口径算？', toolsUsed: ['catalog_search'] });

    const before = await (await client.get('/assistant')).json();
    const first = await post(client, { intent: 'feedback', conversationId: id, index: 1, reason: 'needless_clarify', note: '  目录里只有一个营收，不该追问  ' });
    expect(first.status).toBe(200);
    const { feedback } = await first.json();
    expect(feedback).toEqual({ reason: 'needless_clarify', note: '目录里只有一个营收，不该追问', at: expect.any(String) });
    const own = await (await client.get(`/assistant?id=${id}`)).json();
    expect(own.conversation.messages[0].feedback).toBeUndefined();
    expect(own.conversation.messages[1].feedback).toEqual(feedback);

    // 同一条再提交覆盖旧的：reason 变了、这次不带 note 就没有 note
    const second = await post(client, { intent: 'feedback', conversationId: id, index: 1, reason: 'no_plan' });
    expect(await second.json()).toEqual({ ok: true, feedback: { reason: 'no_plan', at: expect.any(String) } });
    const after = await (await client.get(`/assistant?id=${id}`)).json();
    expect(after.conversation.messages[1].feedback).toEqual({ reason: 'no_plan', at: expect.any(String) });

    // 分享给同租户成员：读回能看到已提交的反馈，自己提交 403
    expect((await post(client, { intent: 'share', conversationId: id, email: 'viewer@acme.com' })).status).toBe(200);
    const seen = await (await peer.get(`/assistant?id=${id}`)).json();
    expect(seen.conversation.messages[1].feedback.reason).toBe('no_plan');
    expect((await post(peer, { intent: 'feedback', conversationId: id, index: 1, reason: 'other' })).status).toBe(403);

    // 第三人（含管理员）与不存在的 id：404，库里也没写进去
    const stranger = await loginAs(app, 'admin@acme.com');
    expect((await post(stranger, { intent: 'feedback', conversationId: id, index: 1, reason: 'other' })).status).toBe(404);
    const ghost = await post(client, { intent: 'feedback', conversationId: crypto.randomUUID(), index: 1, reason: 'other' });
    expect(ghost.status).toBe(404);

    // index 越界、不是整数、指向 user 消息，reason 不在白名单，缺对话：400
    for (const body of [
      { intent: 'feedback', conversationId: id, index: 2, reason: 'other' },
      { intent: 'feedback', conversationId: id, index: -1, reason: 'other' },
      { intent: 'feedback', conversationId: id, index: 1.5, reason: 'other' },
      { intent: 'feedback', conversationId: id, index: 0, reason: 'other' },
      { intent: 'feedback', conversationId: id, index: 1, reason: 'wrong' },
      { intent: 'feedback', conversationId: id, index: 1, reason: 'other', note: 42 },
      { intent: 'feedback', index: 1, reason: 'other' },
    ]) expect((await post(client, body)).status).toBe(400);

    // 提交不更新 updatedAt：列表里的时间与提交前一致（反馈不算对话内容）
    const list = await (await client.get('/assistant')).json();
    expect(list.mine).toEqual(before.mine);

    // 审计：两次提交各记一条，detail 只有 { index, reason }，没有 note 原文
    const audits = await getDb().select().from(auditLogs).where(and(eq(auditLogs.tenantId, acme), eq(auditLogs.action, 'assistant.feedback')));
    expect(audits.map(a => [a.actorEmail, a.targetId, a.detail])).toEqual([
      ['analyst@acme.com', id, { index: 1, reason: 'needless_clarify' }],
      ['analyst@acme.com', id, { index: 1, reason: 'no_plan' }],
    ]);
    expect(JSON.stringify(audits)).not.toContain('不该追问');

    // 库里只有密文：note 与原因文字都不在 sealed 里；解密后的消息体里有 feedback
    const [row] = await getDb().select().from(assistantConversations).where(eq(assistantConversations.id, id));
    expect(row.sealed).not.toContain('不该追问');
    expect(row.sealed).not.toContain('needless_clarify');
    const stored = JSON.parse((await decryptForTenant(acme, ASSISTANT_CONTEXT, row.sealed)).body).messages[1];
    expect(stored.feedback).toEqual({ reason: 'no_plan', at: expect.any(String) });
  });

  it('工作台解读写进来的 assistant 消息也能反馈；超过 200 字的 note 截到 200 字、只剩空白的不存', async () => {
    const { analyst, client } = await analystAndPeer();
    const id = await appendInterpretation(analyst, null, { sql: 'SELECT 1 AS n', rows: 1, columns: ['n'] }, '这一列是常数');
    const res = await post(client, { intent: 'feedback', conversationId: id, index: 1, reason: 'wrong_definition', note: '长'.repeat(230) });
    expect(res.status).toBe(200);
    expect((await res.json()).feedback.note).toHaveLength(200);
    // 只剩空白的备注不存
    const blank = await post(client, { intent: 'feedback', conversationId: id, index: 1, reason: 'other', note: '   ' });
    expect(await blank.json()).toEqual({ ok: true, feedback: { reason: 'other', at: expect.any(String) } });
  });
});
