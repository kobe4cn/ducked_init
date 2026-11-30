// test/pipeline/model-draft.test.ts —— 模型输出转映射 YAML（纯函数，ADR-0035）：以规则草稿为底换掉 fields / dedupe / identity，字典数组转对象，理由成行尾注释；
// 个别项不过校验时去掉这些项（退回规则草稿里的同名项，没有就删掉）；模型建议的断言只换 assertions 块；
// 起草提示词（#1321）：非 customer 实体不列 identity 的输出格式与规则，模型多写的 identity 忽略；
// 主键字段映射源表主键（优先于 rulesDraft）、外键字段不留空（#1396）；
// 采用模型草稿时按源表单列主键兜底主键字段，对调的外键退回规则草稿（#1408）
import { parse, parseDocument } from 'yaml';
import { describe, expect, it } from 'vitest';
import { dropAssertions, ruleAssertions } from '../../app/.server/pipeline/assertion-fallback';
import { buildTableContext, type TableContext } from '../../app/.server/pipeline/llm-context';
import { adoptModelDraft, assertionsToYaml, dropItems, modelDraftMessages, modelOutputToYaml, type AssertionDraft, type ModelDraft } from '../../app/.server/pipeline/model-draft';
import { draftMapping } from '../../app/.server/pipeline/mapping-draft';
import type { MappingIssue, MergePlan } from '../../app/.server/pipeline/mapping-spec';
import type { ColumnProfile, TableProfile } from '../../app/.server/pipeline/source-engine';
import { readForm } from '../../app/lib/mapping-form';
import { entityOf } from '../../app/lib/canonical-model';

const RULES = `# 按规则生成的草稿
model: 1
entity: order
table: orders
fields:
  order_id: string(order_id) # 同名列
  status: { expr: status, dictionary: { paid: paid, refunded: null } }
dedupe:
  key: [order_id]
extensions:
  x_note: { type: string, expr: note }
# 没有对应上的标准字段：
#   channel
`;

/** entity 换成 customer 的版本：identity 只对 customer 写入（#1321） */
const RULES_CUSTOMER = RULES.replace('entity: order', 'entity: customer');

const OUT: ModelDraft = {
  fields: [
    { field: 'order_id', expr: 'string(order_id)', confidence: 0.95, reason: '源表主键\n与实体主键同名' },
    { field: 'status', expr: 'status', dictionary: [{ from: 'paid', to: 'paid' }, { from: 'refunded', to: 'refunded' }], otherwise: null, confidence: 0.8, reason: '常见取值 paid / refunded' },
    { field: 'amount', expr: 'amount', confidence: 0.6, reason: '金额列' },
  ],
};

/** order 草稿但规则草稿里带 identity：非 customer 时模型的 identity 忽略、规则草稿里的照常删掉（#1321） */
const RULES_ID_ORDER = `${RULES}identity:
  match: [email]
`;

describe('起草提示词', () => {
  /** 与 scripts/eval-mapping/report.ts 的 EMPTY_CONTEXT 一样：提示词不看具体表 */
  const CTX: TableContext = { table: '', rows: 0, primaryKey: [], keyCandidates: [], columns: [] };

  it('非 customer 实体的 system 不列 identity 的输出格式与规则，customer 时两样都在（#1321）', () => {
    const DEDUPE = '  "dedupe"?: { "key": [字段名], "latest"?: 字段名, "confidence", "reason" }';
    for (const entity of ['order', 'event', 'membership']) {
      const system = modelDraftMessages(CTX, entity, '').find(m => m.role === 'system')!.content;
      expect(system).not.toContain('"identity"');
      expect(system).not.toContain('identity 只用于 customer');
      // 没有 identity 格式行时，dedupe 行以 } } 闭合输出格式对象
      expect(system).toContain(`${DEDUPE} }`);
    }
    const customer = modelDraftMessages(CTX, 'customer', '').find(m => m.role === 'system')!.content;
    expect(customer).toContain('"identity"');
    expect(customer).toContain('identity 只用于 customer');
    // customer 的 dedupe 行以逗号结尾，下一行是 identity 的输出格式
    expect(customer).toContain(`${DEDUPE},\n  "identity"?: { "match": [字段名，按优先级], "confidence", "reason" } }`);
  });

  it('system 写明主键字段映射源表主键、外键字段不留空（#1396）', () => {
    for (const entity of ['order', 'event', 'membership']) {
      const system = modelDraftMessages(CTX, entity, '').find(m => m.role === 'system')!.content;
      // 主键字段映射源表 table.primaryKey 的列，rulesDraft 选的列与源表主键不一致时以源表主键为准
      expect(system).toContain('目标实体的主键字段');
      expect(system).toContain('table.primaryKey');
      expect(system).toContain('以源表主键为准');
      // 外键字段映射指向被引用实体的源列，不要留空
      expect(system).toContain('带 ref 的外键字段');
      expect(system).toContain('不要留空');
    }
  });
});

describe('模型输出转映射 YAML', () => {
  it('保留 table、entity、extensions 等顶层键，fields 整体换成模型给的，字典数组转成对象', () => {
    const { yaml } = modelOutputToYaml(RULES, OUT);
    const spec = parse(yaml);
    expect(spec).toMatchObject({ model: 1, entity: 'order', table: 'orders', extensions: { x_note: { type: 'string', expr: 'note' } } });
    expect(spec.fields).toEqual({
      order_id: 'string(order_id)',
      status: { expr: 'status', dictionary: { paid: 'paid', refunded: 'refunded' }, otherwise: null },
      amount: 'amount',
    });
    expect(yaml).toMatch(/^# 模型生成的草稿/);
    expect(yaml).not.toContain('按规则生成');
    expect(yaml).not.toContain('没有对应上的标准字段');
  });

  it('没给 dedupe / identity 时删掉规则草稿里的，给了时写入；items 记下每项的置信度与理由', () => {
    expect(parse(modelOutputToYaml(RULES, OUT).yaml)).not.toHaveProperty('dedupe');
    const { yaml, items } = modelOutputToYaml(RULES_CUSTOMER, {
      ...OUT,
      dedupe: { key: ['order_id', 'amount'], latest: 'amount', confidence: 0.5, reason: '同一订单多行' },
      identity: { match: ['order_id'], confidence: 0.3, reason: '试试' },
    });
    expect(parse(yaml)).toMatchObject({ dedupe: { key: ['order_id', 'amount'], latest: 'amount' }, identity: { match: ['order_id'] } });
    expect(yaml).toContain('key: [ order_id, amount ] # 同一订单多行');
    expect(items).toEqual([
      { path: 'fields.order_id', confidence: 0.95, reason: '源表主键\n与实体主键同名' },
      { path: 'fields.status', confidence: 0.8, reason: '常见取值 paid / refunded' },
      { path: 'fields.amount', confidence: 0.6, reason: '金额列' },
      { path: 'dedupe', confidence: 0.5, reason: '同一订单多行' },
      { path: 'identity', confidence: 0.3, reason: '试试' },
    ]);
  });

  it('非 customer 实体忽略模型的 identity：不写进 YAML、不进 items，规则草稿里的 identity 也删掉（#1321）', () => {
    // RULES_ID_ORDER：规则草稿里有 identity 的 order 草稿，identity 也照常删掉
    for (const rules of [RULES, RULES_ID_ORDER]) {
      const { yaml, items } = modelOutputToYaml(rules, { ...OUT, identity: { match: ['email'], confidence: 0.4, reason: '试试' } });
      expect(parse(yaml)).not.toHaveProperty('identity');
      expect(items.map(i => i.path)).not.toContain('identity');
    }
  });

  it('理由写成表达式的行尾注释（换行压成一行），表单把它显示为依据', () => {
    const { yaml } = modelOutputToYaml(RULES, OUT);
    expect(yaml).toContain('order_id: string(order_id) # 源表主键 与实体主键同名');
    const form = readForm(parseDocument(yaml), entityOf('order')!);
    expect(form.find(f => f.field === 'status')?.basis).toBe('常见取值 paid / refunded');
    expect(form.find(f => f.field === 'amount')?.basis).toBe('金额列');
  });
});

describe('校验问题落在个别项时去掉这些项', () => {
  const issue = (path: string, message: string): MappingIssue => ({ line: 2, col: 3, path, message });

  /** 规则草稿里带 identity 的 customer 版本（identity 退回规则草稿用；dropItems 不校验实体，#1321 后 identity 的写入只对 customer） */
  const RULES_ID = `# 按规则生成的草稿
model: 1
entity: customer
table: orders
fields:
  order_id: string(order_id) # 同名列
  status: { expr: status, dictionary: { paid: paid, refunded: null } }
identity:
  match: [email]
`;

  const OUT_FULL: ModelDraft = {
    ...OUT,
    dedupe: { key: ['amount'], latest: 'amount', confidence: 0.5, reason: '同一订单多行' },
    identity: { match: ['order_id'], confidence: 0.3, reason: '试试' },
  };

  it('字段的问题：用规则草稿里的同名字段替换，模型其余字段与行尾理由保留；items 对应项保留置信度与理由、另带 dropped', () => {
    const { yaml, items } = modelOutputToYaml(RULES, OUT);
    const dropped = dropItems(RULES, yaml, items, [issue('fields.status.dictionary', 'refunded 不是标准取值')])!;
    expect(dropped).not.toBeNull();
    // status 退回规则草稿里的写法（refunded 的兜底是 null），其余照旧
    expect(parse(dropped.yaml).fields).toEqual({
      order_id: 'string(order_id)',
      status: { expr: 'status', dictionary: { paid: 'paid', refunded: null } },
      amount: 'amount',
    });
    expect(dropped.yaml).toContain('order_id: string(order_id) # 源表主键 与实体主键同名');
    expect(dropped.yaml).toContain('amount: amount # 金额列');
    expect(dropped.items).toEqual([
      { path: 'fields.order_id', confidence: 0.95, reason: '源表主键\n与实体主键同名' },
      { path: 'fields.status', confidence: 0.8, reason: '常见取值 paid / refunded', dropped: 'refunded 不是标准取值' },
      { path: 'fields.amount', confidence: 0.6, reason: '金额列' },
    ]);
  });

  it('规则草稿没有这个字段时删掉；同一项有多条问题时消息用「；」连接', () => {
    const { yaml, items } = modelOutputToYaml(RULES, OUT);
    const dropped = dropItems(RULES, yaml, items, [issue('fields.amount.expr', 'no_such_col 列不存在'), issue('fields.amount', 'amount 不能是文本')])!;
    expect(parse(dropped.yaml).fields).toEqual({
      order_id: 'string(order_id)',
      status: { expr: 'status', dictionary: { paid: 'paid', refunded: 'refunded' }, otherwise: null },
    });
    expect(dropped.items[2]).toEqual({ path: 'fields.amount', confidence: 0.6, reason: '金额列', dropped: 'no_such_col 列不存在；amount 不能是文本' });
  });

  it('identity 退回规则草稿里的；dedupe / identity 在规则草稿里没有时删掉', () => {
    // RULES_ID 没有 dedupe、有 identity：identity 退回规则草稿，dedupe 删掉
    const a = modelOutputToYaml(RULES_ID, OUT_FULL);
    const reverted = dropItems(RULES_ID, a.yaml, a.items, [issue('identity.match.0', '匹配字段 order_id 不是敏感字段')])!;
    expect(parse(reverted.yaml).identity).toEqual({ match: ['email'] });
    const deleted = dropItems(RULES_ID, a.yaml, a.items, [issue('dedupe.latest', '取最新字段 amount 应为时间、日期或数字')])!;
    expect(parse(deleted.yaml)).not.toHaveProperty('dedupe');
    expect(deleted.items[3]).toMatchObject({ path: 'dedupe', dropped: '取最新字段 amount 应为时间、日期或数字' });

    // RULES 有 dedupe、没有 identity：dedupe 退回规则草稿，identity 删掉（identity 的写入用 customer 草稿，#1321）
    const b = modelOutputToYaml(RULES_CUSTOMER, OUT_FULL);
    const both = dropItems(RULES_CUSTOMER, b.yaml, b.items, [issue('dedupe.latest', '取最新字段 amount 应为时间、日期或数字'), issue('identity', '只有消费者（customer）映射能配置身份打通的匹配规则')])!;
    const spec = parse(both.yaml);
    expect(spec.dedupe).toEqual({ key: ['order_id'] });
    expect(spec).not.toHaveProperty('identity');
    expect(both.items[4]).toMatchObject({ path: 'identity', dropped: '只有消费者（customer）映射能配置身份打通的匹配规则' });
  });

  it('有定位不到 fields.<字段>、dedupe、identity 的问题时返回 null（整份不采用）', () => {
    const { yaml, items } = modelOutputToYaml(RULES, OUT);
    for (const path of ['fields', 'entity', 'key_space', 'where', '']) {
      expect(dropItems(RULES, yaml, items, [issue(path, '问题')])).toBeNull();
    }
    // 与可定位的问题混在一起也一样
    expect(dropItems(RULES, yaml, items, [issue('fields.amount.expr', '列不存在'), issue('where', 'where 必须是返回布尔的表达式')])).toBeNull();
  });
});

describe('采用模型草稿时按源表主键兜底（#1408）', () => {
  // memberships 照 scripts/eval-mapping/golden.ts:152-160：源表主键是 card_no（VARCHAR），
  // 规则草稿的同名字段 membership_id 映的是同义词 member_id（field-synonyms 的顺序），不是源表主键
  const column = (name: string, type: string): ColumnProfile => ({ name, type, nullRate: 0, distinct: 1000, min: null, max: null });
  const table = (primaryKey: string[]): TableProfile => ({
    name: 'memberships', rows: 1000, sampleRows: 1000, watermarkCandidates: [], primaryKey, keyCandidates: [],
    columns: [
      column('card_no', 'VARCHAR'), column('member_id', 'VARCHAR'), column('tier', 'VARCHAR'), column('points_balance', 'INTEGER'),
      column('status', 'VARCHAR'), column('joined_at', 'TIMESTAMP WITH TIME ZONE'), column('expires_at', 'TIMESTAMP WITH TIME ZONE'),
    ],
  });
  const RULES_MEMBERSHIP = draftMapping(table(['card_no']), entityOf('membership')!);
  const fields = (exprs: Record<string, string>): ModelDraft => ({
    fields: Object.entries(exprs).map(([field, expr]) => ({ field, expr, confidence: 0.9, reason: `${field} 的依据` })),
  });
  const check = () => [];

  it('模型把主键与外键对调时：主键改回源表主键，外键退回规则草稿（没有就删掉），两项带 dropped，整份记 partial', async () => {
    const r = await adoptModelDraft(RULES_MEMBERSHIP, fields({ membership_id: 'member_id', customer_id: 'card_no', level: 'tier' }), check, buildTableContext(table(['card_no'])));
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    // 规则草稿没有 customer_id：对调的外键删掉，主键改回 card_no，其余不动
    expect(parse(r.yaml).fields).toEqual({ membership_id: 'card_no', level: 'tier' });
    expect(r.dropped).toEqual(['fields.membership_id', 'fields.customer_id']);
    expect(r.issues).toBe(0);
    expect(r.items.find(i => i.path === 'fields.membership_id')!.dropped).toBe('主键应映射源表主键 card_no，模型映射的是 member_id，已改回');
    expect(r.items.find(i => i.path === 'fields.customer_id')!.dropped).toBe('映射了源表主键 card_no，主键已改回，规则草稿没有这个字段，已删掉');
    expect(r.items.find(i => i.path === 'fields.level')!.dropped).toBeUndefined();
  });

  it('主键映射的正是源表主键时不改动：full，字段与 items 原样（外键映 member_id 也不动）', async () => {
    const r = await adoptModelDraft(RULES_MEMBERSHIP, fields({ membership_id: 'card_no', customer_id: 'member_id', level: 'tier' }), check, buildTableContext(table(['card_no'])));
    expect(r.status).toBe('full');
    if (r.status !== 'full') return;
    expect(parse(r.yaml).fields).toEqual({ membership_id: 'card_no', customer_id: 'member_id', level: 'tier' });
    expect(r.dropped).toEqual([]);
    expect(r.items.every(i => i.dropped === undefined)).toBe(true);
  });

  it('源表主键是多列、或没传 source 时不兜底：原样保留', async () => {
    const out = fields({ membership_id: 'member_id', customer_id: 'card_no', level: 'tier' });
    const multi = await adoptModelDraft(draftMapping(table(['card_no', 'member_id']), entityOf('membership')!), out, check, buildTableContext(table(['card_no', 'member_id'])));
    const none = await adoptModelDraft(RULES_MEMBERSHIP, out, check);
    for (const r of [multi, none]) {
      expect(r.status).toBe('full');
      if (r.status !== 'full') return;
      expect(parse(r.yaml).fields).toEqual({ membership_id: 'member_id', customer_id: 'card_no', level: 'tier' });
      expect(r.dropped).toEqual([]);
    }
  });

  it('主键列不是文本时写成 string(主键列)', async () => {
    const t = table(['card_no']);
    t.columns[0] = { ...t.columns[0], type: 'BIGINT' };
    const r = await adoptModelDraft(draftMapping(t, entityOf('membership')!), fields({ membership_id: 'member_id', level: 'tier' }), check, buildTableContext(t));
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    expect(parse(r.yaml).fields).toEqual({ membership_id: 'string(card_no)', level: 'tier' });
    expect(r.dropped).toEqual(['fields.membership_id']);
  });

  it('规则草稿的同名字段引用的正是主键列时用它（连同依据注释）；可退回的外键也用规则草稿的同名字段', async () => {
    const rules = `model: 1
entity: membership
table: memberships
fields:
  membership_id: card_no # 源表主键
  customer_id: member_id # 同义词：member_id
  level: tier
`;
    const r = await adoptModelDraft(rules, fields({ membership_id: 'member_id', customer_id: 'card_no' }), check, buildTableContext(table(['card_no'])));
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    // fields 整体换成模型给的：规则草稿的 level 本就不在，外键退回规则草稿的 member_id
    expect(parse(r.yaml).fields).toEqual({ membership_id: 'card_no', customer_id: 'member_id' });
    expect(r.yaml).toContain('membership_id: card_no # 源表主键');
    expect(r.yaml).toContain('customer_id: member_id # 同义词：member_id');
    expect(r.dropped).toEqual(['fields.membership_id', 'fields.customer_id']);
  });

  it('同一项先被兜底改回、又被校验去掉时，两条说明用「；」合起来，不覆盖', async () => {
    const issue: MappingIssue = { line: 1, col: 1, path: 'fields.membership_id.expr', message: '这条不过校验' };
    let calls = 0;
    const r = await adoptModelDraft(RULES_MEMBERSHIP, fields({ membership_id: 'member_id' }), () => (calls++ === 0 ? [issue] : []), buildTableContext(table(['card_no'])));
    expect(r.status).toBe('partial');
    if (r.status !== 'partial') return;
    expect(r.items.find(i => i.path === 'fields.membership_id')!.dropped).toBe('主键应映射源表主键 card_no，模型映射的是 member_id，已改回；这条不过校验');
    expect(r.dropped).toEqual(['fields.membership_id']);
  });
});

const MAPPING = `# 已发布映射的头注释
model: 1
entity: order
table: orders
fields:
  order_id: string(order_id) # 主键
  amount: amount
assertions:
  - { field: order_id, check: unique, level: error }
# 末尾注释
`;

const SUGGESTED: AssertionDraft = {
  assertions: [
    { field: 'order_id', check: 'not_null', level: 'error', confidence: 0.95, reason: '主键\n空值率 0' },
    { field: 'amount', check: 'range', level: 'warn', min: 0, max: 50000, confidence: 0.6, reason: '列统计 min 0、max 4999' },
  ],
};

describe('模型建议的断言转映射 YAML', () => {
  it('只换掉 assertions 块，其他键与注释保留；理由写成行尾注释，items 的位置是 assertions.<i>', () => {
    const { yaml, items } = assertionsToYaml(MAPPING, SUGGESTED);
    const spec = parse(yaml);
    expect(spec).toMatchObject({ model: 1, entity: 'order', table: 'orders', fields: { order_id: 'string(order_id)', amount: 'amount' } });
    expect(spec.assertions).toEqual([
      { field: 'order_id', check: 'not_null', level: 'error' },
      { field: 'amount', check: 'range', level: 'warn', min: 0, max: 50000 },
    ]);
    expect(yaml).toMatch(/^# 已发布映射的头注释/);
    expect(yaml).toContain('order_id: string(order_id) # 主键');
    expect(yaml).toContain('# 主键 空值率 0');
    expect(yaml).toContain('# 末尾注释');
    expect(items).toEqual([
      { path: 'assertions.0', confidence: 0.95, reason: '主键\n空值率 0' },
      { path: 'assertions.1', confidence: 0.6, reason: '列统计 min 0、max 4999' },
    ]);
  });

  it('in 带 values；模型没给断言时删掉 assertions 块', () => {
    const { yaml } = assertionsToYaml(MAPPING, { assertions: [{ field: 'status', check: 'in', level: 'warn', values: ['paid', 'refunded'], confidence: 0.8, reason: '常见取值' }] });
    expect(parse(yaml).assertions).toEqual([{ field: 'status', check: 'in', level: 'warn', values: ['paid', 'refunded'] }]);
    expect(parse(assertionsToYaml(MAPPING, { assertions: [] }).yaml)).not.toHaveProperty('assertions');
  });
});

describe('没配模型时按规则出的基础断言', () => {
  const col = (name: string, min: string | null, max: string | null) => ({ name, type: 'BIGINT', nullRate: 0, distinct: 10, min, max });
  const profile: TableProfile = { name: 'orders', rows: 10, sampleRows: 10, watermarkCandidates: [], primaryKey: ['id'], keyCandidates: [], columns: [
    col('id', '1', '10'), col('amount', '0', '4999.5'), col('phone_no', '100', '200'), col('qty', '1', '9'), col('note', null, null),
  ] };
  const plan = (key: string[]): MergePlan => ({
    entity: 'order', table: 'orders', key, latest: null, entityColumns: [],
    columns: [
      { name: 'order_id', type: 'string', expr: 'string(id)' },
      { name: 'amount', type: 'decimal', expr: ' amount ' },
      { name: 'phone', type: 'integer', expr: 'phone_no', sensitive: true },
      { name: 'quantity', type: 'integer', expr: 'qty * 2' },
      { name: 'tip', type: 'decimal', expr: 'note' },
    ],
  });

  it('主键非空、单字段主键唯一；不敏感的裸列数值字段按列统计出 range（数字，warn）；敏感列、非裸列表达式、统计没有范围的不出', () => {
    expect(ruleAssertions(plan(['order_id']), profile)).toEqual([
      { field: 'order_id', check: 'not_null', level: 'error' },
      { field: 'order_id', check: 'unique', level: 'error' },
      { field: 'amount', check: 'range', level: 'warn', min: 0, max: 4999.5 },
    ]);
  });

  it('复合主键只出非空不出唯一；没有列统计时不出 range', () => {
    expect(ruleAssertions(plan(['order_id', 'amount']), null)).toEqual([
      { field: 'order_id', check: 'not_null', level: 'error' },
      { field: 'amount', check: 'not_null', level: 'error' },
    ]);
  });
});

describe('模型建议的断言个别不过校验时去掉', () => {
  const issue = (path: string, message: string): MappingIssue => ({ line: 1, col: 1, path, message });

  it('去掉问题落在的断言，留下的按新序号，被丢的以断言名追加在 items 末尾', () => {
    const out: AssertionDraft = { assertions: [
      { field: 'nope', check: 'not_null', level: 'warn', confidence: 0.2, reason: '猜的' },
      ...SUGGESTED.assertions,
    ] };
    const partial = dropAssertions(MAPPING, out, [issue('assertions.0.field', '没有字段 nope'), issue('assertions.0', '再一条')])!;
    expect(parse(partial.yaml).assertions).toEqual(parse(assertionsToYaml(MAPPING, SUGGESTED).yaml).assertions);
    expect(partial.items.map(i => i.path)).toEqual(['assertions.0', 'assertions.1', 'custom:nope:not_null']);
    expect(partial.items[2]).toEqual({ path: 'custom:nope:not_null', confidence: 0.2, reason: '猜的', dropped: '没有字段 nope；再一条' });
    expect(partial.dropped).toEqual(['custom:nope:not_null']);
  });

  it('有不在 assertions.<序号> 下的问题、或全部被丢时返回 null', () => {
    expect(dropAssertions(MAPPING, SUGGESTED, [issue('fields.order_id', '表达式错')])).toBeNull();
    expect(dropAssertions(MAPPING, SUGGESTED, [issue('assertions.0', 'a'), issue('assertions.1.min', 'b')])).toBeNull();
  });
});
