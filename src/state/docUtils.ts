/**
 * 工程文档工具：几何指纹（求解输入版本）、稳定编号生成、示例工程、载入校验、端口落点。
 */
import { Dir, FlowNode, FlowPort, ProjectDoc } from '../types';
import { SCENARIO } from '../geometry/benchmark';
import { sanitizeExecutionConfig } from '../execution/definition';

/**
 * 求解输入版本指纹：只要影响几何/代价的内容变化（画布、罚值、节点矩形、
 * 端口坐标/方向/归属、关系端点），指纹就变化。路径结果绑定该指纹，
 * 旧版本结果不得回填到新版本。
 */
export function docGeometryKey(doc: Pick<ProjectDoc, 'width' | 'height' | 'turnPenalty' | 'nodes' | 'ports' | 'relations'>): string {
  const snap = {
    W: doc.width,
    H: doc.height,
    P: doc.turnPenalty,
    n: doc.nodes.map((n) => [n.id, n.x, n.y, n.w, n.h]),
    p: doc.ports.map((p) => [p.id, p.nodeId, p.x, p.y, p.dir]),
    r: doc.relations.map((r) => [r.id, r.sourcePortId, r.targetPortId]),
  };
  return JSON.stringify(snap);
}

/** 稳定编号生成器：编号在工程内单调递增；从已载入文档恢复序号，避免与既有 id 冲突 */
export class IdGen {
  nodeSeq = 0;
  portSeq = 0;
  relationSeq = 0;

  constructor(doc?: ProjectDoc | null) {
    if (doc) this.sync(doc);
  }

  sync(doc: ProjectDoc): void {
    for (const n of doc.nodes) this.nodeSeq = Math.max(this.nodeSeq, suffixNum(n.id, 'n'));
    for (const p of doc.ports) this.portSeq = Math.max(this.portSeq, suffixNum(p.id, 'p'));
    for (const r of doc.relations) this.relationSeq = Math.max(this.relationSeq, suffixNum(r.id, 'r'));
  }

  nextNodeId(): string {
    return `n${++this.nodeSeq}`;
  }
  nextPortId(): string {
    return `p${++this.portSeq}`;
  }
  nextRelationId(): string {
    return `r${++this.relationSeq}`;
  }

  get nodeNumber(): number {
    return this.nodeSeq;
  }
}

function suffixNum(id: string, prefix: string): number {
  if (!id.startsWith(prefix)) return 0;
  const rest = id.slice(prefix.length);
  return /^\d+$/.test(rest) ? Number(rest) : 0;
}

/** 首次打开的示例工程：题目基准的“双框三挡板”同图（紧凑画布 + 一条有向关系） */
export function createSeedDoc(): ProjectDoc {
  const b2 = { ...SCENARIO.baffle2 };
  return {
    name: '双框三挡板示例',
    width: 88,
    height: 60,
    turnPenalty: 3,
    nodes: [
      { id: 'n1', title: '起始框 A', ...stripScenario(SCENARIO.boxA) },
      { id: 'n2', title: '目标框 B', ...stripScenario(SCENARIO.boxB) },
      { id: 'n3', title: '挡板一', ...stripScenario(SCENARIO.baffle1) },
      { id: 'n4', title: '挡板二（可拖）', ...stripScenario(b2) },
      { id: 'n5', title: '挡板三', ...stripScenario(SCENARIO.baffle3) },
    ],
    ports: [
      { id: 'p1', nodeId: 'n1', x: SCENARIO.portA.x, y: SCENARIO.portA.y, dir: SCENARIO.portA.dir as Dir },
      { id: 'p2', nodeId: 'n2', x: SCENARIO.portB.x, y: SCENARIO.portB.y, dir: SCENARIO.portB.dir as Dir },
    ],
    relations: [{ id: 'r1', sourcePortId: 'p1', targetPortId: 'p2' }],
  };
}

function stripScenario(n: FlowNode): Pick<FlowNode, 'x' | 'y' | 'w' | 'h'> {
  return { x: n.x, y: n.y, w: n.w, h: n.h };
}

export type EdgeKind = 'E' | 'S' | 'W' | 'N';

export const EDGE_DIR: Record<EdgeKind, Dir> = { E: 0, S: 1, W: 2, N: 3 };

/**
 * 在节点指定边上找一个空闲的内部整数点放端口：优先中点，向两侧扩散。
 * 同一边同一位置不重复放置；边内整数点用尽则返回 null。
 */
export function findPortPosition(
  node: FlowNode,
  edge: EdgeKind,
  existing: readonly FlowPort[],
): { x: number; y: number; dir: Dir } | null {
  const occupied = new Set(
    existing.filter((p) => p.nodeId === node.id).map((p) => `${p.x},${p.y}`),
  );
  let candidates: Pt2[] = [];
  if (edge === 'E' || edge === 'W') {
    const x = edge === 'E' ? node.x + node.w : node.x;
    const lo = node.y + 1;
    const hi = node.y + node.h - 1;
    if (lo > hi) return null;
    const mid = Math.round((lo + hi) / 2);
    for (let y = mid; y >= lo; y--) candidates.push({ x, y });
    for (let y = mid + 1; y <= hi; y++) candidates.push({ x, y });
  } else {
    const y = edge === 'S' ? node.y + node.h : node.y;
    const lo = node.x + 1;
    const hi = node.x + node.w - 1;
    if (lo > hi) return null;
    const mid = Math.round((lo + hi) / 2);
    for (let x = mid; x >= lo; x--) candidates.push({ x, y });
    for (let x = mid + 1; x <= hi; x++) candidates.push({ x, y });
  }
  for (const c of candidates) {
    if (!occupied.has(`${c.x},${c.y}`)) return { x: c.x, y: c.y, dir: EDGE_DIR[edge] };
  }
  return null;
}

interface Pt2 {
  x: number;
  y: number;
}

/** 为新节点寻找一个满足画布边界与互不相交不变量的默认位置 */
export function findFreeNodeRect(
  nodes: readonly FlowNode[],
  W: number,
  H: number,
  w: number,
  h: number,
): { x: number; y: number } | null {
  const fits = (x: number, y: number) => {
    const candidate: FlowNode = { id: '__candidate__', title: '', x, y, w, h };
    if (x < 0 || y < 0 || x + w > W || y + h > H) return false;
    return nodes.every((n) => {
      // 闭矩形互不相交（边界相触也不允许）
      return (
        candidate.x + candidate.w < n.x ||
        n.x + n.w < candidate.x ||
        candidate.y + candidate.h < n.y ||
        n.y + n.h < candidate.y
      );
    });
  };
  // 级联优先位置
  for (let k = 0; k < 12; k++) {
    const x = 6 + k * 4;
    const y = 6 + k * 3;
    if (fits(x, y)) return { x, y };
  }
  for (let y = 0; y + h <= H; y++) {
    for (let x = 0; x + w <= W; x++) {
      if (fits(x, y)) return { x, y };
    }
  }
  return null;
}

/** 载入数据的结构校验与规整；不可信数据绝不直接进入模型 */
export function parseDoc(raw: unknown): ProjectDoc | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.nodes) || !Array.isArray(r.ports) || !Array.isArray(r.relations)) return null;
  const W = numOr(r.width, 96);
  const H = numOr(r.height, 60);
  const penalty = numOr(r.turnPenalty, 3);
  if (!Number.isInteger(W) || W < 20 || W > 4000) return null;
  if (!Number.isInteger(H) || H < 20 || H > 4000) return null;
  if (!Number.isInteger(penalty) || penalty < 0 || penalty > 100000) return null;

  const nodes: FlowNode[] = [];
  for (const item of r.nodes as unknown[]) {
    const n = item as Record<string, unknown>;
    const x = numOr(n.x, NaN);
    const y = numOr(n.y, NaN);
    const w = numOr(n.w, NaN);
    const h = numOr(n.h, NaN);
    if (typeof n.id !== 'string' || typeof n.title !== 'string') return null;
    if (![x, y, w, h].every(Number.isInteger) || w < 2 || h < 2) return null;
    if (x < 0 || y < 0 || x + w > W || y + h > H) return null;
    nodes.push({ id: n.id, title: n.title, x, y, w, h });
  }
  const nodeIds = new Set(nodes.map((n) => n.id));
  const ports: FlowPort[] = [];
  const portIds = new Set<string>();
  for (const item of r.ports as unknown[]) {
    const p = item as Record<string, unknown>;
    const x = numOr(p.x, NaN);
    const y = numOr(p.y, NaN);
    const dir = numOr(p.dir, NaN);
    if (typeof p.id !== 'string' || typeof p.nodeId !== 'string') return null;
    if (!nodeIds.has(p.nodeId) || portIds.has(p.id)) return null;
    if (![x, y, dir].every(Number.isInteger) || dir < 0 || dir > 3) return null;
    ports.push({ id: p.id, nodeId: p.nodeId, x, y, dir: dir as Dir });
    portIds.add(p.id);
  }
  const relations: ProjectDoc['relations'] = [];
  const relIds = new Set<string>();
  for (const item of r.relations as unknown[]) {
    const rel = item as Record<string, unknown>;
    if (typeof rel.id !== 'string') return null;
    if (typeof rel.sourcePortId !== 'string' || typeof rel.targetPortId !== 'string') return null;
    if (!portIds.has(rel.sourcePortId) || !portIds.has(rel.targetPortId)) return null;
    if (rel.sourcePortId === rel.targetPortId) return null;
    if (relIds.has(rel.id)) return null;
    relations.push({ id: rel.id, sourcePortId: rel.sourcePortId, targetPortId: rel.targetPortId });
    relIds.add(rel.id);
  }
  const execution = sanitizeExecutionConfig(r.execution);
  return {
    name: typeof r.name === 'string' && r.name.trim() ? r.name : '未命名工程',
    width: W,
    height: H,
    turnPenalty: penalty,
    nodes,
    ports,
    relations,
    ...(execution ? { execution } : {}),
  };
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/** 深拷贝文档（历史快照使用） */
export function cloneDoc(doc: ProjectDoc): ProjectDoc {
  return structuredClone(doc);
}
