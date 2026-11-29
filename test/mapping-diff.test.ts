// 映射两个版本合并计划的差异：列的新增 / 删除 / 改动（类型、表达式、值字典、兜底、敏感标记），去重键、取最新字段、身份打通匹配字段、属性取舍名次、行过滤的变化，自定义断言的增删改；
// 没有已发布版本时是首个版本（纯函数）
import { describe, expect, it } from 'vitest';
import type { MergePlan } from '../app/.server/pipeline/mapping-spec';
import { diffPlans } from '../app/lib/mapping-diff';

const plan = (over: Partial<MergePlan> = {}): MergePlan => ({
  entity: 'order',
  table: 'orders',
  columns: [
    { name: 'order_id', type: 'string', expr: 'string(order_id)' },
    { name: 'status', type: 'string', expr: 'status', dictionary: { paid: 'paid', refunded: 'refunded' }, enum: ['paid', 'refunded', 'cancelled'], otherwise: null },
    { name: 'email', type: 'string', expr: 'email', sensitive: true },
  ],
  entityColumns: [],
  key: ['order_id'],
  latest: null,
  ...over,
});

describe('映射版本差异', () => {
  it('没有已发布版本时是首个版本', () => {
    expect(diffPlans(null, plan())).toEqual({ first: true });
  });

  it('内容相同（值字典键顺序不同、标准枚举不同）时没有差异', () => {
    const prev = plan();
    const next = plan({
      columns: prev.columns.map(c => (c.name === 'status' ? { ...c, dictionary: { refunded: 'refunded', paid: 'paid' }, enum: ['paid'] } : c)),
    });
    expect(diffPlans(prev, next)).toEqual({ first: false, added: [], removed: [], changed: [], key: null, latest: null, identity: null, keySpace: null, survivorship: null, where: null, assertions: { added: [], removed: [], changed: [] }, empty: true });
  });

  it('列出新增、删除的列和改了哪些属性的列', () => {
    const prev = plan();
    const next = plan({
      columns: [
        { name: 'order_id', type: 'integer', expr: 'order_id' },
        { name: 'status', type: 'string', expr: 'status', dictionary: { paid: 'paid', refunded: 'cancelled' }, otherwise: 'paid' },
        { name: 'amount', type: 'integer', expr: 'amount' },
      ],
    });
    expect(diffPlans(prev, next)).toMatchObject({
      first: false,
      added: ['amount'],
      removed: ['email'],
      changed: [
        { name: 'order_id', fields: ['type', 'expr'] },
        { name: 'status', fields: ['dictionary', 'otherwise'] },
      ],
      empty: false,
    });
  });

  it('敏感标记、兜底从无到有都算改动；兜底 null 与不写不同', () => {
    const prev = plan({ columns: [{ name: 'phone', type: 'string', expr: 'phone' }, { name: 'status', type: 'string', expr: 'status' }] });
    const next = plan({ columns: [{ name: 'phone', type: 'string', expr: 'phone', sensitive: true }, { name: 'status', type: 'string', expr: 'status', otherwise: null }] });
    expect(diffPlans(prev, next)).toMatchObject({ changed: [{ name: 'phone', fields: ['sensitive'] }, { name: 'status', fields: ['otherwise'] }] });
  });

  it('值字典的增删改、兜底与表达式的变化给出取值明细，只在对应属性改了时给', () => {
    const changed = (prev: MergePlan, next: MergePlan) => {
      const diff = diffPlans(prev, next);
      if (diff.first) throw new Error('两边都有计划，不该是首个版本');
      return diff.changed;
    };
    const prev = plan();
    const next = plan({
      columns: [
        { name: 'order_id', type: 'string', expr: 'order_id' },
        { name: 'status', type: 'string', expr: 'status', dictionary: { zz: 'z', paid: 'paid', refunded: 'cancelled', '': 'unknown' }, otherwise: 'cancelled' },
        { name: 'email', type: 'string', expr: 'email', sensitive: true },
      ],
    });
    expect(changed(prev, next)).toEqual([
      { name: 'order_id', fields: ['expr'], expr: { from: 'string(order_id)', to: 'order_id' } },
      {
        name: 'status', fields: ['dictionary', 'otherwise'],
        dictionary: { added: [['', 'unknown'], ['zz', 'z']], removed: [], changed: [{ key: 'refunded', from: 'refunded', to: 'cancelled' }] },
        otherwise: { from: null, to: 'cancelled' },
      },
    ]);
    // 删掉源值时进 removed；只改字典时其他属性不带明细
    expect(changed(prev, plan({ columns: prev.columns.map(c => (c.name === 'status' ? { ...c, dictionary: { paid: 'paid' } } : c)) })))
      .toEqual([{ name: 'status', fields: ['dictionary'], dictionary: { added: [], removed: [['refunded', 'refunded']], changed: [] } }]);
    // 兜底：没设（undefined）→ 有、有 → 没设、有 → 写成空（null），三种都算改动且给出前后值
    const bare = plan({ columns: [{ name: 'status', type: 'string', expr: 'status', dictionary: { paid: 'paid' } }] });
    const withFallback = plan({ columns: [{ name: 'status', type: 'string', expr: 'status', dictionary: { paid: 'paid' }, otherwise: 'cancelled' }] });
    expect(changed(bare, withFallback)).toEqual([{ name: 'status', fields: ['otherwise'], otherwise: { from: undefined, to: 'cancelled' } }]);
    expect(changed(withFallback, bare)).toEqual([{ name: 'status', fields: ['otherwise'], otherwise: { from: 'cancelled', to: undefined } }]);
    expect(changed(withFallback, plan({ columns: [{ name: 'status', type: 'string', expr: 'status', dictionary: { paid: 'paid' }, otherwise: null }] })))
      .toEqual([{ name: 'status', fields: ['otherwise'], otherwise: { from: 'cancelled', to: null } }]);
  });

  it('去重键、取最新字段、身份打通匹配字段的变化给出前后两边', () => {
    const prev = plan({ identity: { match: ['phone', 'email'] } });
    const next = plan({ key: ['order_id', 'email'], latest: 'updated_at' });
    expect(diffPlans(prev, next)).toMatchObject({
      key: { from: ['order_id'], to: ['order_id', 'email'] },
      latest: { from: null, to: 'updated_at' },
      identity: { from: ['phone', 'email'], to: null },
      empty: false,
    });
    // 匹配字段的顺序是优先级，换顺序也是变化
    expect(diffPlans(plan({ identity: { match: ['phone', 'email'] } }), plan({ identity: { match: ['email', 'phone'] } }))).toMatchObject({
      identity: { from: ['phone', 'email'], to: ['email', 'phone'] },
    });
  });

  it('属性取舍名次与行过滤的从无到有、改值、从有到无都给出前后两边', () => {
    const bare = plan();
    const v1 = plan({ survivorship: { priority: 1 }, where: "status <> 'test'" });
    const v2 = plan({ survivorship: { priority: 2 }, where: "status <> 'void'" });
    expect(diffPlans(bare, v1)).toMatchObject({ survivorship: { from: null, to: 1 }, where: { from: null, to: "status <> 'test'" }, empty: false });
    expect(diffPlans(v1, v2)).toMatchObject({ survivorship: { from: 1, to: 2 }, where: { from: "status <> 'test'", to: "status <> 'void'" }, empty: false });
    expect(diffPlans(v2, bare)).toMatchObject({ survivorship: { from: 2, to: null }, where: { from: "status <> 'void'", to: null }, empty: false });
    // 只改其中一项也不算相同
    expect(diffPlans(bare, plan({ survivorship: { priority: 1 } }))).toMatchObject({ survivorship: { from: null, to: 1 }, where: null, empty: false });
    expect(diffPlans(v1, v1)).toMatchObject({ survivorship: null, where: null, empty: true });
  });

  it('映射级与字段级键空间的变化：映射的键空间给出前后两边，列上算作改了键空间', () => {
    const prev = plan();
    const next = plan({
      keySpace: 'pos',
      columns: prev.columns.map(c => (c.name === 'order_id' ? { ...c, keySpace: 'pos' } : c)),
    });
    expect(diffPlans(prev, next)).toMatchObject({ keySpace: { from: null, to: 'pos' }, changed: [{ name: 'order_id', fields: ['keySpace'] }], empty: false });
    expect(diffPlans(next, next)).toMatchObject({ keySpace: null, changed: [], empty: true });
  });

  it('跨源引用的目标数据源变了算作列的改动；只多了 customerRef 不算', () => {
    const prev = plan();
    const ref = plan({ columns: prev.columns.map(c => (c.name === 'email' ? { ...c, customerRef: true as const } : c)) });
    expect(diffPlans(prev, ref)).toMatchObject({ changed: [], empty: true });
    const next = plan({ columns: ref.columns.map(c => (c.name === 'email' ? { ...c, customerSource: 'src-mall' } : c)) });
    expect(diffPlans(ref, next)).toMatchObject({ changed: [{ name: 'email', fields: ['customerSource'] }], empty: false });
  });

  it('自定义断言按 custom:<字段>:<检查> 比较增、删、改；只有已发布版本没有断言时也照常比较', () => {
    const prev = plan({
      assertions: [
        { field: 'status', check: 'in', values: ['paid'], level: 'warn' },
        { field: 'order_id', check: 'not_null', level: 'error' },
        { field: 'email', check: 'unique', level: 'warn' },
      ],
    });
    const next = plan({
      assertions: [
        { field: 'status', check: 'in', values: ['paid', 'refunded'], level: 'warn' },
        { field: 'order_id', check: 'not_null', level: 'error' },
        { field: 'order_id', check: 'unique', level: 'error' },
      ],
    });
    expect(diffPlans(prev, next)).toMatchObject({
      assertions: { added: ['custom:order_id:unique'], removed: ['custom:email:unique'], changed: ['custom:status:in'] }, empty: false,
    });
    expect(diffPlans(plan(), plan({ assertions: [{ field: 'order_id', check: 'not_null', level: 'warn' }] })))
      .toMatchObject({ assertions: { added: ['custom:order_id:not_null'], removed: [], changed: [] } });
    const range = (min: number, level: 'error' | 'warn' = 'error') => plan({ assertions: [{ field: 'amount', check: 'range', min, level }] });
    expect(diffPlans(range(0), range(1))).toMatchObject({ assertions: { changed: ['custom:amount:range'] } });
    expect(diffPlans(range(0), range(0, 'warn'))).toMatchObject({ assertions: { changed: ['custom:amount:range'] } });
    expect(diffPlans(range(0), range(0))).toMatchObject({ empty: true });
  });
});
