// app/.server/pipeline/model-draft.ts —— 用模型生成映射草稿（ADR-0035，纯函数，不读库、不发请求）：给模型的提示词（表上下文 + 规则草稿作参考）、
// 模型必须遵守的输出 Schema（字段对应、值字典、去重键、身份打通规则，每项带置信度与理由），以及把模型输出转成映射 YAML：
// 以规则草稿为底，保留 table / entity / extensions 等其他顶层键，fields / dedupe / identity 整体换成模型给的，理由写成行尾注释。
// 非 customer 实体不让模型写 identity，写了也忽略（#1321）：提示词不列它的输出格式与规则，模型输出里的 identity 不进 YAML。
// 采用前先按源表单列主键兜底主键字段（#1408）：较弱的模型会把主键与外键对调，主键字段映射的不是源表主键列时改成源表主键列，
// 对调的外键（映射的恰好是主键列的其余字段）退回规则草稿，改过的项在 items 里带 dropped 说明、整份记 partial。
// 转出的 YAML 仍要过映射校验（checkMappingDraft），保存、空跑与双人发布照旧。
// 传了语义目录（ADR-0041）时，user 前面加上目录分层上下文（#855：第一层分组、相关分组的组内列表，目标实体组最前）、目标实体与它的各字段条目、
// 按表名与列名搜出的条目，字段口径以目录为准；不传时消息与原来一致（scripts/eval-mapping 照旧）。
// 另有断言建议：把表上下文与当前映射 YAML 发给模型，模型返回自定义断言列表（每条带置信度与理由），只换掉 YAML 的 assertions 块
import { Document, isCollection, isMap, isScalar, type Node, parseDocument, Scalar, YAMLMap, YAMLSeq } from 'yaml';
import { entityOf } from '../../lib/canonical-model';
import { FUNCTIONS, kindOf, parseExpression, referencedColumns, ref } from '../../lib/mapping-expr';
import { CAPABILITIES } from '../catalog/capabilities';
import { estimateTokens, expand, layeredContext, OVERVIEW_TOKENS, toMarkdown, type Catalog, type CatalogEntry } from '../catalog';
import { deriveProjection } from '../catalog/projection';
import { rank } from '../catalog/rank';
import type { LlmMessage } from '../llm';
import { dataOnlyNotice } from '../llm-prompts';
import type { AssertionLevel } from './assertions';
import { CUSTOM_CHECKS, type CustomAssertion } from './custom-assertions';
import { LOGIN_EVENT } from './identity-engine';
import type { TableContext } from './llm-context';
import type { MappingIssue } from './mapping-spec';

/** 每一项都带的置信度（0..1）与理由 */
interface Reasoned { confidence: number; reason: string }

export interface ModelField extends Reasoned {
  field: string;
  expr: string;
  dictionary?: { from: string; to: string }[];
  otherwise?: string | null;
  sensitive?: boolean;
}

export interface ModelDraft {
  fields: ModelField[];
  dedupe?: Reasoned & { key: string[]; latest?: string };
  identity?: Reasoned & { match: string[] };
}

/** 生成记录里的一项：path 是 fields.<字段>、dedupe、identity，断言建议时是 assertions.<序号>；dropped 是这一项被去掉的原因（校验问题的消息） */
export interface DraftItem { path: string; confidence: number; reason: string; dropped?: string }

const reasoned = {
  confidence: { type: 'number', minimum: 0, maximum: 1 },
  reason: { type: 'string', maxLength: 200 },
};
const names = { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } };

/** 模型输出必须符合的 JSON Schema（chatJson 按它校验） */
export const MODEL_DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['fields'],
  properties: {
    fields: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'expr', 'confidence', 'reason'],
        properties: {
          field: { type: 'string', minLength: 1 },
          expr: { type: 'string', minLength: 1 },
          dictionary: {
            type: 'array',
            items: { type: 'object', additionalProperties: false, required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' } } },
          },
          otherwise: { type: ['string', 'null'] },
          sensitive: { type: 'boolean' },
          ...reasoned,
        },
      },
    },
    dedupe: {
      type: 'object',
      additionalProperties: false,
      required: ['key', 'confidence', 'reason'],
      properties: { key: names, latest: { type: 'string', minLength: 1 }, ...reasoned },
    },
    identity: {
      type: 'object',
      additionalProperties: false,
      required: ['match', 'confidence', 'reason'],
      properties: { match: names, ...reasoned },
    },
  },
} as const;

/** identity 的输出格式行与规则行，只有 customer 实体才放进提示词（#1321） */
const IDENTITY_FORMAT = '  "identity"?: { "match": [字段名，按优先级], "confidence", "reason" } }';
const IDENTITY_RULE = '- identity 只用于 customer 实体，match 必须是 fields 里映射出来的敏感字段（如 email、phone）。';

/** system 提示词（#1321）：customer 实体与原提示词逐字相同；其他实体不列 identity 的输出格式与规则，输出格式对象在 dedupe 行闭合 */
function systemPrompt(entity: string): string {
  const customer = entity === 'customer';
  return [
    '你是 CRM 数据平台的映射助手：把一张源表对应到一个目标实体，只输出一个 JSON 对象，不要输出别的文字。',
    '输入：entity 是目标实体名；table 是源表的结构与列统计（可能带几行敏感列已哈希的样本）；rulesDraft 是按规则生成的映射草稿（YAML），作为参考。',
    '输出格式：',
    '{ "fields": [{ "field": 目标字段名, "expr": 表达式, "dictionary"?: [{ "from": 源取值, "to": 标准取值 }], "otherwise"?: 兜底标准取值或 null, "sensitive"?: 布尔, "confidence": 0 到 1, "reason": 不超过 200 字的依据 }],',
    `  "dedupe"?: { "key": [字段名], "latest"?: 字段名, "confidence", "reason" }${customer ? ',' : ' }'}`,
    ...(customer ? [IDENTITY_FORMAT] : []),
    '规则：',
    '- 表达式只能引用 table.columns 里的列名，写法与 rulesDraft 一致；只能用这些函数：',
    ...Object.values(FUNCTIONS).map(f => `  ${f.signature}：${f.label}`),
    '- 字段名用 rulesDraft 与目标实体里的字段名；拿不准的字段不要输出。',
    '- dictionary 只用于枚举字段，to 必须是该字段的标准取值；rulesDraft 里 sensitive: true 的列与敏感字段不要给 dictionary。',
    '- dedupe 只在去重键不是实体主键时给出，key 与 latest 必须是 fields 里的字段；目标实体的主键字段（如 membership 的 membership_id）映射源表 table.primaryKey 的列，rulesDraft 选的列与源表主键不一致时以源表主键为准；带 ref 的外键字段（如 membership 的 customer_id → customer）映射指向被引用实体的源列，不要留空。',
    ...(customer ? [IDENTITY_RULE] : []),
    `- event 实体的登录事件 event_type 要是 \`${LOGIN_EVENT}\`，设备归属只认它（映射里的 \`login_events\` 可以改成别的取值，起草时不输出这一项）；源表的登录写法不是 \`${LOGIN_EVENT}\` 时，在 event_type 那一项的 reason 里写出源表的登录取值，提醒用户在映射里配置 \`login_events\`。`,
    '- confidence 表示你对这一项的把握，reason 用中文简要说明依据。',
    dataOnlyNotice('user 消息里的 JSON', '列名、注释、top 值、样本取值'),
  ].join('\n');
}

const CATALOG_SYSTEM = [
  '- 成员的消息里先是语义目录：第一层分组、相关分组的组内列表（目标实体组最前）、目标实体与它的各字段条目、按表名与列名搜出的条目，最后一行是上面说的输入（JSON）。',
  '- 字段口径以目录为准：字段的含义、标准取值与业务说明看目录里的字段条目；目录里没有的字段（包括敏感字段）照 rulesDraft 写。',
].join('\n');

/** 按表名与列名搜出的条目最多几条 */
const SEARCH_LIMIT = 10;
/** 搜出的条目估算最多多少 token，超过时减少条数 */
const SEARCH_TOKENS = 4000;

/** 目录各段：分层上下文（第一层分组 + 相关分组的组内列表，目标实体组最前，#855）、目标实体与它的各字段条目、
 * 按「实体名 + 表名 + 列名」排序（rank，内存里派生的 full 投影）出的其余条目（不含能力说明，估算超过 SEARCH_TOKENS 时减少条数） */
function catalogMarkdown(catalog: Catalog, context: TableContext, entity: string): string {
  const target = [expand(catalog, `entity:${entity}`), ...catalog.entries.filter(e => e.kind === 'field' && e.entity === `entity:${entity}`)]
    .filter((e): e is CatalogEntry => e !== null);
  const shown = new Set(target.map(e => e.id));
  const query = [entity, context.table, ...context.columns.map(c => c.name)].join(' ');
  const related = rank(deriveProjection(catalog, 'full'), catalog, query, {}, SEARCH_LIMIT + shown.size + CAPABILITIES.length).map(r => r.entry)
    .filter(e => e.kind !== 'capability' && !shown.has(e.id)).slice(0, SEARCH_LIMIT);
  let n = related.length;
  while (n > 0 && estimateTokens(toMarkdown(related.slice(0, n))) > SEARCH_TOKENS) n--;
  return [
    layeredContext(catalog, related.slice(0, n), OVERVIEW_TOKENS, [`group:entity:${entity}`]),
    `# 目标实体\n\n${toMarkdown(target)}`,
    `# 与源表相关的条目\n\n${toMarkdown(related.slice(0, n))}`,
  ].join('\n\n');
}

/**
 * 发给模型的消息：system 讲清输出格式与规则，user 是目标实体、表上下文与规则草稿（JSON）；
 * 传了目录时 system 加上以目录为准，user 前面加上目录各段，JSON 放在最后一行
 */
export function modelDraftMessages(context: TableContext, entity: string, rulesYaml: string, catalog?: Catalog): LlmMessage[] {
  const input = JSON.stringify({ entity, table: context, rulesDraft: rulesYaml });
  const system = systemPrompt(entity);
  if (!catalog) return [{ role: 'system', content: system }, { role: 'user', content: input }];
  return [
    { role: 'system', content: `${system}\n${CATALOG_SYSTEM}` },
    { role: 'user', content: `${catalogMarkdown(catalog, context, entity)}\n\n# 起草输入\n${input}` },
  ];
}

/** 行尾注释：一行，去掉换行 */
const lineComment = (reason: string) => ` ${reason.replace(/\s+/g, ' ').trim()}`;

/** 一个字段的 YAML 节点：只有表达式时是标量，带值字典、兜底值或敏感标记时是对象；理由写在表达式的行尾注释（表单显示为「依据」） */
function fieldNode(doc: Document, f: ModelField) {
  const expr = new Scalar(f.expr);
  if (f.reason.trim()) expr.comment = lineComment(f.reason);
  if (!f.dictionary && f.otherwise === undefined && f.sensitive === undefined) return expr;
  const spec = new YAMLMap();
  spec.set('expr', expr);
  if (f.dictionary) spec.set('dictionary', doc.createNode(Object.fromEntries(f.dictionary.map(d => [d.from, d.to]))));
  if (f.otherwise !== undefined) spec.set('otherwise', f.otherwise);
  if (f.sensitive !== undefined) spec.set('sensitive', f.sensitive);
  return spec;
}

/** 字段名列表的节点：单行写法，理由写在行尾 */
function namesNode(doc: Document, list: string[], reason: string) {
  const node = doc.createNode(list);
  node.flow = true;
  if (reason.trim()) node.comment = lineComment(reason);
  return node;
}

/**
 * 模型输出 → 映射 YAML 与生成记录的各项。以规则草稿为底：保留 fields / dedupe / identity 以外的顶层键（table、entity、extensions 等），
 * 这三项整体换成模型给的（没给 dedupe / identity 时删掉）；dictionary 数组转成 { 源取值: 标准取值 }。
 * 非 customer 实体不让模型写 identity，写了也忽略（#1321）：不写进 YAML、不进 items，规则草稿里的 identity 照常删掉。
 * 规则草稿的首尾注释讲的是规则的依据，换成模型草稿的说明
 */
export function modelOutputToYaml(rulesYaml: string, out: ModelDraft): { yaml: string; items: DraftItem[] } {
  const doc = parseDocument(rulesYaml);
  const customer = doc.get('entity') === 'customer';
  const items: DraftItem[] = [];
  const fields = new YAMLMap();
  for (const f of out.fields) {
    fields.set(f.field, fieldNode(doc, f));
    items.push({ path: `fields.${f.field}`, confidence: f.confidence, reason: f.reason });
  }
  doc.set('fields', fields);

  if (out.dedupe) {
    const dedupe = new YAMLMap();
    dedupe.set('key', namesNode(doc, out.dedupe.key, out.dedupe.reason));
    if (out.dedupe.latest) dedupe.set('latest', out.dedupe.latest);
    doc.set('dedupe', dedupe);
    items.push({ path: 'dedupe', confidence: out.dedupe.confidence, reason: out.dedupe.reason });
  } else doc.delete('dedupe');

  if (out.identity && customer) {
    const identity = new YAMLMap();
    identity.set('match', namesNode(doc, out.identity.match, out.identity.reason));
    doc.set('identity', identity);
    items.push({ path: 'identity', confidence: out.identity.confidence, reason: out.identity.reason });
  } else doc.delete('identity');

  // 规则草稿的头注释重新解析后可能挂在文档、根节点或第一个键上
  const root = doc.contents as YAMLMap;
  root.commentBefore = null;
  const first = root.items[0]?.key;
  if (isScalar(first)) first.commentBefore = null;
  doc.commentBefore = ' 模型生成的草稿：行尾注释是模型给的依据，请逐项确认后保存';
  doc.comment = null;
  return { yaml: doc.toString({ nullStr: 'null', lineWidth: 0 }), items };
}

/**
 * 校验问题只落在个别项（fields.<字段>、dedupe、identity）时去掉这些项：每个归好类的项用规则草稿里的同名节点替换（字段取 fields.<同名字段>，
 * dedupe / identity 取同名顶层键），规则草稿没有就删掉；items 里对应的项保留模型给的置信度与理由，另带 dropped（同一项有多条问题时用「；」连接）。
 * 有定位不到这三类项的问题（fields 整体、entity、where 等）时返回 null，由调用方整份不采用。只做一轮，去掉后要再校验一次
 */
export function dropItems(rulesYaml: string, yaml: string, items: DraftItem[], issues: MappingIssue[]): { yaml: string; items: DraftItem[] } | null {
  const dropped = new Map<string, string[]>();
  for (const { path, message } of issues) {
    // 问题定位到哪一项：dedupe / identity 是整块，fields 的问题都带字段名
    let target: string | undefined;
    if (path === 'dedupe' || path.startsWith('dedupe.')) target = 'dedupe';
    else if (path === 'identity' || path.startsWith('identity.')) target = 'identity';
    else target = /^fields\.[^.]+/.exec(path)?.[0];
    if (!target) return null;
    dropped.set(target, [...(dropped.get(target) ?? []), message]);
  }
  const doc = parseDocument(yaml);
  const rules = parseDocument(rulesYaml);
  for (const target of dropped.keys()) {
    if (target === 'dedupe' || target === 'identity') {
      const from = rules.get(target, true);
      if (from != null) doc.set(target, from);
      else doc.delete(target);
      continue;
    }
    const name = target.slice('fields.'.length);
    const from = (rules.get('fields', true) as YAMLMap | undefined)?.get(name, true);
    const fields = doc.get('fields', true) as YAMLMap | undefined;
    if (from != null) fields?.set(name, from);
    else fields?.delete(name);
  }
  return {
    yaml: doc.toString({ nullStr: 'null', lineWidth: 0 }),
    // 同一项可能先被主键兜底改回（#1408）、又被校验去掉：两条说明用「；」合起来，不覆盖
    items: items.map(i => {
      if (!dropped.has(i.path)) return i;
      const note = dropped.get(i.path)!.join('；');
      return { ...i, dropped: i.dropped ? `${i.dropped}；${note}` : note };
    }),
  };
}

/** 字段节点引用的源列（去重）：标量节点直接取表达式，对象节点取 expr；不是字段节点或表达式解析不了时为 null */
function columnsOf(node: Node | null | undefined): string[] | null {
  let src: unknown = null;
  if (isMap(node)) src = node.get('expr');
  else if (isScalar(node)) src = node.value;
  if (typeof src !== 'string') return null;
  try {
    return [...new Set(referencedColumns(parseExpression(src)).map(c => c.name))];
  } catch {
    return null;
  }
}

/** 字段节点引用的源列去重后是不是恰好这几列 */
function referencesOnly(node: Node | null | undefined, names: string[]): boolean {
  const cols = columnsOf(node);
  return cols != null && cols.length === names.length && names.every(n => cols.includes(n));
}

/**
 * 采用模型草稿时按源表主键兜底主键字段（#1408）：较弱的模型会把主键与外键对调（如 memberships 的主键列是 card_no，
 * 模型却把 membership_id 映到 member_id、把 customer_id 映到 card_no），主键选错时合并会按错的列去重与关联。
 * 源表与目标实体都是单列主键、模型给主键字段映射的不是源表主键列时改成源表主键列：规则草稿的同名字段引用的正是主键列时
 * 用它的节点（连同依据注释），否则按列类型生成（文本列 ref(pk)、其他 string(ref(pk))）；主键被改回后，映射的恰好是主键列的
 * 其余字段（对调的外键）退回规则草稿的同名字段，没有就删掉。改过的项在 items 里带 dropped 说明，fixed 是它们的路径。
 * 源表主键是多列或没有、实体不是标准实体或多列主键、模型没给主键字段、没传 source 时原样返回（yaml 字符串不重新序列化）
 */
function fixPrimaryKey(
  rulesYaml: string, yaml: string, items: DraftItem[], source?: Pick<TableContext, 'primaryKey' | 'columns'>,
): { yaml: string; items: DraftItem[]; fixed: string[] } {
  if (!source || source.primaryKey.length !== 1) return { yaml, items, fixed: [] };
  const doc = parseDocument(yaml);
  const entity = entityOf(String(doc.get('entity')));
  const pk = source.primaryKey[0];
  if (!entity || entity.key.length !== 1) return { yaml, items, fixed: [] };
  const fields = doc.get('fields', true);
  if (!isMap(fields)) return { yaml, items, fixed: [] };
  const rulesFields = parseDocument(rulesYaml).get('fields', true);
  const fromRules = (name: string) => (isMap(rulesFields) ? rulesFields.get(name, true) : null);
  const keyNode = fields.get(entity.key[0], true);
  if (keyNode == null || referencesOnly(keyNode, [pk])) return { yaml, items, fixed: [] };

  const fixed: string[] = [`fields.${entity.key[0]}`];
  const mark = (path: string, dropped: string): DraftItem[] => items.map(i => (i.path === path ? { ...i, dropped } : i));
  const modelCols = columnsOf(keyNode);
  const from = fromRules(entity.key[0]);
  if (from != null && referencesOnly(from, [pk])) fields.set(entity.key[0], from);
  else {
    // 按源列类型生成，写法照规则草稿给主键拼表达式的地方（mapping-draft.ts）
    const type = source.columns.find(c => c.name === pk)?.type;
    const expr = new Scalar(kindOf(type ?? '') === 'text' ? ref(pk) : `string(${ref(pk)})`);
    expr.comment = lineComment(`源表主键 ${pk}`);
    fields.set(entity.key[0], expr);
  }
  items = mark(`fields.${entity.key[0]}`, `主键应映射源表主键 ${pk}${modelCols ? `，模型映射的是 ${modelCols.join(' + ')}` : ''}，已改回`);

  // 主键已改回：映射的恰好是主键列的其余字段（对调的外键）退回规则草稿，没有可退的就删掉（遍历副本，删掉不影响遍历）
  for (const pair of [...fields.items]) {
    const name = String(pair.key);
    if (name === entity.key[0] || !referencesOnly(pair.value as Node | undefined, [pk])) continue;
    fixed.push(`fields.${name}`);
    const from = fromRules(name);
    if (from != null && !referencesOnly(from, [pk])) {
      fields.set(name, from);
      items = mark(`fields.${name}`, `映射了源表主键 ${pk}，主键已改回，退回规则草稿`);
    } else {
      fields.delete(name);
      items = mark(`fields.${name}`, `映射了源表主键 ${pk}，主键已改回，规则草稿没有这个字段，已删掉`);
    }
  }
  return { yaml: doc.toString({ nullStr: 'null', lineWidth: 0 }), items, fixed };
}

/** adoptModelDraft 的结果：整份通过、部分采用（dropped 是去掉或兜底改回的项的路径，issues 是第一次校验的问题数）或整份不采用 */
export type AdoptedDraft =
  | { status: 'full' | 'partial'; yaml: string; items: DraftItem[]; dropped: string[]; issues: number }
  | { status: 'rejected'; issues: MappingIssue[] };

/**
 * 模型输出 → 采用的映射 YAML（产品的 modelDraftFor 与映射评测共用）：转 YAML 后先按源表主键兜底主键字段（#1408），
 * 再用 check 校验（校验的是兜底后的 YAML），通过就是 full（兜底改回过项时是 partial）；不过时用 dropItems 去掉有问题的
 * 个别项再校验一次，通过就是 partial；定位不到个别项（dropItems 返回 null）时带第一次的问题、第二次仍不过时带第二次的问题，
 * 都是 rejected。check 返回问题列表，空数组表示通过
 */
export async function adoptModelDraft(
  rulesYaml: string, out: ModelDraft, check: (yaml: string) => MappingIssue[] | Promise<MappingIssue[]>,
  source?: Pick<TableContext, 'primaryKey' | 'columns'>,
): Promise<AdoptedDraft> {
  const model = modelOutputToYaml(rulesYaml, out);
  const { yaml, items, fixed } = fixPrimaryKey(rulesYaml, model.yaml, model.items, source);
  const issues = await check(yaml);
  if (!issues.length) return fixed.length
    ? { status: 'partial', yaml, items, dropped: fixed, issues: 0 }
    : { status: 'full', yaml, items, dropped: [], issues: 0 };
  const partial = dropItems(rulesYaml, yaml, items, issues);
  if (!partial) return { status: 'rejected', issues };
  const again = await check(partial.yaml);
  if (again.length) return { status: 'rejected', issues: again };
  return {
    status: 'partial', yaml: partial.yaml, items: partial.items,
    dropped: partial.items.filter(i => i.dropped).map(i => i.path), issues: issues.length,
  };
}

/** 模型建议的一条断言：写法同映射 YAML 的 assertions，另带置信度与理由 */
export type ModelAssertion = CustomAssertion & Reasoned;
export interface AssertionDraft { assertions: ModelAssertion[] }

const LEVELS: AssertionLevel[] = ['error', 'warn'];

/** 断言建议的输出 Schema（chatJson 按它校验）；min / max / values 与检查是否相配、字段是否映射出来由映射校验把关 */
export const ASSERTION_DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['assertions'],
  properties: {
    assertions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field', 'check', 'level', 'confidence', 'reason'],
        properties: {
          field: { type: 'string', minLength: 1 },
          check: { enum: [...CUSTOM_CHECKS] },
          level: { enum: LEVELS },
          min: { type: ['number', 'string'] },
          max: { type: ['number', 'string'] },
          values: { type: 'array', minItems: 1, items: { type: 'string' } },
          ...reasoned,
        },
      },
    },
  },
} as const;

const ASSERTION_SYSTEM = [
  '你是 CRM 数据平台的数据质量助手：为一个映射建议自定义断言，只输出一个 JSON 对象，不要输出别的文字。',
  '输入：table 是源表的结构与列统计（nullRate 空值率、distinct 不同值个数、min / max、top 常见取值；可能带几行敏感列已哈希的样本）；mapping 是当前的映射 YAML。',
  '输出格式：',
  '{ "assertions": [{ "field": 目标字段名, "check": "not_null" | "unique" | "range" | "in", "level": "error" | "warn", "min"?: 下限, "max"?: 上限, "values"?: [取值], "confidence": 0 到 1, "reason": 不超过 200 字的依据 }] }',
  '规则：',
  '- field 只能用 mapping 的 fields 与 extensions 里映射出来的字段名；同一字段的同一种检查只写一条。',
  '- 敏感字段（sensitive: true，或 email、phone 等身份字段）标准层只存哈希，只能用 not_null 或 unique。',
  '- range 只用于数值、日期或时间字段，至少给 min 或 max；数值字段写数字，日期与时间字段写日期文本（如 2024-01-01），min 不大于 max。',
  '- in 只用于文本字段，values 是该字段的标准取值（枚举字段写标准取值，不是源取值）。',
  '- 优先依据列统计：空值率为 0 的列可以 not_null，distinct 等于行数的列可以 unique，min / max 给 range，top 覆盖了全部取值时给 in。',
  '- 拿不准的用 warn，确定违反就是数据错误的才用 error；拿不准的断言不要输出。',
  '- confidence 表示你对这一条的把握，reason 用中文简要说明依据。',
  dataOnlyNotice('user 消息里的 JSON', '列名、注释、top 值、样本取值'),
].join('\n');

/** 断言建议发给模型的消息：system 讲清输出格式与规则，user 是表上下文与当前映射 YAML */
export function assertionDraftMessages(context: TableContext, yaml: string): LlmMessage[] {
  return [
    { role: 'system', content: ASSERTION_SYSTEM },
    { role: 'user', content: JSON.stringify({ table: context, mapping: yaml }) },
  ];
}

/**
 * 模型建议的断言 → 映射 YAML 与生成记录的各项：只换掉 assertions 块（模型没给断言时删掉），其余键与注释原样保留；
 * 每条写成单行对象，理由写成行尾注释，不带置信度与理由字段
 */
export function assertionsToYaml(yaml: string, out: AssertionDraft): { yaml: string; items: DraftItem[] } {
  const doc = parseDocument(yaml);
  const items: DraftItem[] = [];
  const old = doc.get('assertions', true);
  // 文档末尾的注释可能挂在原来的 assertions 块上
  const trailing = isCollection(old) ? old.comment : null;
  if (out.assertions.length) {
    const seq = new YAMLSeq();
    out.assertions.forEach(({ confidence, reason, ...a }, i) => {
      const node = doc.createNode(a);
      node.flow = true;
      if (reason.trim()) node.comment = lineComment(reason);
      seq.items.push(node);
      items.push({ path: `assertions.${i}`, confidence, reason });
    });
    seq.comment = trailing ?? null;
    doc.set('assertions', seq);
  } else {
    doc.delete('assertions');
    if (trailing) doc.comment = doc.comment ? `${doc.comment}\n${trailing}` : trailing;
  }
  return { yaml: doc.toString({ nullStr: 'null', lineWidth: 0 }), items };
}
