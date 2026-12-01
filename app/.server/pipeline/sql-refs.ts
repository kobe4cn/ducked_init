// app/.server/pipeline/sql-refs.ts —— 成员手写 SQL 的表引用检查（源视图 ADR-0022、数据查询工作台 ADR-0036 共用）：
// 在 json_serialize_sql 的解析树里找出引用的每一张表与不允许的东西（表函数、读配置的函数、SHOW 等），由调用方按自己的白名单判断。
// CTE 的可见范围与 DuckDB 绑定时一致：CTE 的定义体只看得到排在它前面的 CTE，递归 CTE 只在 UNION 右半边看得到自己；
// 否则 WITH duckdb_databases AS (SELECT * FROM duckdb_databases) 里的引用会被当成 CTE，实际读的是同名的系统视图
// sensitiveOutputs 另在解析树上算「由敏感源列算出的输出列」（结果解读防别名漏剔，#1318）

/** SQL 引用的一张表；cte 为真时它是所在作用域里可见的 CTE */
export interface TableRef { catalog: string; schema: string; table: string; cte: boolean }

export interface SqlRefs { tables: TableRef[]; forbidden: string[] }

/** 去掉首尾空白与结尾的分号 */
export const normalizeSql = (sql: string) => sql.trim().replace(/[;\s]+$/, '');

/** 能读出会话配置或环境的标量函数 */
const DENIED_FUNCTIONS = new Set(['getenv', 'current_setting', 'getvariable']);

/** 可以出现在 FROM 里的表引用种类；SHOW_REF 另按 allowedShows 判断，其余（表函数等）一律拒绝 */
const ALLOWED_REFS = new Set(['BASE_TABLE', 'SUBQUERY', 'JOIN', 'EXPRESSION_LIST', 'EMPTY', 'PIVOT']);

interface CteEntry { key: string; value: { query?: { node?: unknown } } }

/**
 * 解析树里引用的表与不允许的表引用，所有层级，含子查询与表达式里的子查询。
 * allowedShows 是放行的 SHOW_REF 种类（如 DESCRIBE、SUMMARY），只放行带查询的（DESCRIBE 一张表或一个查询，里面的表照样收集）。
 * 表引用节点带 sample 字段，不带表达式节点的 class 字段，种类也不像查询节点那样以 _NODE 结尾
 */
export function collectRefs(statements: unknown, { allowedShows = new Set<string>() }: { allowedShows?: ReadonlySet<string> } = {}): SqlRefs {
  const out: SqlRefs = { tables: [], forbidden: [] };
  const visit = (node: unknown, ctes: ReadonlySet<string>): void => {
    if (Array.isArray(node)) {
      for (const n of node) visit(n, ctes);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    const defined = (o.cte_map as { map?: CteEntry[] } | undefined)?.map ?? [];
    // 第 i 个 CTE 的定义体只看得到外层与它前面的 CTE；查询本身看得到全部
    defined.forEach((c, i) => visit(c.value, new Set([...ctes, ...defined.slice(0, i).map(d => d.key.toLowerCase())])));
    if (defined.length) ctes = new Set([...ctes, ...defined.map(c => c.key.toLowerCase())]);
    if (o.type === 'RECURSIVE_CTE_NODE') {
      // 递归 CTE 的锚点（left）引用同名表时读的是真实的表，只有递归部分（right）看得到自己
      const self = String(o.cte_name).toLowerCase();
      visit(o.left, new Set([...ctes].filter(c => c !== self)));
      visit(o.right, new Set([...ctes, self]));
      visit([o.modifiers, o.key_targets], ctes);
      return;
    }
    if (o.class === 'FUNCTION' && DENIED_FUNCTIONS.has(String(o.function_name).toLowerCase())) out.forbidden.push(`函数 ${o.function_name}`);
    if ('sample' in o && !('class' in o) && !String(o.type).endsWith('_NODE')) {
      if (o.type === 'BASE_TABLE') {
        const [catalog, schema, table] = [String(o.catalog_name ?? ''), String(o.schema_name ?? ''), String(o.table_name)];
        out.tables.push({ catalog, schema, table, cte: !catalog && !schema && ctes.has(table.toLowerCase()) });
      } else if (o.type === 'TABLE_FUNCTION') {
        out.forbidden.push(`表函数 ${(o.function as { function_name?: string } | undefined)?.function_name ?? ''}`.trim());
      } else if (o.type === 'SHOW_REF') {
        if (!(allowedShows.has(String(o.show_type)) && o.query)) out.forbidden.push('SHOW / DESCRIBE / SUMMARIZE');
      } else if (!ALLOWED_REFS.has(String(o.type))) {
        out.forbidden.push(String(o.type));
      }
    }
    for (const [k, v] of Object.entries(o)) if (k !== 'cte_map') visit(v, ctes);
  };
  visit(statements, new Set());
  return out;
}

/** select 项的输出名（小写）：有别名用别名；没有别名、本身是列引用时取列名的最后一段；星号与其他表达式算不出名字 */
const outputName = (item: unknown): string | null => {
  if (!item || typeof item !== 'object') return null;
  const o = item as Record<string, unknown>;
  if (o.alias) return String(o.alias).toLowerCase();
  if (o.class === 'COLUMN_REF') {
    const names = o.column_names as unknown[] | undefined;
    if (Array.isArray(names) && names.length) return String(names.at(-1)).toLowerCase();
  }
  return null;
};

/** COLUMNS(...) 星号在 refNames 里的标记（不是合法的裸标识符，不会撞上真实列名）：输出列由正则 / lambda 选出的列算出 */
const ANY = '^@columns';

/** sensitiveOutputs 的全部敏感标记（'*' 不是合法的裸标识符，不会撞上真实列名）：见到它整份结果的列都剔，#1360 */
export const ALL_SENSITIVE = '*';

/** select 项表达式里引用的全部列名（小写，column_names 的每一段都算，#1393），含表达式里的标量子查询；COLUMNS(...) 的星号推 ANY 标记
 *  多段引用（s.x / t.col）解析树里分不清前缀是结构体列还是表别名，所以每段都推：s.x 的 s 是派生敏感输出时由此接上，
 *  t.col 的 t 只是表别名、由名字规则照旧判（前缀恰好命中敏感名时多剔，与本模块「宁可多剔」一致） */
const refNames = (item: unknown): string[] => {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (o.class === 'COLUMN_REF') {
      const names = o.column_names as unknown[] | undefined;
      if (Array.isArray(names)) for (const n of names) out.push(String(n).toLowerCase());
    } else if (o.class === 'STAR' && o.columns) {
      // COLUMNS(...) 与 * 同为 STAR，靠 columns: true 区分
      out.push(ANY);
    }
    for (const v of Object.values(o)) walk(v);
  };
  walk(item);
  return out;
};

/** select 项里的结构体整体展开引用（#1420）：s.* / COLUMNS(s.*) / unnest(s) 的输出列是结构体字段名，展开出哪些列静态算不出，
 *  只收两类——class === 'STAR' 且 relation_name 非空（s.* 与 COLUMNS(s.*) 同形，收表名；不看 STAR 自己推的 ANY 标记，
 *  否则不带别名的 COLUMNS(*) 会被误判成整份敏感）；class === 'FUNCTION' 且 function_name 是 unnest（收 refNames，
 *  运行时别名被忽略，有无别名都收）。展开引用命中敏感名或派生敏感输出时整份结果都剔 */
const expandRefs = (item: unknown): string[] => {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (o.class === 'STAR') {
      const rel = o.relation_name;
      if (typeof rel === 'string' && rel) out.push(rel.toLowerCase());
    } else if (o.class === 'FUNCTION' && String(o.function_name ?? '').toLowerCase() === 'unnest') {
      out.push(...refNames(o));
    }
    for (const v of Object.values(o)) walk(v);
  };
  walk(item);
  return out;
};

/** 查询的 select_list 里有没有星号（count(*) 序列化成 count_star 函数，不是 STAR，不会误报）：星号穿过列别名表时展开成哪些源列说不准。
 *  星号 select 项本身（*、t.*、顶层的 columns(...)）看 class；COLUMNS(...) 包在表达式里（columns(*)::varchar）时 select 项不是 STAR，
 *  用 refNames 的 ANY 标记递归找（普通 * 与 t.* 进不了表达式，不用递归找）；递归 CTE 没有 select_list，看锚点与递归两边 */
const hasStar = (node: unknown): boolean => {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
  const o = node as Record<string, unknown>;
  if (o.type === 'SET_OPERATION_NODE' || o.type === 'RECURSIVE_CTE_NODE') return hasStar(o.left) || hasStar(o.right);
  if (Array.isArray(o.select_list)) return (o.select_list as unknown[]).some(it => (it as { class?: unknown } | null)?.class === 'STAR' || refNames(it).includes(ANY));
  return o.node ? hasStar(o.node) : false;
};

/**
 * 解析树（json_serialize_sql 的 statements）里由敏感源列算出的输出列名（小写）：
 * 结果解读按结果列名剔除敏感列，起个别名（birthday as d）就躲过了，所以在解析树上按「这一列由哪些源列算出来」再剔一遍（#1318）。
 * 一个输出列只要引用了名字命中 isSensitive 的列、或引用了已在集合里的输出名就算敏感，算到不动点，CTE、FROM 子查询与多层别名链都能追上；
 * 列别名表（CTE 的 aliases、子查询表引用的 column_name_alias）里的查询有一个输出敏感时整张表的名字都算敏感（宁可多剔）；
 * 集合运算（递归 CTE 的 RECURSIVE_CTE_NODE 也算）的输出名取左边，右边第 i 项敏感时把左边第 i 项也算敏感——右边那一项
 * 没起别名、算不出输出名时（SELECT 'a' AS v UNION ALL SELECT birthday::varchar FROM …）回到解析树按位置看它的引用（#1403）；
 * 任一项带裸星号时（含项本身是 SELECT * FROM (…)、递归 CTE 的锚点 / 递归项）星号展开后按位置对不上，整份按敏感（#1410）。
 * 列引用按 column_names 的每一段算（#1393）：结构体字段访问 s.x 的前缀 s 是派生敏感输出时，取字段的输出列也算敏感；
 * t.col 的表别名、表名段照名字规则判，本身命中敏感名或与派生敏感输出同名时会多剔（宁可多剔）。
 * UNPIVOT 把 ON 子句各列转成 VALUE 列里的行（#1393）：ON 引用的列敏感（名字命中、已在集合里，或是 COLUMNS 的星号）时 VALUE 列算敏感；
 * NAME 列的取值是列名、不是数据，不标敏感。
 * 结构体整体展开（s.* / unnest(s) / COLUMNS(s.*)，#1420）展开出哪些字段静态算不出：被展开的表达式（STAR 的 relation_name、
 * unnest 的实参）引用敏感列或派生敏感输出时，整份结果都剔（'*'）；t.* 的表别名段照名字规则判，恰好命中敏感名或与派生敏感输出
 * 同名时也整份剔（宁可多剔）。
 * 不分作用域；星号展开后就是原列名、由列名规则覆盖，但基表列别名表（FROM t AS x(a, …)）、* RENAME / * REPLACE 的目标名与
 * 带别名的 COLUMNS(...)（正则或 lambda 选列）的输出名静态算不出由哪些源列算出，一律算敏感（宁可多剔）。
 * 还有两种写法连输出名本身都算不出来：COLUMNS(...) 的别名带正则反向引用（columns('birth(day)') as 'x\1' 的输出名是 xday）、
 * 星号穿过列别名表（WITH t(b) AS (SELECT * FROM …)，别名表对上星号展开后的哪一列说不准）——返回值带上全部敏感标记 '*'（#1360），
 * 调用方见到它就整份结果都剔
 */
export function sensitiveOutputs(statements: unknown, isSensitive: (name: string) => boolean): string[] {
  const selects: { items: { output: string | null; refs: string[] }[] }[] = [];
  const renames: { inner: unknown; names: string[] }[] = [];
  const unpivots: { names: string[]; refs: string[] }[] = [];
  const setops: { left: unknown; right: unknown }[] = [];
  const always: string[] = [];
  const expanders: string[][] = [];
  let all = false;
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    if (o.class === 'STAR') {
      // 星号出现在 select_list 里，visit 会递归进来；* RENAME 的输出名换成 value，* REPLACE (phone AS city) 的输出名 key 值却来自 phone，
      // 都不看源列一律算敏感；exclude_list 只去掉列，不用管
      for (const r of (o.rename_list as { value?: unknown }[] | undefined) ?? []) if (r?.value) always.push(String(r.value));
      for (const r of (o.replace_list as { key?: unknown }[] | undefined) ?? []) if (r?.key) always.push(String(r.key));
    }
    if (o.type === 'SELECT_NODE' && Array.isArray(o.select_list)) {
      const items = (o.select_list as unknown[]).map(item => ({ alias: (item as { alias?: unknown } | null)?.alias, output: outputName(item), refs: refNames(item), expand: expandRefs(item) }));
      // COLUMNS(...) 的别名带正则反向引用（'\1'）：输出名是反向引用替换后的名字，静态算不出（#1360）。
      // 别名可能挂在 STAR 上，也可能挂在包住它的外层表达式上（columns('birth(day)')::varchar AS 'x\1'），所以看 select 项本身
      if (items.some(it => String(it.alias ?? '').includes('\\') && it.refs.includes(ANY))) all = true;
      selects.push({ items: items.map(({ output, refs }) => ({ output, refs })) });
      for (const it of items) if (it.expand.length) expanders.push(it.expand);
    } else if (o.type === 'SET_OPERATION_NODE' || o.type === 'RECURSIVE_CTE_NODE') {
      // 任一项带裸星号（hasStar 递归看两边、只看各项自己的 select_list）时按位置对不上输出名，整份按敏感（#1410）
      if (hasStar(o)) all = true;
      setops.push({ left: o.left, right: o.right });
    } else if (o.type === 'PIVOT' && Array.isArray(o.unpivot_names) && o.unpivot_names.length) {
      // UNPIVOT 的表引用（#1393）：顶层 unpivot_names 是 VALUE 列名；ON 子句的列在 pivots[i].entries 里序列化成字面量（ON x → values:[{value:"x"}]），
      // ON * / ON COLUMNS(*) 是 star_expr、展开出的列静态算不出，推 ANY 标记（VALUE 列一律算敏感）；NAME 列（pivots[i].unpivot_names）不收，见头注释
      const refs: string[] = [];
      for (const p of (o.pivots as { entries?: { values?: { value?: unknown }[]; star_expr?: unknown }[] }[] | undefined) ?? [])
        for (const e of p.entries ?? []) {
          if (e.star_expr) refs.push(ANY);
          for (const v of e.values ?? []) refs.push(String(v.value).toLowerCase());
        }
      unpivots.push({ names: (o.unpivot_names as unknown[]).map(String), refs });
    } else if (Array.isArray(o.aliases) && o.aliases.length && o.query) {
      // CTE 的列别名表：WITH t(a, b) AS (…)（WITH RECURSIVE 时 query 里是 RECURSIVE_CTE_NODE）；内层查询带星号时别名表对上展开后的哪一列说不准（#1360）
      renames.push({ inner: o.query, names: (o.aliases as unknown[]).map(String) });
      if (hasStar(o.query)) all = true;
    } else if (Array.isArray(o.column_name_alias) && o.column_name_alias.length && o.subquery) {
      // 子查询表引用的列别名表：FROM (…) AS x(a, b)；内层查询带星号时同样算不出（#1360）
      renames.push({ inner: o.subquery, names: (o.column_name_alias as unknown[]).map(String) });
      if (hasStar(o.subquery)) all = true;
    } else if (Array.isArray(o.column_name_alias) && o.column_name_alias.length) {
      // 基表 / CTE 引用的列别名表：FROM t AS x(a, b, …)（CTE 引用在解析树里也是 BASE_TABLE）——名字对上哪个源列说不准，一律算敏感
      for (const n of o.column_name_alias as unknown[]) always.push(String(n));
    }
    for (const v of Object.values(o)) visit(v);
  };
  visit(statements);
  /** 一个查询的输出名：集合运算取左边，递归 CTE 的输出名也是锚点（left）一边的；{ node, named_param_map } 是语句或子查询的包装 */
  const outputNames = (node: unknown): (string | null)[] => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return [];
    const o = node as Record<string, unknown>;
    if (o.type === 'SET_OPERATION_NODE' || o.type === 'RECURSIVE_CTE_NODE') return outputNames(o.left);
    if (Array.isArray(o.select_list)) return (o.select_list as unknown[]).map(outputName);
    return o.node ? outputNames(o.node) : [];
  };
  const sensitive = new Set<string>();
  for (const n of always) sensitive.add(n.toLowerCase());
  for (const s of selects) for (const it of s.items) if (it.output !== null && it.refs.some(r => r === ANY || isSensitive(r))) sensitive.add(it.output);
  /** 集合运算（含递归 CTE）右边第 i 项敏不敏感（#1403）：右边那一项没起别名时 outputName 是 null、setops 循环原来只看右边的输出名，
   *  敏感带不出来；selects 不记所属节点、按位置找不到 refs，只能回到解析树按位置取第 i 项看它的引用与输出名。
   *  集合运算与递归 CTE 两边都看——A UNION (B UNION C) 里 B 的第 i 项没名字时，C 的敏感要能传上来 */
  const itemSensitive = (node: unknown, i: number): boolean => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const o = node as Record<string, unknown>;
    if (o.type === 'SET_OPERATION_NODE' || o.type === 'RECURSIVE_CTE_NODE') return itemSensitive(o.left, i) || itemSensitive(o.right, i);
    if (Array.isArray(o.select_list)) {
      const item = (o.select_list as unknown[])[i];
      if (item === null || item === undefined) return false;
      if (refNames(item).some(r => r === ANY || isSensitive(r) || sensitive.has(r))) return true;
      const name = outputName(item);
      return name !== null && sensitive.has(name);
    }
    return o.node ? itemSensitive(o.node, i) : false;
  };
  for (;;) {
    const before = sensitive.size;
    for (const s of selects) for (const it of s.items) if (it.output !== null && it.refs.some(r => sensitive.has(r))) sensitive.add(it.output);
    for (const r of renames) if (outputNames(r.inner).some(n => n !== null && sensitive.has(n))) for (const n of r.names) sensitive.add(n.toLowerCase());
    for (const u of unpivots) if (u.refs.some(r => r === ANY || isSensitive(r) || sensitive.has(r))) for (const n of u.names) sensitive.add(n.toLowerCase());
    for (const { left, right } of setops) {
      const l = outputNames(left);
      // 左边第 i 项有输出名、右边第 i 项敏感（右边没起别名的表达式按位置看，#1403）时，左边的输出名算敏感
      l.forEach((name, i) => { if (name !== null && itemSensitive(right, i)) sensitive.add(name); });
    }
    if (sensitive.size === before) break;
  }
  // 结构体整体展开（#1420）：展开引用命中敏感名（isSensitive）、派生敏感输出（不动点循环之后的集合）或 COLUMNS 的星号时，
  // 展开出哪些字段静态算不出，整份结果都剔
  if (expanders.some(exp => exp.some(r => r === ANY || isSensitive(r) || sensitive.has(r)))) all = true;
  return all ? [ALL_SENSITIVE, ...sensitive] : [...sensitive];
}
