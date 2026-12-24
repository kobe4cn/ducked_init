// test/catalog.test.ts —— 语义目录（ADR-0041）：按元数据生成条目，第一层分组、按分组标识展开第二层、按稳定标识展开与关键词搜索，可渲染成 Markdown 与 JSON；
// 敏感字段、哈希列与系统列不进目录（纯函数，手工构造 CatalogInput）
// 分层总览（#854）：groupOverview 只给第一层分组（大目录实体组合并成桶），groupItems 按分组标识展开第二层（每行带 semanticHash，超 GROUP_TOKENS 分页）；
// 起草的分层上下文（#855）用这两个函数拼，不再有旧的单层总览
import { describe, expect, it } from 'vitest';
import {
  buildCatalog, estimateTokens, expand, groupItems, groupOverview, GROUP_TOKENS, OVERVIEW_TOKENS, search, toJson, toMarkdown, type CatalogInput,
} from '../app/.server/catalog';
import { groupedText } from './catalog-groups';
import { knowledgeKey } from '../app/.server/knowledge/catalog';
import type { Concept } from '../app/.server/knowledge/concepts';
import { semanticHash } from '../app/.server/catalog/plan';
import { visibleCatalog } from '../app/.server/catalog/projection';
import { stripStats } from '../app/.server/catalog/versions';
import type { MergeMappingParam } from '../app/.server/pipeline/merge-engine';

/** 手写目录输入里定义与模板所属的空间：目录只记录它，不按它过滤（ADR-0048） */
const SPACE = '00000000-0000-0000-0000-000000000000';

const plan = (over: Partial<MergeMappingParam> = {}): MergeMappingParam => ({
  mapping: 'm-order',
  version: 3,
  sourceId: 's-shop',
  entity: 'order',
  table: 'orders',
  columns: [
    { name: 'order_id', type: 'string', expr: 'string(order_id)' },
    { name: 'customer_id', type: 'string', expr: 'string(buyer)', customerRef: true },
    { name: 'status', type: 'string', expr: 'state', dictionary: { 已支付: 'paid' }, enum: ['paid', 'refunded'], otherwise: null },
    { name: 'x_buyer_phone', type: 'string', expr: 'buyer_phone', sensitive: true },
    { name: 'x_coupon_code', type: 'string', expr: 'coupon' },
  ],
  entityColumns: [],
  key: ['order_id'],
  latest: null,
  ...over,
});

const input = (): CatalogInput => ({
  sources: [
    { id: 's-shop', name: '商城', kind: 'postgres' },
    { id: 's-erp', name: 'ERP', kind: 'mysql' },
  ],
  tables: [
    {
      sourceId: 's-shop', name: 'orders', view: false,
      columns: [
        { name: 'order_id', type: 'BIGINT' }, { name: 'buyer', type: 'INTEGER' }, { name: 'state', type: 'VARCHAR' },
        { name: 'buyer_phone', type: 'VARCHAR' }, { name: 'coupon', type: 'VARCHAR' }, { name: 'contact_x', type: 'VARCHAR' },
        { name: 'memo', type: 'VARCHAR', formats: [{ format: 'email' }] }, { name: 'secret_code', type: 'VARCHAR' }, { name: 'created_at', type: 'TIMESTAMP' },
      ],
    },
    { sourceId: 's-shop', name: 'members', view: false, columns: [{ name: 'member_id', type: 'BIGINT' }, { name: 'level', type: 'VARCHAR' }] },
    { sourceId: 's-erp', name: 'customers', view: false, columns: [{ name: 'id', type: 'INTEGER' }, { name: 'unionid', type: 'VARCHAR' }] },
    {
      sourceId: 's-erp', name: 'v_stores', view: true,
      columns: [{ name: 'store_id', type: 'VARCHAR' }, { name: 'region', type: 'VARCHAR' }, { name: 'mgr', type: 'VARCHAR' }, { name: '_hash', type: 'VARCHAR' }, { name: '_synced_at', type: 'TIMESTAMP' }],
    },
  ],
  plans: [
    plan({ columns: [...plan().columns, { name: 'store_id', type: 'string', expr: 'secret_code', sensitive: true }] }),
    plan({ mapping: 'm-erp-order', version: 1, sourceId: 's-erp', table: 'customers', entity: 'customer', columns: [
      { name: 'customer_id', type: 'string', expr: 'string(id)' },
      { name: 'external_id', type: 'string', expr: 'unionid', sensitive: true },
    ] }),
    plan({ mapping: 'm-store', version: 2, sourceId: 's-erp', table: 'v_stores', entity: 'custom_store', sourceView: { version: 1, sql: 'select 1', tables: [] }, columns: [
      { name: 'store_id', type: 'string', expr: 'store_id' },
      { name: 'region', type: 'string', expr: 'region' },
      { name: 'manager_phone', type: 'string', expr: 'mgr', sensitive: true },
    ] }),
    plan({ mapping: 'm-erp-orders', version: 4, sourceId: 's-erp', table: 'customers', entity: 'order', columns: [{ name: 'order_id', type: 'string', expr: 'string(id)' }] }),
    // 读的表已移出同步范围
    plan({ mapping: 'm-legacy', version: 1, table: 'legacy_orders', columns: [{ name: 'order_id', type: 'string', expr: 'no' }] }),
  ],
  customEntities: [{
    name: 'custom_store', label: '门店', kind: 'dimension', primaryKey: ['store_id'],
    fields: [
      { name: 'store_id', type: 'string', description: '门店编码', sensitive: false },
      { name: 'region', type: 'string', description: '所在大区（华东、华南）', sensitive: false },
      { name: 'manager_phone', type: 'string', description: '店长手机', sensitive: true },
    ],
    relations: [{ from: { entity: 'custom_store', field: 'manager_phone' }, ref: { entity: 'customer', field: 'customer_id' } }],
  }],
  mergeGroups: [{ entity: 'order', id: 'g-1', version: 1, rule: { kind: 'priority' }, members: ['m-erp-orders', 'm-order', 'm-gone'] }],
});

/** 带统计的输入：商城/orders 与 ERP/customers 采集过，members 没有；order 合并过，其余实体没有 */
const withStats = (rows = 120): CatalogInput => ({
  ...input(),
  tableStats: [
    {
      sourceId: 's-shop', name: 'orders', rows, sampleRows: 100, profiledAt: '2024-07-01T08:00:00.000Z',
      columns: [
        { name: 'order_id', type: 'BIGINT', nullRate: 0, min: '1', max: '120' },
        { name: 'state', type: 'VARCHAR', nullRate: 0.05, min: null, max: null, top: [{ value: '已支付', rows: 90 }, { value: '已退款', rows: 5 }] },
        { name: 'coupon', type: 'VARCHAR', nullRate: 0.5, min: 'AAA', max: 'ZZZ' },
        { name: 'created_at', type: 'TIMESTAMP', nullRate: 0.125, min: '2024-01-01 00:00:00', max: '2024-06-30 23:59:59' },
        // 被敏感字段引用的源列与像敏感信息的源列：采集时照样存了取值
        { name: 'secret_code', type: 'VARCHAR', nullRate: 0, min: 'S-MIN-0', max: 'S-MAX-9', top: [{ value: 'S-TOP-1', rows: 100 }] },
        { name: 'buyer_phone', type: 'VARCHAR', nullRate: 0, min: null, max: null, top: [{ value: '13800000001', rows: 100 }] },
        { name: '_hash', type: 'VARCHAR', nullRate: 0, min: null, max: null, top: [{ value: 'H-TOP-1', rows: 100 }] },
      ],
    },
    {
      sourceId: 's-erp', name: 'customers', rows: 7, sampleRows: 7, profiledAt: '2024-07-02T08:00:00.000Z',
      columns: [
        { name: 'id', type: 'INTEGER', nullRate: 0, min: '1', max: '7' },
        { name: 'unionid', type: 'VARCHAR', nullRate: 0.8, min: null, max: null, top: [{ value: 'wx_union_8', rows: 1 }] },
      ],
    },
  ],
  entityStats: [{ entity: 'order', rows: 118, at: '2024-07-03T08:00:00.000Z' }],
});

/** 全部输出：第一层分组与全部分组的组内列表（groupedText）、每个条目的展开与几次搜索，Markdown 与 JSON 各一份 */
function everything(input: CatalogInput) {
  const c = buildCatalog(input);
  const ids = c.entries.map(e => e.id);
  const out = [groupedText(c)];
  for (const id of ids) out.push(toMarkdown(expand(c, id)!), toJson(expand(c, id)!));
  for (const q of ['phone', 'unionid', '手机', 'hash', 'synced', 'secret', 'contact', 'memo']) out.push(toMarkdown(search(c, q)), toJson(search(c, q)));
  return { c, ids, text: out.join('\n') };
}

describe('语义目录', () => {
  it('同一份输入生成的第一层分组、组内列表与展开逐字节相同，标识只用名字、不带版本，按标识排序', () => {
    const a = everything(input());
    const shuffled = input();
    shuffled.sources!.reverse(); shuffled.tables!.reverse(); shuffled.plans!.reverse();
    const b = everything(shuffled);
    expect(b.text).toBe(a.text);
    expect(a.ids).toEqual([...a.ids].sort());
    expect(a.ids).toEqual(expect.arrayContaining([
      'source:商城', 'source:ERP', 'table:商城/orders', 'table:ERP/v_stores', 'entity:order', 'entity:custom_store', 'field:order.status',
      'field:order.x_coupon_code', 'relation:order.customer_id',
    ]));
    expect(a.ids.every(id => /^(source|table|entity|field|relation|metric|tag|template|capability):/.test(id) && !/m-order|\bv\d/.test(id))).toBe(true);
  });

  it('第一层每组一行（只给数量），组内列表每项一行（标识、名称、说明截到 40 字），各估算不超过上限', () => {
    const c = buildCatalog(input());
    const md = toMarkdown(groupOverview(c));
    expect(estimateTokens(md)).toBeLessThanOrEqual(OVERVIEW_TOKENS);
    const line = md.split('\n').find(l => l.includes('group:entity:order '))!;
    expect(line).toContain('订单');
    expect(line).toMatch(/· 字段 \d+$/);
    // 第一层不列条目，条目在组内列表里每项一行
    expect(md).not.toContain('field:');
    const items = toMarkdown(groupItems(c, 'group:entity:order')!);
    const entityLine = items.split('\n').find(l => l.startsWith('- entity:order '))!;
    expect(entityLine).toContain('订单');
    expect(items).toMatch(/^- field:order\.order_id /m);
    expect(items).not.toContain('下一页');
    const sources = toMarkdown(groupItems(c, 'group:sources')!);
    expect(sources).toMatch(/table:商城\/members .*未映射/);
    const points = toMarkdown(groupItems(c, 'group:entity:points_transaction')!);
    const long = points.split('\n').find(l => l.startsWith('- entity:points_transaction '))!;
    expect(long).toContain('一笔积分变动（获得、消费抵扣、兑换、过期、调整）。当前余额看会员的积分，'.slice(0, 40));
    expect(long).not.toContain('获取与消耗看积分流水');
  });

  it('字段太多时第一层只给字段数、不超上限；组内列表分页，每页不超 GROUP_TOKENS，翻页仍能找到每个字段', () => {
    const big = input();
    const many = Array.from({ length: 1000 }, (_, i) => ({ name: `stat_field_${i}`, type: 'string' as const, description: `第 ${i} 个统计字段的说明`, sensitive: false }));
    big.customEntities![0].fields.push(...many);
    const c = buildCatalog(big);
    const md = toMarkdown(groupOverview(c));
    expect(estimateTokens(md)).toBeLessThanOrEqual(OVERVIEW_TOKENS);
    expect(md).not.toContain('stat_field_999');
    expect(md).toMatch(/group:entity:custom_store 门店 .*· 字段 1002/);
    expect(expand(c, 'field:custom_store.stat_field_999')).toMatchObject({ kind: 'field', type: 'string' });
    // 组内列表跟着「下一页」走，每一页都不超过 GROUP_TOKENS，字段都在其中
    const collected: string[] = [];
    for (let page = 1; ; page++) {
      const gi = groupItems(c, `group:entity:custom_store${page > 1 ? `@${page}` : ''}`);
      if (!gi) break;
      const pageMd = toMarkdown(gi);
      expect(estimateTokens(gi.lines.join('\n'))).toBeLessThanOrEqual(GROUP_TOKENS);
      expect(pageMd).toContain(page > 1 ? `# 分组 group:entity:custom_store@${page}` : '# 分组 group:entity:custom_store\n');
      collected.push(...gi.entries);
      if (!gi.nextPage) break;
    }
    expect(collected).toContain('field:custom_store.stat_field_999');
    expect(collected).toHaveLength(1003);
  });

  it('千指标目录：第一层分组不超过上限，每个条目都能经分组（含合并组、分页）展开找到', () => {
    // 五百个自定义实体：第一层放不下，实体组按标识排序连续分桶（合并组）
    const many = input();
    many.customEntities!.push(...Array.from({ length: 500 }, (_, i) => ({
      name: `e_${i}`, label: `实体${i}`, kind: 'dimension' as const, primaryKey: ['id'],
      fields: [
        { name: 'id', type: 'string' as const, description: `第 ${i} 个实体的标识`, sensitive: false },
        { name: `f_${i}`, type: 'string' as const, description: '', sensitive: false },
      ],
      relations: [],
    })));
    const c = buildCatalog({
      ...many,
      definitions: [
        ...Array.from({ length: 1200 }, (_, i): { kind: 'metric'; key: string; version: number; yaml: string; spaceId: string } => ({
          kind: 'metric', key: `m_${i}`, version: 1, spaceId: SPACE,
          yaml: `base: order\nmeasure: { agg: count }\ndescription: 第 ${i} 个测试指标\n`,
        })),
        // 标签没有 base：按所依赖第一个指标（m_0）的 base 归进 entity:order 组
        { kind: 'tag', key: 't_lost', version: 1, spaceId: SPACE, yaml: 'metric: m_0\nrules:\n  - { value: high, when: { gte: 1 } }\ndefault: low\n' },
      ],
      knowledge: {
        byTarget: new Map([
          ...Array.from({ length: 50 }, (_, i): [string, { subjects: string[] }] => [knowledgeKey(`metric:m_${i}`), { subjects: ['复购'] }]),
          [knowledgeKey('field:order.status'), { subjects: ['订单'] }],
          [knowledgeKey('tag:t_lost'), { subjects: ['复购'] }],
        ]),
      },
    });
    const md = toMarkdown(groupOverview(c));
    expect(estimateTokens(md)).toBeLessThanOrEqual(OVERVIEW_TOKENS);
    // 第一层只有分组行，不列条目；主题组带数量，实体组放进合并组
    expect(md).not.toMatch(/^- metric:m_0 /m);
    expect(md).toMatch(/^- group:subject:复购 复购 · 指标 50 · 标签 1$/m);
    expect(md).toMatch(/^- group:entities@1 /m);
    expect(md).toMatch(/^- group:entities@2 /m);
    expect(md).toMatch(/^- group:sources 数据源 2 个、源表 \d+ 张$/m);
    expect(md).toMatch(/^- group:relationships 关系 \d+ 条$/m);

    // 从第一层出发走全部分组：合并组先展开一层实体组，实体组 / 主题组 / 汇总组展开条目，跟着「下一页」走，覆盖全部非 capability 条目
    const collected = new Set<string>();
    const expandGroup = (id: string): void => {
      const gi = groupItems(c, id, semanticHash);
      expect(gi, id).not.toBeNull();
      for (const line of toMarkdown(gi!).split('\n')) {
        const item = line.match(/^- (?!下一页：)(\S+)/);
        if (item) {
          if (item[1]!.startsWith('group:')) expandGroup(item[1]!);
          else collected.add(item[1]!);
        }
        const next = line.match(/^- 下一页：(\S+)/);
        if (next) expandGroup(next[1]!);
      }
    };
    for (const line of md.split('\n')) {
      const group = line.match(/^- (group:\S+)/);
      if (group) expandGroup(group[1]!);
    }
    expect([...collected].sort()).toEqual(c.entries.filter(e => e.kind !== 'capability').map(e => e.id).sort());
  });

  it('分层总览：小目录每组一行带数量；分组展开每项一行，带 semanticHash 与 version', () => {
    const c = buildCatalog(input());
    const md = toMarkdown(groupOverview(c));
    expect(md).toMatch(/^- group:entity:order 订单( — .*)? · 字段 \d+$/m);
    expect(md).toMatch(/^- group:entity:custom_store 门店 /m);
    // 组内条目：实体、字段都带 semanticHash，字段没有 version；展开过的条目由调用方记进检索上下文（entries 给出 id）
    const order = groupItems(c, 'group:entity:order', semanticHash)!;
    expect(order.entries).toContain('entity:order');
    expect(order.entries).toContain('field:order.status');
    expect(toMarkdown(order)).toMatch(/^- entity:order 订单( — .*)? · semanticHash: [0-9a-f]{64}/m);
    expect(toMarkdown(order)).toMatch(/^- field:order\.status 订单状态 — .* · semanticHash: [0-9a-f]{64}$/m);
    expect(toMarkdown(order)).not.toContain('version:');
    // 指标与标签带 version；目录版本号沿用总览的头两行
    const withDefinitions = buildCatalog({
      ...input(),
      definitions: [
        { kind: 'metric', key: 'revenue', version: 2, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 已支付订单的消费金额\n', spaceId: SPACE },
        { kind: 'tag', key: 'spender', version: 1, yaml: 'metric: revenue\nrules:\n  - { value: high, when: { gte: 1000 } }\ndefault: low\n', spaceId: SPACE },
      ],
    });
    const tagged = groupItems(withDefinitions, 'group:entity:order', semanticHash)!;
    expect(toMarkdown(tagged)).toMatch(/^- metric:revenue revenue — 已支付订单的消费金额 · semanticHash: [0-9a-f]{64} · version: 2$/m);
    expect(toMarkdown(tagged)).toMatch(/^- tag:spender spender · semanticHash: [0-9a-f]{64} · version: 1$/m);
    expect(groupOverview({ ...withDefinitions, version: 7 }).version).toBe(7);
    expect(toMarkdown(groupOverview({ ...withDefinitions, version: 7 })).split('\n').slice(0, 3)).toEqual(['# 语义目录', '', '目录版本 7']);
    // 不存在的分组、超出页码返回 null；分页标识在组标识后加 @页
    expect(groupItems(c, 'group:entity:nope', semanticHash)).toBeNull();
    expect(groupItems(c, 'group:entities@99', semanticHash)).toBeNull();
    expect(groupItems(c, 'group:entity:order@99', semanticHash)).toBeNull();
  });

  it('按标识展开数据源、源表、实体、字段与关系，标识不存在时返回 null', () => {
    const c = buildCatalog(input());
    expect(expand(c, 'source:商城')).toMatchObject({ kind: 'source', name: '商城', sourceKind: 'postgres', tables: ['table:商城/members', 'table:商城/orders'] });
    expect(expand(c, 'table:商城/members')).toMatchObject({ kind: 'table', mapped: false, entities: [], columns: [{ name: 'member_id', type: 'BIGINT' }, { name: 'level', type: 'VARCHAR' }] });
    expect(expand(c, 'table:ERP/v_stores')).toMatchObject({ kind: 'table', view: true, mapped: true, entities: ['entity:custom_store'] });
    const order = expand(c, 'entity:order');
    expect(order).toMatchObject({
      kind: 'entity', name: '订单', custom: false, key: ['order_id'],
      tables: ['table:ERP/customers', 'table:商城/legacy_orders', 'table:商城/orders'], unscoped: ['table:商城/legacy_orders'],
      mergeGroups: [{ rule: '按优先级', members: ['table:ERP/customers', 'table:商城/orders'] }],
    });
    expect(order && 'fields' in order && order.fields.map(f => f.name)).toEqual(expect.arrayContaining(['status', 'x_coupon_code']));
    expect(toMarkdown(order!)).toContain('table:商城/legacy_orders（不在同步范围）');
    expect(expand(c, 'table:商城/legacy_orders')).toBeNull();
    expect(expand(c, 'entity:custom_store')).toMatchObject({ kind: 'entity', name: '门店', custom: true, key: ['store_id'] });
    expect(expand(c, 'field:order.status')).toMatchObject({
      kind: 'field', entity: 'entity:order', name: '订单状态', type: 'string', enum: ['created', 'paid', 'shipped', 'completed', 'cancelled', 'refunded'],
      lineage: [{ source: '商城', table: 'orders', expr: 'state', sourceColumns: ['state'], dictionary: true }],
    });
    expect(expand(c, 'field:order.amount')).toMatchObject({ kind: 'field', lineage: [] });
    expect(expand(c, 'relation:order.customer_id')).toMatchObject({ kind: 'relation', from: 'field:order.customer_id', to: 'field:customer.customer_id' });
    expect(toMarkdown(expand(c, 'field:order.status')!)).toContain('refunded');
    expect(JSON.parse(toJson(expand(c, 'source:ERP')!))).toMatchObject({ id: 'source:ERP' });
    for (const id of ['entity:nope', 'field:order.nope', 'source:', 'relation:custom_store.manager_phone', 'table:ERP/members']) expect(expand(c, id)).toBeNull();
  });

  it('按中英文关键词搜到字段说明与枚举取值，顺序确定', () => {
    const c = buildCatalog(input());
    const zh = search(c, '订单状态');
    expect(zh[0].id).toBe('field:order.status');
    expect(search(c, '大区').map(e => e.id)).toEqual(['field:custom_store.region']);
    const en = search(c, 'REFUNDED orders');
    expect(en.map(e => e.id)).toContain('field:order.status');
    expect(en.map(e => e.id)).toEqual(search(c, 'refunded ORDERS').map(e => e.id));
    // 同分按标识排
    const hits = search(c, 'redeemed');
    expect(hits.map(e => e.id)).toEqual([...hits.map(e => e.id)].sort());
    expect(search(c, '积分', 3)).toHaveLength(3);
    expect(search(c, 'x')).toEqual([]);
    expect(toMarkdown(search(c, '大区'))).toContain('field:custom_store.region');
  });

  it('源表展开带行数、各列空值率、时间列的时间范围、常见取值与采集时间；没采集过的标暂无统计', () => {
    const c = buildCatalog(withStats());
    expect(expand(c, 'table:商城/orders')).toMatchObject({
      stats: {
        rows: 120, sampleRows: 100, at: '2024-07-01T08:00:00.000Z',
        columns: [
          { name: 'order_id', nullRate: 0 },
          { name: 'state', nullRate: 0.05, top: [{ value: '已支付', rows: 90 }, { value: '已退款', rows: 5 }] },
          { name: 'coupon', nullRate: 0.5 },
          { name: 'created_at', nullRate: 0.125, range: { min: '2024-01-01 00:00:00', max: '2024-06-30 23:59:59' } },
        ],
      },
    });
    const orders = expand(c, 'table:商城/orders');
    // 只有日期 / 时间列给时间范围
    expect(orders?.kind === 'table' && orders.stats?.columns.filter(col => col.range).map(col => col.name)).toEqual(['created_at']);
    const md = toMarkdown(orders!);
    expect(md).toContain('统计截至 2024-07-01T08:00:00.000Z（采集时间）');
    expect(md).toContain('120 行');
    expect(md).toMatch(/`state`.*空值率 5%.*常见取值 已支付（90）、已退款（5）/);
    expect(md).toMatch(/`created_at`.*空值率 12.5%.*时间范围 2024-01-01 00:00:00 ~ 2024-06-30 23:59:59/);
    expect(md).not.toContain('AAA');
    expect(expand(c, 'table:商城/members')).toMatchObject({ stats: null });
    expect(toMarkdown(expand(c, 'table:商城/members')!)).toContain('暂无统计');
    // 源视图不采集
    expect(expand(c, 'table:ERP/v_stores')).toMatchObject({ stats: null });
  });

  it('实体展开带行数与最近一次合并时间；字段展开带所映射源列的样本统计，标明源端样本', () => {
    const c = buildCatalog(withStats());
    expect(expand(c, 'entity:order')).toMatchObject({ stats: { rows: 118, at: '2024-07-03T08:00:00.000Z' } });
    expect(toMarkdown(expand(c, 'entity:order')!)).toContain('118 行，统计截至 2024-07-03T08:00:00.000Z（最近一次合并）');
    expect(expand(c, 'entity:customer')).toMatchObject({ stats: null });
    expect(toMarkdown(expand(c, 'entity:customer')!)).toContain('暂无统计');

    const status = expand(c, 'field:order.status');
    expect(status).toMatchObject({ lineage: [{ source: '商城', table: 'orders', sample: [{ name: 'state', nullRate: 0.05, top: [{ value: '已支付', rows: 90 }, { value: '已退款', rows: 5 }] }] }] });
    expect(toMarkdown(status!)).toMatch(/源端样本 `state`：空值率 5%，常见取值 已支付（90）、已退款（5）/);
    // 读已移出同步范围的表的映射没有样本统计
    expect(expand(c, 'field:order.order_id')).toMatchObject({ lineage: expect.arrayContaining([
      expect.objectContaining({ source: 'ERP', table: 'customers', sample: [{ name: 'id', nullRate: 0 }] }),
      expect.objectContaining({ source: '商城', table: 'orders', sample: [{ name: 'order_id', nullRate: 0 }] }),
      expect.objectContaining({ source: '商城', table: 'legacy_orders', sample: [] }),
    ]) });
    // 源视图的映射没有样本统计
    expect(expand(c, 'field:custom_store.region')).toMatchObject({ lineage: [{ sample: [] }] });
  });

  it('被敏感字段引用的源列、像敏感信息的源列与哈希列没有统计与取值；统计变了，分层输出不变', () => {
    const { text } = everything(withStats());
    for (const word of ['S-MIN-0', 'S-MAX-9', 'S-TOP-1', '13800000001', 'H-TOP-1', 'wx_union_8', 'secret_code', 'unionid']) expect(text, word).not.toContain(word);
    const layout = (i: CatalogInput) => groupedText(buildCatalog(i));
    expect(layout(withStats())).toBe(layout(input()));
    expect(layout(withStats(999))).toBe(layout(withStats()));
  });

  it('已发布的指标、标签与模板产出：进各分组（模板组），按标识展开给键、说明、度量 / 取值、依赖与产出列，搜索命中指标说明；快照变了分层输出不变', () => {
    const withDefinitions = (rows = 1200): CatalogInput => ({
      ...input(),
      definitions: [
        { kind: 'metric', key: 'revenue', version: 2, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\nfilter:\n  - { field: status, op: eq, value: paid }\ndescription: 已支付订单的消费金额\n', spaceId: SPACE },
        { kind: 'metric', key: 'store_orders', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndimensions:\n  - { name: store, path: order.store_id -> custom_store.name }\n', spaceId: SPACE },
        { kind: 'tag', key: 'spender', version: 1, yaml: 'metric: revenue\nrules:\n  - { value: high, when: { gte: 1000 } }\ndefault: low\n', spaceId: SPACE },
      ],
      templates: [{ template: 'rfm', version: 1, params: { lookbackDays: 365 }, spaceId: SPACE, snapshot: { table: 'gold.rfm__t1', rows, at: '2026-10-01T00:00:00.000Z' } }],
    });
    const c = buildCatalog(withDefinitions());
    expect(expand(c, 'metric:revenue')).toEqual({
      kind: 'metric', id: 'metric:revenue', name: 'revenue', description: '已支付订单的消费金额', key: 'revenue', version: 2, spaceId: SPACE,
      base: 'entity:order', measure: 'sum(amount)', dimensions: [], filter: [{ field: 'status', op: 'eq', value: 'paid' }],
      dependencies: { metrics: [], entities: ['entity:order'], fields: ['field:order.amount', 'field:order.status'] },
      system: {
        text: '订单中 status 等于 paid的行，amount 求和',
        claims: [
          { type: 'unit', value: 'unknown' }, { type: 'currency', value: 'unknown' }, { type: 'tax_included', value: 'unknown' },
          { type: 'refund_deducted', value: 'unknown' }, { type: 'time_meaning', value: 'unknown' },
        ],
      },
    });
    expect(expand(c, 'metric:store_orders')).toMatchObject({ measure: 'count()', dimensions: ['store'], description: '' });
    expect(expand(c, 'tag:spender')).toMatchObject({ values: ['high', 'low'], dependencies: { metrics: ['metric:revenue'], entities: [], fields: [] } });
    expect(expand(c, 'template:rfm')).toMatchObject({
      name: 'RFM 分层', params: { lookbackDays: 365 }, entities: ['entity:order', 'entity:customer'],
      columns: expect.arrayContaining([{ name: 'segment', type: 'VARCHAR', description: expect.any(String) }]),
      snapshot: { table: 'gold.rfm__t1', rows: 1200, at: '2026-10-01T00:00:00.000Z' },
    });
    expect(expand(c, 'template:clv')).toBeNull();
    expect(toMarkdown(expand(c, 'metric:revenue')!)).toContain('度量 `sum(amount)`');
    expect(toMarkdown(expand(c, 'template:rfm')!)).toContain('`gold.rfm__t1`，1200 行');

    const orderItems = toMarkdown(groupItems(c, 'group:entity:order')!);
    for (const id of ['metric:revenue', 'metric:store_orders', 'tag:spender']) expect(orderItems).toContain(`- ${id} `);
    expect(toMarkdown(groupItems(c, 'group:templates')!)).toContain('- template:rfm ');
    expect(search(c, '消费金额')[0]?.id).toBe('metric:revenue');
    expect(groupedText(buildCatalog(withDefinitions(5)))).toBe(groupedText(c));
  });

  it('业务概念进目录：进 group:concepts 分组，按名称与定义搜到，展开列定义与关联条目并标「需复核」；目录里没有的关联不出现，关联不进检索文字；没有概念时分层输出与 concepts: [] 逐字节相同', () => {
    const VIP = '00000000-0000-4000-8000-000000000001';
    const ZOMBIE = '00000000-0000-4000-8000-000000000002';
    /** 一行概念（目录只用 conceptId、名称、定义、关联与需复核；行 id、时间与邮箱不进条目） */
    const concept = (over: Partial<Concept & { needsReview: boolean }>): Concept & { needsReview: boolean } => ({
      id: '00000000-0000-4000-8000-00000000000f', tenantId: 'acme', conceptId: VIP, name: '概念', definition: null,
      relatedIds: [], basedOn: [], createdByEmail: 'an@acme.com', createdAt: new Date(0), retiredAt: null, retiredByEmail: null,
      needsReview: false, ...over,
    });
    const withConcepts = (concepts: CatalogInput['concepts']): CatalogInput => ({
      ...input(),
      definitions: [{ kind: 'metric', key: 'revenue', version: 2, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\ndescription: 已支付订单的消费金额\n', spaceId: SPACE }],
      concepts,
    });
    const c = buildCatalog(withConcepts([
      concept({ conceptId: VIP, name: '高价值客户', definition: '近一年消费最多的客户', relatedIds: ['entity:order', 'metric:revenue'], needsReview: true }),
      concept({ conceptId: ZOMBIE, name: '僵尸单', definition: '长期未支付的单', relatedIds: ['metric:gone'] }),
    ]));
    // 条目只有这七个键：不带行 id、创建时间与操作者邮箱（每次修改都是新行，带了差异会冒出无意义的改动键）
    expect(expand(c, `concept:${VIP}`)).toEqual({
      kind: 'concept', id: `concept:${VIP}`, name: '高价值客户', description: '近一年消费最多的客户',
      conceptId: VIP, definition: '近一年消费最多的客户',
      related: [{ id: 'entity:order', name: '订单' }, { id: 'metric:revenue', name: 'revenue' }], needsReview: true,
    });
    // 进 group:concepts 分组，第一层一行汇总（没有概念时这行不出）
    expect(toMarkdown(groupOverview(c))).toMatch(/^- group:concepts 业务概念 2 个$/m);
    const items = toMarkdown(groupItems(c, 'group:concepts')!);
    expect(items).toContain(`- concept:${VIP} 高价值客户`);
    expect(items).toContain(`- concept:${ZOMBIE} 僵尸单`);
    // 按名称与定义里的词搜到；关联条目的标识与名称不进检索文字
    expect(search(c, '高价值客户')[0]?.id).toBe(`concept:${VIP}`);
    expect(search(c, '消费最多')[0]?.id).toBe(`concept:${VIP}`);
    expect(search(c, 'revenue').map(e => e.id)).not.toContain(`concept:${VIP}`);
    // 展开 Markdown：定义、关联条目逐行（标识 + 名称），需复核标明
    const md = toMarkdown(expand(c, `concept:${VIP}`)!);
    expect(md).toContain(`## concept:${VIP} 高价值客户`);
    expect(md).toContain('需复核');
    expect(md).toContain('- 定义：近一年消费最多的客户');
    expect(md).toContain('  - `entity:order` 订单');
    expect(md).toContain('  - `metric:revenue` revenue');
    // 关联的条目不在目录里（已删除的指标）直接丢掉；related 为空时不输出「关联条目」段
    const gone = toMarkdown(expand(c, `concept:${ZOMBIE}`)!);
    expect(gone).not.toContain('metric:gone');
    expect(gone).not.toContain('关联条目');
    expect(expand(c, 'concept:00000000-0000-4000-8000-000000000003')).toBeNull();
    // 关联的条目对当前成员不可见时（restricted 目录里没有源表条目）：概念还在，但不显示那个条目的标识与名称
    const TOUCHED = '00000000-0000-4000-8000-000000000004';
    const touchingTable = buildCatalog(withConcepts([concept({
      conceptId: TOUCHED, name: '看板的单', definition: '看板里数的单', relatedIds: ['table:商城/orders'],
    })]));
    expect(expand(touchingTable, `concept:${TOUCHED}`)).toHaveProperty('related', [{ id: 'table:商城/orders', name: 'orders' }]);
    expect(expand(visibleCatalog(touchingTable, 'restricted'), `concept:${TOUCHED}`)).toHaveProperty('related', []);
    // 不给 concepts 与给空数组：分层总览与各分组组内列表逐字节相同（没有概念的租户输出与改前完全一样）
    const bare = withConcepts(undefined);
    expect(groupedText(buildCatalog(bare))).toBe(groupedText(buildCatalog({ ...bare, concepts: [] })));
    expect(toMarkdown(groupOverview(buildCatalog(bare)))).not.toContain('group:concepts');
  });

  it('指标与标签带最新快照：Markdown 写表名、行数、截至时间与结果粒度（标签每个统一消费者一行，指标按有无维度），没有快照写「还没有快照」；快照变了语义哈希、去统计结果与分层输出不变（#1182）', () => {
    const snap = (rows: number, at: string) => ({ table: `gold.x__${rows}`, rows, at });
    const withSnapshots = (rows = 42916, at = '2026-11-19T00:00:00.000Z'): CatalogInput => ({
      ...input(),
      definitions: [
        { kind: 'metric', key: 'revenue', version: 2, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\n', spaceId: SPACE, snapshot: snap(rows, at) },
        { kind: 'metric', key: 'store_orders', version: 1, yaml: 'base: order\nmeasure: { agg: count }\ndimensions:\n  - { name: store, path: order.store_id -> custom_store.name }\n', spaceId: SPACE, snapshot: snap(rows + 1, at) },
        { kind: 'metric', key: 'orders', version: 1, yaml: 'base: order\nmeasure: { agg: count }\n', spaceId: SPACE },
        { kind: 'tag', key: 'spender', version: 1, yaml: 'metric: revenue\nrules:\n  - { value: high, when: { gte: 1000 } }\ndefault: low\n', spaceId: SPACE, snapshot: snap(rows + 2, at) },
      ],
    });
    const c = buildCatalog(withSnapshots());
    const md = (id: string) => toMarkdown(expand(c, id)!);
    expect(md('metric:revenue')).toContain('- 快照：`gold.x__42916`，42916 行，截至 2026-11-19T00:00:00.000Z（每个消费者一行）');
    expect(md('metric:store_orders')).toContain('- 快照：`gold.x__42917`，42917 行，截至 2026-11-19T00:00:00.000Z（每个消费者×维度取值一行）');
    expect(md('tag:spender')).toContain('- 快照：`gold.x__42918`，42918 行，截至 2026-11-19T00:00:00.000Z（每个统一消费者一行）');
    expect(md('metric:orders')).toContain('- 快照：还没有快照');
    expect(expand(c, 'metric:orders')).not.toHaveProperty('snapshot');

    const changed = buildCatalog(withSnapshots(7, '2026-11-20T00:00:00.000Z'));
    for (const id of ['metric:revenue', 'metric:store_orders', 'tag:spender']) expect(semanticHash(expand(changed, id)!), id).toBe(semanticHash(expand(c, id)!));
    const noSnapshots: CatalogInput = { ...withSnapshots(), definitions: withSnapshots().definitions!.map(({ snapshot: _, ...d }) => d) };
    expect(stripStats(changed)).toEqual(stripStats(c));
    expect(JSON.stringify(stripStats(c))).toBe(JSON.stringify(stripStats(buildCatalog(noSnapshots))));
    expect(groupedText(changed)).toBe(groupedText(c));
  });

  it('条目带 knowledge.aliases 时搜索与 Markdown 含别名（映射字段的在血缘项下）；挂不上的丢掉，没有知识时条目没有 knowledge 键', () => {
    const base = (): CatalogInput => ({
      ...input(),
      definitions: [{ kind: 'metric', key: 'revenue', version: 2, yaml: 'base: order\nmeasure: { agg: sum, field: amount }\n', spaceId: SPACE }],
    });
    const plain = buildCatalog(base());
    const c = buildCatalog({
      ...base(),
      knowledge: {
        byTarget: new Map([
          [knowledgeKey('entity:order'), { aliases: ['交易单'] }],
          [knowledgeKey('field:order.status'), { aliases: ['单据状态'] }],
          [knowledgeKey('field:order.status', 'm-order'), { aliases: ['商城状态'] }],
          [knowledgeKey('metric:revenue'), { aliases: ['营收', 'GMV'] }],
          [knowledgeKey('metric:gone'), { aliases: ['幽灵指标'] }],
          [knowledgeKey('field:order.status', 'm-gone'), { aliases: ['幽灵映射'] }],
          [knowledgeKey('entity:customer'), { aliases: [] }],
        ]),
      },
    });
    expect(expand(c, 'entity:order')).toMatchObject({ knowledge: { aliases: ['交易单'] } });
    expect(expand(c, 'metric:revenue')).toMatchObject({ knowledge: { aliases: ['营收', 'GMV'] } });
    const status = expand(c, 'field:order.status');
    expect(status).toMatchObject({ knowledge: { aliases: ['单据状态'] } });
    const lineage = status?.kind === 'field' ? status.lineage : [];
    expect(lineage.find(l => l.source === '商城')).toMatchObject({ knowledge: { aliases: ['商城状态'] } });
    const orderId = expand(c, 'field:order.order_id');
    expect(orderId?.kind === 'field' && orderId.lineage.length > 1 && orderId.lineage.every(l => !('knowledge' in l))).toBe(true);
    expect(expand(c, 'entity:customer')).not.toHaveProperty('knowledge');

    expect(search(c, '交易单')[0]?.id).toBe('entity:order');
    expect(search(c, '单据状态')[0]?.id).toBe('field:order.status');
    expect(search(c, '商城状态').map(e => e.id)).toContain('field:order.status');
    expect(search(c, 'gmv')[0]?.id).toBe('metric:revenue');
    expect(toMarkdown(expand(c, 'metric:revenue')!)).toContain('- 别名：营收、GMV');
    const md = toMarkdown(status!);
    expect(md).toContain('- 别名：单据状态');
    expect(md).toContain('    - 别名：商城状态');
    expect(toJson(c.entries)).not.toMatch(/幽灵/);

    // 没有知识时与不给 knowledge 一样
    expect(toJson(buildCatalog({ ...base(), knowledge: { byTarget: new Map() } }).entries)).toBe(toJson(plain.entries));
    expect(plain.entries.some(e => 'knowledge' in e || (e.kind === 'field' && e.lineage.some(l => 'knowledge' in l)))).toBe(false);
  });

  it('敏感字段、哈希列与系统列不出现在任何输出里', () => {
    const { ids, text } = everything(input());
    for (const id of ['field:customer.phone', 'field:customer.name', 'field:customer.email', 'field:customer.external_id', 'field:order.x_buyer_phone',
      'field:custom_store.manager_phone', 'relation:custom_store.manager_phone']) expect(ids).not.toContain(id);
    // 敏感的计划列、它们引用的源列、像敏感信息的源列（列名或取值格式）、哈希列与系统列
    for (const word of ['x_buyer_phone', 'buyer_phone', 'manager_phone', 'unionid', 'secret_code', 'mgr', 'contact_x', 'memo', '_hash', '_synced_at', 'external_id']) {
      expect(text, word).not.toContain(word);
    }
  });
});
