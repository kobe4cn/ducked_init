// scripts/fmcg-seed/business-notes.ts 的 applyBusinessNotes：setup.ts 的 knowledge 步把 business-notes.yaml 里的实体业务说明写进租户（#1569）。
// 写入后业务知识页（knowledgePanel 的 note.current）能看到说明；再跑一次已是同一内容、一条不写，business_notes 行数不变（幂等）
// #1582 起共 4 条：order 的已支付 / 时间口径，加上挂在 customer、membership、event 上的活跃会员口径（正文相同）
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb } from '../../app/.server/db/client';
import { businessNotes } from '../../app/.server/db/schema';
import { knowledgePanel } from '../../app/.server/knowledge/panel';
import { applyBusinessNotes } from '../../scripts/fmcg-seed/business-notes';
import { resetDb } from '../http/harness';
import { memberOf, newTenant } from './fixtures';

afterAll(async () => { await closeDb(); });
beforeEach(async () => { await resetDb(); });

describe('applyBusinessNotes', () => {
  it('把实体业务说明写进租户（order 一条 + 活跃会员三条）：knowledgePanel 的 note.current 带已支付口径（paid、shipped、completed、已付款）和时间口径（下单时间 created_at）', async () => {
    const acme = await newTenant('acme');
    const an = await memberOf(acme, 'an@acme.com', 'analyst');
    expect(await applyBusinessNotes(an)).toBe(4);
    const { note } = await knowledgePanel(an, 'entity:order');
    expect(note.current).toContain('paid');
    expect(note.current).toContain('shipped');
    expect(note.current).toContain('completed');
    expect(note.current).toContain('已付款');
    // #1574 时间口径：按月 / 按时间段统计默认按下单时间归属，明说按支付时间才用 paid_at
    expect(note.current).toContain('created_at');
    expect(note.current).toContain('paid_at');
    expect(note.current).toContain('下单时间');
    // 标准层的 order 没有 test_store 字段，说明里不能提它（照写会让模型拼出 WHERE NOT test_store）
    expect(note.current).not.toContain('test_store');
    // 写的是实体说明（target_id 非空，entity / field 留空）；活跃会员的三条另有 it 查，这里只取 order 那行
    const [row] = await getDb().select().from(businessNotes).where(and(eq(businessNotes.tenantId, acme), eq(businessNotes.targetId, 'entity:order')));
    expect(row!.targetId).toBe('entity:order');
    expect(row!.entity).toBeNull();
    expect(row!.field).toBeNull();
  });

  it('活跃会员口径挂在 customer、membership、event 三个实体上，正文相同：近 N 天（默认 30 天）有已支付订单，与登录活跃区分', async () => {
    const acme = await newTenant('acme');
    const an = await memberOf(acme, 'an@acme.com', 'analyst');
    expect(await applyBusinessNotes(an)).toBe(4);
    let current = '';
    for (const target of ['entity:customer', 'entity:membership', 'entity:event']) {
      const { note } = await knowledgePanel(an, target);
      // 近 N 天（默认 30 天）有已支付订单：按 order.customer_id 去重，时间按 order.created_at
      expect(note.current).toContain('活跃会员');
      expect(note.current).toContain('30 天');
      expect(note.current).toContain('已支付');
      expect(note.current).toContain('customer_id');
      expect(note.current).toContain('created_at');
      // 「活跃用户（登录）」是另一个概念：event 里 event_type 为 login 的登录事件
      expect(note.current).toContain('login');
      // 标准层没有 test_store 字段，说明里不能提它
      expect(note.current).not.toContain('test_store');
      if (current) expect(note.current).toBe(current);
      current = note.current;
    }
  });

  it('重跑幂等：已是同一内容的说明一条不写，business_notes 行数不变；内容不同的才再写一版', async () => {
    const acme = await newTenant('acme');
    const an = await memberOf(acme, 'an@acme.com', 'analyst');
    await applyBusinessNotes(an);
    const rows = () => getDb().select().from(businessNotes).where(eq(businessNotes.tenantId, acme));
    expect(await rows()).toHaveLength(4);
    expect(await applyBusinessNotes(an)).toBe(0);
    expect(await rows()).toHaveLength(4);
    // 改了 yaml 里的正文：再跑写一版新行，knowledgePanel 以最新一行为准
    expect(await applyBusinessNotes(an, [{ target: 'entity:order', note: '已支付订单 = status IN (paid, shipped, completed)' }])).toBe(1);
    expect(await rows()).toHaveLength(5);
    expect((await knowledgePanel(an, 'entity:order')).note.current).toBe('已支付订单 = status IN (paid, shipped, completed)');
  });

  it('只写本租户：别的租户已写过同样说明时照写不误', async () => {
    const acme = await newTenant('acme');
    const globex = await newTenant('globex');
    await applyBusinessNotes(await memberOf(acme, 'an@acme.com', 'analyst'));
    const an = await memberOf(globex, 'an@globex.com', 'analyst');
    expect(await applyBusinessNotes(an)).toBe(4);
    expect((await knowledgePanel(an, 'entity:order')).note.current).toContain('paid');
  });
});
