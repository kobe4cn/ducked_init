// app/lib/lineage-graph.ts —— 数据地图的关系图：由血缘的关系边（内置的、跨源引用的与登记关系）与已接入的标准层表画出节点与边（指向 customer 的经 _identities 关联，
// event.device_id 经 _device_owner 归到消费者，口径见 ADR-0019；映射里声明的跨源引用标在指向 customer 的边上，ADR-0030），用 dagre 算好坐标；_identities 节点挂上匹配规则与最近一次打通的摘要；
// 打开 showAll 时把未接入的标准实体、已发布自定义实体（registered，含指向它们的登记关系边）也画出来，标为未接入；点表节点给出示例 SQL，
// 一律按租户湖挂载为 lake 来写（ADR-0001/0008），不带连接方式与凭据。前后端共用的纯函数
import { Graph, layout } from '@dagrejs/dagre';
import { CANONICAL_ENTITIES, entityOf } from './canonical-model';
import { customerSourceColumn } from './customer-source';
import type { LineageEdge } from './lineage';

/**
 * 身份打通的现状：匹配规则（读不出来时为 null）与最近一次打通的摘要（还没打通过时为 null），只有计数，不带消费者标识；
 * merged / split 是那次打通合并、拆开的组数（ADR-0029），上一版的结果没有时为 null
 */
export interface IdentityInfo {
  rules: readonly string[] | null;
  summary: { groups: number; records: number; merged?: number | null; split?: number | null } | null;
}

/** 摘要里「合并 N 组、拆开 M 组」那一行；两者都为 0 或没有时为 null，不显示 */
export const identityChangesLabel = (summary: IdentityInfo['summary']) =>
  summary && (summary.merged || summary.split) ? `合并 ${(summary.merged ?? 0).toLocaleString('zh-CN')} 组、拆开 ${(summary.split ?? 0).toLocaleString('zh-CN')} 组` : null;

export interface GraphNode {
  id: string;
  label: string;
  kind: 'entity' | 'identity' | 'device';
  /** 已接入（有已发布映射）；showAll 画出来的未接入标准实体为 false */
  connected: boolean;
  /** 只挂在 _identities 节点上 */
  identity?: IdentityInfo;
  /** 节点中心的坐标 */
  x: number; y: number;
  width: number; height: number;
}

/**
 * connected：两端都已接入；fromField：起点字段，只挂在指向标准实体的 ref / identity 边上，用来对上合并后的孤儿统计（ADR-0019）；
 * crossSource：映射里声明的跨源引用指向的数据源（ADR-0030），按出现顺序，不知道名字时 name 为 null；
 * custom：登记关系（ADR-0019），来自最新已发布自定义实体登记上的关系，不是标准模型内置的
 */
export interface GraphEdge {
  id: string; source: string; target: string; kind: 'ref' | 'identity' | 'device'; label: string; connected: boolean; fromField?: string;
  crossSource?: { sourceId: string; name: string | null }[];
  custom?: true;
}

export interface RelationGraph { nodes: GraphNode[]; edges: GraphEdge[] }

export const IDENTITIES = '_identities';
export const DEVICE_OWNER = '_device_owner';
/** 表节点的尺寸 */
export const NODE_WIDTH = 180;
export const NODE_HEIGHT = 56;
/** 带打通摘要的 _identities 节点多出规则与计数两行；有合并、拆开时再多一行 */
const IDENTITY_HEIGHT = 96;
const IDENTITY_LINE = 14;

const tableOf = (silver: string) => silver.replace(/^silver\./, '');

/** 匹配规则按 customer 的字段名称写，按优先级以「 > 」连接，如「手机号 > 邮箱 > 外部 ID」 */
export const ruleLabels = (rules: readonly string[]) =>
  rules.map(r => entityOf('customer')?.fields.find(f => f.name === r)?.label ?? r).join(' > ');

/** 跨源边的标注：「跨源 · <数据源名>」，不知道名字时只写「跨源」；不是跨源边时为 null */
export function crossSourceLabel(edge: Pick<GraphEdge, 'crossSource'>): string | null {
  if (!edge.crossSource) return null;
  const names = edge.crossSource.flatMap(s => (s.name === null ? [] : [s.name]));
  return names.length ? `跨源 · ${names.join('、')}` : '跨源';
}

/** 跨源边的 data-cross-source：目标数据源 ID 以逗号连接；不是跨源边时为 undefined（不出属性） */
export const crossSourceIds = (edge: Pick<GraphEdge, 'crossSource'>) => edge.crossSource?.map(s => s.sourceId).join(',');

export function relationGraph(input: {
  edges: LineageEdge[]; connected: string[]; showAll: boolean; registered?: string[]; identity?: IdentityInfo | null;
  /** 自定义实体名 → 最新已发布登记的 label（#1578）；标准实体优先，不被同名 key 覆盖 */
  labels?: Record<string, string>;
}): RelationGraph {
  const connected = [...new Set(input.connected)];
  const entity = (id: string, live: boolean): Omit<GraphNode, 'x' | 'y'> =>
    ({ id, label: entityOf(id)?.label ?? input.labels?.[id] ?? id, kind: 'entity', connected: live, width: NODE_WIDTH, height: NODE_HEIGHT });
  const nodes = connected.map(id => entity(id, true));
  // showAll 时把未接入的已发布自定义实体也画出来（标为未接入），否则指向它们的登记关系边会因为终点没有节点被丢掉
  if (input.showAll) nodes.push(
    ...CANONICAL_ENTITIES.filter(e => !connected.includes(e.name)).map(e => entity(e.name, false)),
    ...(input.registered ?? []).filter(id => !connected.includes(id)).map(id => entity(id, false)),
  );
  if (connected.includes('customer')) {
    nodes.push({
      id: IDENTITIES, label: IDENTITIES, kind: 'identity', connected: true, width: NODE_WIDTH,
      ...(input.identity ? { identity: input.identity, height: IDENTITY_HEIGHT + (identityChangesLabel(input.identity.summary) ? IDENTITY_LINE : 0) } : { height: NODE_HEIGHT }),
    });
  }
  if (connected.includes('event')) nodes.push({ id: DEVICE_OWNER, label: DEVICE_OWNER, kind: 'device', connected: true, width: NODE_WIDTH, height: NODE_HEIGHT });
  const nodeIds = new Set(nodes.map(n => n.id));
  const liveIds = new Set(nodes.filter(n => n.connected).map(n => n.id));

  const edges: GraphEdge[] = [];
  for (const e of input.edges) {
    const source = e.from.entity;
    const target = tableOf(e.to.table);
    if (!nodeIds.has(source) || !nodeIds.has(target)) continue;
    const label = e.kind === 'ref' ? `${e.from.field} → ${target}.${e.to.field}`
      : e.kind === 'identity' ? '经 _identities 按 (_customer_source, customer_id) 关联'
      : 'device_id（不带 _source，取最近一次登录）';
    const toEntity = e.kind !== 'device' && target !== IDENTITIES && target !== DEVICE_OWNER;
    const id = `${e.kind}:${source}.${e.from.field}->${target}`;
    // 跨源引用合并到同一字段已有的边上（标准字段已有内置边），没有时（如扩展字段）另起一条
    let edge = edges.find(x => x.id === id);
    if (!edge) {
      edge = { id, source, target, kind: e.kind, label, connected: liveIds.has(source) && liveIds.has(target), ...(toEntity && { fromField: e.from.field }), ...(e.custom && { custom: true }) };
      edges.push(edge);
    }
    if (e.customerSource && !edge.crossSource?.some(s => s.sourceId === e.customerSource)) {
      (edge.crossSource ??= []).push({ sourceId: e.customerSource, name: e.customerSourceName ?? null });
    }
  }
  if (nodeIds.has(IDENTITIES)) {
    edges.push({ id: `identity:customer.customer_id->${IDENTITIES}`, source: 'customer', target: IDENTITIES, kind: 'identity', label: 'customer_id → consumer_id', connected: true });
  }

  const g = new Graph();
  g.setGraph({ rankdir: 'LR', nodesep: 32, ranksep: 120 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) g.setNode(n.id, { width: n.width, height: n.height });
  for (const e of edges) g.setEdge(e.source, e.target);
  layout(g);

  return {
    nodes: nodes.map(n => {
      const { x, y } = g.node(n.id);
      return { ...n, x, y };
    }),
    edges,
  };
}

const lake = (table: string) => `lake.silver."${table}"`;

/** 点表节点时给出的示例 SQL；不认识的节点与未接入的节点（湖里还没有这张表）返回 null */
export function sampleSql(nodeId: string, graph: RelationGraph): string | null {
  if (!graph.nodes.some(n => n.id === nodeId && n.connected)) return null;
  const identitiesTable = lake(IDENTITIES);
  if (nodeId === 'customer') {
    return [
      '-- 每条消费者记录对应的统一消费者',
      'SELECT i.consumer_id, c.*',
      `FROM ${lake('customer')} c`,
      `JOIN ${identitiesTable} i ON i._source = c._source AND i.customer_id = c.customer_id`,
      'LIMIT 100;',
    ].join('\n');
  }
  if (nodeId === IDENTITIES) {
    return [
      '-- 每个统一消费者归并了几条源端记录',
      'SELECT consumer_id, count(*) AS records',
      `FROM ${identitiesTable}`,
      'GROUP BY consumer_id',
      'ORDER BY records DESC',
      'LIMIT 100;',
    ].join('\n');
  }
  if (nodeId === DEVICE_OWNER) {
    return [
      '-- 匿名事件按设备最近一次登录归到消费者',
      'SELECT e.*, d.consumer_id',
      `FROM ${lake('event')} e LEFT JOIN ${lake(DEVICE_OWNER)} d ON d.device_id = e.device_id`,
      'LIMIT 100;',
    ].join('\n');
  }
  const toCustomer = graph.edges.find(e => e.kind === 'identity' && e.source === nodeId && e.target === 'customer');
  if (toCustomer) {
    // 引用列旁的数据源列：跨源引用时是目标数据源（ADR-0030）
    const field = toCustomer.fromField ?? 'customer_id';
    return [
      '-- 按统一消费者汇总',
      'SELECT i.consumer_id, count(*) AS records',
      `FROM ${lake(nodeId)} t`,
      `JOIN ${identitiesTable} i ON i._source = t."${customerSourceColumn(field)}" AND i.customer_id = t."${field}"`,
      'GROUP BY i.consumer_id',
      'ORDER BY records DESC',
      'LIMIT 100;',
    ].join('\n');
  }
  return `SELECT *\nFROM ${lake(nodeId)}\nLIMIT 100;`;
}
