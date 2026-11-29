// scripts/eval-mapping/normalize.ts —— 评测比较表达式前的归一化（#1371）：CAST(x AS T) / x::T 先改写成白名单函数（string(x) 等，ADR-0015），再解析加编译，
// 空白、多余括号、函数名大小写、引号列名都由解析器抹掉；解析不了（不在白名单语言里）就退回压缩空白、去掉最外层括号后的写法。
// 列名区分大小写，不转小写。带类型上下文（#1395）时，与目标字段同型的转换函数（string(x) 等）视同裸列名：源列大类与目标一致（integer→decimal 放行）才剥，
// 类型不一致（如 VARCHAR 列转 decimal）仍按不等计分。只在评测里用：产品的发布审查仍按原文比（app/lib/mapping-diff.ts 不动）
import type { FieldType } from '../../app/lib/canonical-model';
import { compileExpression, FUNCTIONS, kindOf, KIND_FIELD_TYPES, parseExpression, type Expr } from '../../app/lib/mapping-expr';

/** 比较表达式时的类型上下文（#1395）：target 是目标字段类型，columnType 按列名查源列类型 */
export interface ExprTypes { target: FieldType; columnType(name: string): string | undefined }

/** SQL 类型名（小写）→ 表达式语言里的转换函数；不在这里的类型改写不动，留给解析报错后退回原文 */
const TYPE_FN: Record<string, string> = {
  varchar: 'string', text: 'string', string: 'string',
  bigint: 'integer', integer: 'integer', int: 'integer',
  double: 'decimal', decimal: 'decimal', numeric: 'decimal',
  boolean: 'boolean', bool: 'boolean',
  timestamptz: 'timestamp', timestamp: 'timestamp', datetime: 'timestamp', date: 'date',
};

/** 类型转换函数（TYPE_FN 的值域）：只有这层函数在源列与目标同型时视同裸列名，lower / round 这类会改值的函数不剥 */
const CONVERSIONS = new Set(Object.values(TYPE_FN));

/** 单引号字符串（'' 转义）闭引号的下标；没有结束就到串尾 */
function endQuote(src: string, start: number): number {
  for (let i = start + 1; i < src.length; i++) {
    if (src[i] === "'") {
      if (src[i + 1] !== "'") return i;
      i++;
    }
  }
  return src.length - 1;
}

/** 与 open 处左括号配对的右括号下标（跳过单引号字符串）；没有为 -1 */
function matchParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "'") { i = endQuote(src, i); continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** CAST(x AS T) 里 AS 的下标（x 的长度就是它）：只在括号深度 0 上找，找不到为 -1 */
function topLevelAs(inner: string): number {
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "'") { i = endQuote(inner, i); continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0 && (c === 'a' || c === 'A') && /^as\b/i.test(inner.slice(i, i + 3)) && !/[\w\u0080-￿]/.test(inner[i - 1] ?? '')) return i;
  }
  return -1;
}

/** 已输出前缀末尾一个主表达式（x::T 的 x）的起点：标识符、数字、单引号字面量、括号组或带函数名的调用 */
function operandStart(out: string): number {
  let i = out.length;
  while (i > 0 && /\s/.test(out[i - 1])) i--;
  if (out[i - 1] === ')') {
    for (let depth = 0; i > 0; i--) {
      const c = out[i - 1];
      if (c === ')') depth++;
      else if (c === '(' && --depth === 0) break;
    }
    i--; // 吃掉配对的左括号
    let j = i;
    while (j > 0 && /[\w\u0080-￿]/.test(out[j - 1])) j--;
    return j < i && /[A-Za-z_\u0080-￿]/.test(out[j] ?? '') ? j : i; // 括号前是函数名时连函数名一起算
  }
  if (out[i - 1] === "'") {
    for (let j = i - 1; j > 0; j--) {
      if (out[j - 1] === "'") {
        if (out[j - 2] !== "'") return j - 1;
        j--;
      }
    }
    return 0;
  }
  let j = i;
  while (j > 0 && /[\w.\u0080-￿]/.test(out[j - 1])) j--;
  return j;
}

/** 把 SQL 写法的类型转换改写成函数形式：CAST(x AS T) → string(x)，y::T → string(y)；不认识的类型原样保留 */
function rewriteSqlCasts(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'") { const end = endQuote(src, i); out += src.slice(i, end + 1); i = end + 1; continue; }
    const cast = /^cast\s*\(/i.exec(src.slice(i));
    if (cast) {
      const open = i + cast[0].length - 1;
      const close = matchParen(src, open);
      const inner = close > 0 ? src.slice(open + 1, close) : '';
      const as = topLevelAs(inner);
      const fn = as >= 0 ? TYPE_FN[inner.slice(as).replace(/^\s*as\b/i, '').trim().toLowerCase()] : undefined;
      if (fn && close > 0) {
        out += `${fn}(${rewriteSqlCasts(inner.slice(0, as))})`;
        i = close + 1;
        continue;
      }
      out += cast[0];
      i += cast[0].length;
      continue;
    }
    if (c === ':' && src[i + 1] === ':') {
      const type = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(src.slice(i + 2));
      const fn = type && TYPE_FN[type[1].toLowerCase()];
      if (fn) {
        const start = operandStart(out);
        out = out.slice(0, start) + `${fn}(${rewriteSqlCasts(out.slice(start))})`;
        i += 2 + type[0].length;
        continue;
      }
      out += '::';
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/** 解析不了时的退路：压缩空白，去掉最外层配对的括号（(a) + (b) 不去） */
function squeeze(src: string): string {
  let t = src.replace(/\s+/g, ' ').trim();
  while (t.length > 1 && t.startsWith('(') && t.endsWith(')')) {
    let depth = 0;
    let outer = true;
    for (let i = 0; i < t.length - 1; i++) {
      if (t[i] === '(') depth++;
      else if (t[i] === ')') depth--;
      if (depth === 0 && i < t.length - 1) { outer = false; break; }
    }
    if (!outer) break;
    t = t.slice(1, -1).trim();
  }
  return t;
}

/**
 * 与目标同型的转换函数视同裸列名（#1395）：顶层是单参数的类型转换、参数是裸列，且函数返回类型等于目标字段类型、
 * 源列大类映射到的字段类型与目标一致（integer→decimal 放行）时，返回列名；其余情况返回 null（照旧归一化）。
 * 源列类型认不出（kindOf 是 other）时不剥；带格式的 date(x, '格式') 这类两个参数的写法也不剥
 */
function unwrapConversion(expr: Expr, types: ExprTypes): string | null {
  if (expr.kind !== 'call' || expr.args.length !== 1 || expr.args[0].kind !== 'column') return null;
  const { fn } = expr;
  const column = expr.args[0];
  const type = types.columnType(column.name);
  if (!type || !CONVERSIONS.has(fn) || FUNCTIONS[fn].returns !== types.target) return null;
  const kind = kindOf(type);
  return kind !== 'other' && (KIND_FIELD_TYPES[kind] === types.target || (kind === 'int' && types.target === 'decimal')) ? column.name : null;
}

/** 归一化一个映射表达式，只用来比较是否等价；types（#1395）带上时与目标同型的转换函数视同裸列名，不带时行为与原来一模一样 */
export function normalizeExpr(src: string, types?: ExprTypes): string {
  const rewritten = rewriteSqlCasts(src);
  try {
    const expr = parseExpression(rewritten);
    const bare = types ? unwrapConversion(expr, types) : null;
    return compileExpression(bare === null ? expr : { kind: 'column', name: bare, offset: expr.offset }, 't');
  } catch {
    return squeeze(rewritten);
  }
}
