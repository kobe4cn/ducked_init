// test/plan-card-render.test.ts —— 计划卡组件的服务端渲染（#453，P4⑯b，纯函数，不连库；仓库没有 jsdom，用
// renderToStaticMarkup，Link 要包在 MemoryRouter 里，onClick 不会被渲染，按钮按 data-next 断言）：valid 时按 mode
// 给下一步入口——reuse_result 链到所选条目的结果页、draft_definition 给「存草稿」按钮、draft_query 有 workbenchSql
// 给「填入工作台」链接、没有给按钮；不传 onFollowUp（被分享人只读）时没有按钮、链接照样渲染；canDraft: false（读者没有起草权限，
// #1327）时 draft_definition 不给「存草稿」、改一行灰字提示；invalid 只提示重新提问，catalogChanged（#1190）时提示「你能看到的目录已变化」；
// clarify / needs_clarification 用 amber 列出问题与建议；unsupported 用 red 给出原因与「新建定义」；「排除了哪些口径」
// （#539）有名称的项显示名称与原因、没名称的显示「你看不到的条目」，没有 excluded 时没有这个标题；
// 未确认的假设提到卡片顶部（#1440，决议 #1430 第 5 条）——「按以下口径起草，不对请直接告诉我」在「为何选」之前，
// 不再重复列在「依据」，全部已确认时没有这一块；英文界面顶部标题走 en.client.json（ADR-0060，写法同 i18n-knowledge-panel-render）
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PlanCard } from '../app/components/plan-card';
import { I18nProvider, makeT } from '../app/lib/i18n';
import enClient from '../app/i18n/en.client.json';
import type { PlanCardView } from '../app/.server/assistant/plan-card';

const card = (over: Partial<PlanCardView>): PlanCardView => ({
  status: 'valid', mode: 'draft_definition', selected: [], assumptions: [], request: { dimensions: [] }, issues: [], questions: [], ...over,
});
const render = (c: PlanCardView, props: { workbenchSql?: string; onFollowUp?: (text: string) => void } = {}) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(PlanCard, { card: c, ...props })));
/** 卡片上不能有任何执行入口 */
const noEntry = (html: string) => expect(html.match(/data-next=/g) ?? []).toHaveLength(0);

describe('计划卡的下一步入口', () => {
  it('valid 的 reuse_result 给「查看已有结果」链接；draft_definition 给「存草稿」按钮，不传 onFollowUp（只读）时没有按钮', () => {
    const followUp = (_text: string) => {};
    const reuse = render(card({ mode: 'reuse_result', resultHref: '/analytics/definitions/metric/revenue_30d' }));
    expect(reuse).toContain('data-next="result"');
    expect(reuse).toContain('href="/analytics/definitions/metric/revenue_30d"');
    expect(reuse).toContain('查看已有结果');

    const draft = render(card({ mode: 'draft_definition' }), { onFollowUp: followUp });
    expect(draft).toContain('<button type="button" data-next="draft"');
    expect(draft).toContain('存草稿');
    // 被分享人只读：按钮不渲染，链接照样渲染
    noEntry(render(card({ mode: 'draft_definition' })));
    expect(render(card({ mode: 'reuse_result', resultHref: '/analytics/definitions/metric/revenue_30d' })))
      .toContain('data-next="result"');
  });

  it('canDraft: false 的 draft_definition 卡不给「存草稿」按钮，改为一行灰字提示；不带 canDraft 时照旧给按钮（#1327）', () => {
    const html = render(card({ mode: 'draft_definition', canDraft: false }), { onFollowUp: () => {} });
    expect(html).not.toContain('data-next="draft"');
    expect(html).toContain('你的角色不能起草定义，可把这份计划转给分析师、数据工程师或管理员');
    // 不带 canDraft（读者有起草权限）时照旧给按钮
    expect(render(card({ mode: 'draft_definition' }), { onFollowUp: () => {} })).toContain('<button type="button" data-next="draft"');
  });

  it('valid 的 draft_query 有 workbenchSql 时是带 data-prefill 的「填入工作台」链接，没有时是按钮（只读时都没有）', () => {
    const withSql = render(card({ mode: 'draft_query' }), { workbenchSql: 'SELECT 1' });
    expect(withSql).toContain('data-next="workbench"');
    expect(withSql).toContain('data-prefill');
    expect(withSql).toContain(`href="/workbench?sql=${encodeURIComponent('SELECT 1')}"`);
    expect(withSql).toContain('填入工作台');

    const button = render(card({ mode: 'draft_query' }), { onFollowUp: () => {} });
    expect(button).toContain('<button type="button" data-next="workbench"');
    expect(button).not.toContain('data-prefill');
    noEntry(render(card({ mode: 'draft_query' })));
  });

  it('invalid 卡片不显示任何入口，只提示「计划已过期或不再适用，请重新提问」', () => {
    const html = render(card({ status: 'invalid', mode: 'reuse_result', resultHref: '/analytics/definitions/metric/revenue_30d', issues: [{ message: '依赖变了' }] }), { onFollowUp: () => {}, workbenchSql: 'SELECT 1' });
    expect(html).toContain('计划已过期或不再适用，请重新提问');
    noEntry(html);
  });

  it('invalid 且 catalogChanged 时只提示「你能看到的目录已变化（例如角色调整），请重新提问」，不提示计划已过期，真正的条目问题照列（#1190）', () => {
    const html = render(card({ status: 'invalid', catalogChanged: true }), { onFollowUp: () => {} });
    expect(html).toContain('你能看到的目录已变化（例如角色调整），请重新提问');
    expect(html).not.toContain('计划已过期或不再适用');
    expect(html).not.toContain('<li');
    noEntry(html);
    const mixed = render(card({ status: 'invalid', catalogChanged: true, issues: [{ message: '依赖变了' }] }));
    expect(mixed).toContain('依赖变了');
    expect(mixed).toContain('你能看到的目录已变化（例如角色调整），请重新提问');
  });
});

describe('追问与做不到的卡片', () => {
  it('clarify 与状态是 needs_clarification 的卡用 amber：列出 questions 与 issues 的 message 和 next，提示在下方输入框回答，不给入口', () => {
    const issues = [{ message: '「营收」有两个口径不同的指标', next: '请说明按下单还是支付时间' }];
    // mode 是 clarify（状态一定是 needs_clarification）
    const clarify = render(card({ status: 'needs_clarification', mode: 'clarify', questions: ['统计哪个时间范围的营收？'], issues }));
    expect(clarify).toContain('border-amber-200');
    expect(clarify).toContain('bg-amber-50');
    expect(clarify).toContain('统计哪个时间范围的营收？');
    expect(clarify).toContain('「营收」有两个口径不同的指标');
    expect(clarify).toContain('请说明按下单还是支付时间');
    expect(clarify).toContain('请在下方输入框回答');
    noEntry(clarify);
    // 状态是 needs_clarification 时不管 mode 是什么，同样 amber
    const needs = render(card({ status: 'needs_clarification', mode: 'draft_definition', questions: [], issues }));
    expect(needs).toContain('border-amber-200');
    expect(needs).toContain('请在下方输入框回答');
    noEntry(needs);
  });

  it('unsupported 的卡用 red：显示 reason 与 issues 的 next（不显示 message），给「新建定义」链接；状态是 unsupported 时同样 red', () => {
    const unsupported = render(card({
      status: 'unsupported', mode: 'unsupported', reason: '平台只能算到统一消费者粒度',
      issues: [{ message: 'DSL 表达不了留存窗口', next: '先定义留存指标再查询' }],
    }));
    expect(unsupported).toContain('border-red-200');
    expect(unsupported).toContain('bg-red-50');
    expect(unsupported).toContain('平台只能算到统一消费者粒度');
    expect(unsupported).toContain('先定义留存指标再查询');
    expect(unsupported).not.toContain('DSL 表达不了留存窗口');
    expect(unsupported).toContain('data-next="new-definition"');
    expect(unsupported).toContain('href="/analytics/definitions/new"');
    expect(unsupported).toContain('新建定义');
    // 做不到是第一优先级：不提示「计划已过期」
    expect(unsupported).not.toContain('计划已过期');
    // 状态是 unsupported 时不管 mode 是什么，同样 red
    const byStatus = render(card({ status: 'unsupported', mode: 'draft_query', reason: '表达不了' }));
    expect(byStatus).toContain('border-red-200');
    expect(byStatus).toContain('data-next="new-definition"');
  });
});

describe('为何选与依据', () => {
  const assumptions = [{ text: '营收按下单时间统计', confirmed: true }, { text: '只算已支付订单', confirmed: false }];

  it('有 rationale 时「为何选」给 rationale 文字，「依据」照旧列出 assumptions', () => {
    const html = render(card({ assumptions, rationale: '成员问的是近 30 天的营收，revenue_30d 的窗口正好对上' }));
    expect(html).toContain('为何选');
    expect(html).toContain('成员问的是近 30 天的营收，revenue_30d 的窗口正好对上');
    expect(html).toContain('依据');
    expect(html).toContain('营收按下单时间统计');
    expect(html).toContain('只算已支付订单');
  });

  it('没有 rationale 时「为何选」下面是 assumptions，不再另出「依据」；对所有 status 都显示', () => {
    const html = render(card({ assumptions }));
    expect(html).toContain('为何选');
    expect(html).toContain('营收按下单时间统计');
    expect(html).toContain('已确认');
    expect(html).toContain('只算已支付订单');
    expect(html).toContain('未确认');
    expect(html).not.toContain('依据');
    // 这一块对所有 status 都显示，和现在的「依据」一样：过期卡也带
    const stale = render(card({ status: 'invalid', assumptions }));
    expect(stale).toContain('为何选');
    expect(stale).toContain('营收按下单时间统计');
  });

  it('两者都没有时不渲染这一块，两个标题都没有', () => {
    const html = render(card({ assumptions: [] }));
    expect(html).not.toContain('为何选');
    expect(html).not.toContain('依据');
  });
});

describe('排除了哪些口径', () => {
  it('有 excluded 时列出名称与原因，没名称的（读者看不到的条目）显示「你看不到的条目」；没有 excluded 时没有这个标题（#539）', () => {
    const html = render(card({ excluded: [
      { id: 'metric:revenue_paid_30d', name: '近 30 天营收（支付口径）', reason: '按支付时间统计，与问的下单时间不符' },
      { reason: '口径与提问不符' },
    ] }));
    expect(html).toContain('排除了哪些口径');
    expect(html).toContain('近 30 天营收（支付口径）：按支付时间统计，与问的下单时间不符');
    expect(html).toContain('你看不到的条目：口径与提问不符');
    // 没有时（旧计划）不渲染这一块
    expect(render(card({}))).not.toContain('排除了哪些口径');
  });
});

describe('未确认的假设在卡片顶部', () => {
  // #1440（决议 #1430 第 5 条）：未确认的假设提到顶部，标题写「按以下口径起草，不对请直接告诉我」
  const assumptions = [{ text: '营收按下单时间统计', confirmed: false }, { text: '只算已支付订单', confirmed: true }];

  it('有未确认的假设时顶部出现标题，位置在「为何选」之前；已确认的留在「依据」并带「（已确认）」，未确认的不再重复出现', () => {
    const html = render(card({ assumptions, rationale: '成员问的是近 30 天的营收' }));
    expect(html).toContain('按以下口径起草，不对请直接告诉我');
    expect(html.indexOf('按以下口径起草，不对请直接告诉我')).toBeLessThan(html.indexOf('为何选'));
    // 未确认的只列在顶部一次
    expect(html.match(/营收按下单时间统计/g) ?? []).toHaveLength(1);
    // 已确认的仍在「依据」里，带「（已确认）」
    expect(html).toContain('依据');
    expect(html).toContain('只算已支付订单');
    expect(html).toContain('（已确认）');
    expect(html).toContain('（未确认）');
  });

  it('全部已确认时没有顶部这一块', () => {
    const html = render(card({ assumptions: [{ text: '营收按下单时间统计', confirmed: true }], rationale: '成员问的是近 30 天的营收' }));
    expect(html).not.toContain('按以下口径起草，不对请直接告诉我');
    expect(html).toContain('依据');
  });

  it('已确认的一组为空时不渲染「依据」标题，顶部块照常（#1438 之后模型假设一律未确认，这组常常是空的）', () => {
    const html = render(card({ assumptions: [{ text: '只算已支付订单', confirmed: false }], rationale: '成员问的是近 30 天的营收' }));
    expect(html).toContain('按以下口径起草，不对请直接告诉我');
    expect(html).toContain('（未确认）');
    expect(html).not.toContain('依据');
  });

  it('没有 assumptions（旧计划）时也没有顶部标题', () => {
    expect(render(card({}))).not.toContain('按以下口径起草，不对请直接告诉我');
  });

  it('英文界面：顶部标题用 en.client.json 的词条（ADR-0060）', () => {
    const t = makeT('en', enClient);
    const html = (node: ReactNode) =>
      renderToStaticMarkup(createElement(MemoryRouter, null, createElement(I18nProvider, { t, locale: 'en', children: node })));
    // assumptions 是服务端返回的数据（不翻），英文态照 i18n-knowledge-panel-render 的约定用 ASCII
    const en = html(createElement(PlanCard, { card: card({
      assumptions: [{ text: 'revenue counted by order time', confirmed: false }, { text: 'paid orders only', confirmed: true }],
      rationale: 'revenue_30d matches the window',
    }) }));
    expect(en).toContain('Drafted on these assumptions — tell me if any are wrong');
    expect(en).toContain('revenue counted by order time<span class="text-slate-400"> (unconfirmed)</span>');
    expect(en).toContain('paid orders only<span class="text-slate-400"> (confirmed)</span>');
    expect(en).not.toMatch(/[一-鿿]/);
  });
});

describe('所选条目里的业务概念（#1639）', () => {
  it('概念显示「（业务概念）」种类名与定义、没有「数据截至」；需复核时不显示定义、改显示 amber 的「定义待复核」（颜色配图标与文字）', () => {
    const defined = render(card({ selected: [{ id: 'concept:vip', name: '高价值客户', kind: 'concept', description: '近一年消费最多的客户' }] }));
    expect(defined).toContain('<span class="font-medium text-slate-700">高价值客户</span><span class="text-slate-400">（业务概念）</span>');
    expect(defined).toContain('：近一年消费最多的客户');
    expect(defined).not.toContain('数据截至');
    expect(defined).not.toContain('定义待复核');

    const review = render(card({ selected: [{ id: 'concept:zombie', name: '僵尸单', kind: 'concept', needsReview: true }] }));
    expect(review).toContain('（业务概念）');
    // 需复核的定义不显示，改显示「定义待复核」：amber 配警告三角（颜色不是唯一信号）
    expect(review).not.toContain('<span class="text-slate-500">：');
    expect(review).toContain('text-amber-600');
    expect(review).toContain('定义待复核');
    expect(review).not.toContain('数据截至');

    // 其他种类不变：名称后是「：说明」与「（数据截至 …）」，没有种类名
    const metric = render(card({ selected: [{ id: 'metric:revenue', name: 'revenue', description: '消费金额', asOf: '2026-12-01T00:00:00.000Z' }] }));
    expect(metric).toContain('：消费金额');
    expect(metric).toContain('（数据截至 2026-12-01T00:00:00.000Z）');
    expect(metric).not.toContain('（业务概念）');
  });
});
