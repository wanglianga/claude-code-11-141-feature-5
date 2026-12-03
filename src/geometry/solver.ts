/**
 * 路径求解核心：统一的“带进入方向状态”的 Dijkstra。
 *
 * 状态 = (图顶点, 上一段的行进方向)。
 * 每条移动边权重 = 该段曼哈顿长度 +（方向改变 ? 转向罚值 P : 0）。
 * 目标函数严格等于：总曼哈顿长度 + P × 全程转向次数；
 * “源固定短段 → 第一段”“最后一段 → 目标固定短段”的转向都计入。
 *
 * 平局规则：目标状态按声明固定次序 [E,S,W,N] 取第一个达到最优值的方向；
 * Dijkstra 仅在严格更小时更新前驱，配合固定邻接顺序，结果确定可复现。
 */
import { Dir, DIR_ORDER, FlowPort, Pt, oppositeDir } from '../types';
import { measureRoute, stubOuterPoint, validatePort } from './grid';
import {
  RouteFailure,
  RouteResult,
  RouteSolution,
  SolveInput,
  SolveWorkMetrics,
} from './solver-types';

/** 最小二叉堆（惰性删除） */
class MinHeap {
  private ids: number[] = [];
  private ds: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  push(id: number, d: number): void {
    this.ids.push(id);
    this.ds.push(d);
    let i = this.ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.ds[p] <= this.ds[i]) break;
      this.swap(p, i);
      i = p;
    }
  }

  pop(): { id: number; d: number } | null {
    const n = this.ids.length;
    if (n === 0) return null;
    const top = { id: this.ids[0], d: this.ds[0] };
    const lastId = this.ids.pop() as number;
    const lastD = this.ds.pop() as number;
    if (n > 1) {
      this.ids[0] = lastId;
      this.ds[0] = lastD;
      const len = this.ids.length;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < len && this.ds[l] < this.ds[m]) m = l;
        if (r < len && this.ds[r] < this.ds[m]) m = r;
        if (m === i) break;
        this.swap(m, i);
        i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    const ti = this.ids[a];
    this.ids[a] = this.ids[b];
    this.ids[b] = ti;
    const td = this.ds[a];
    this.ds[a] = this.ds[b];
    this.ds[b] = td;
  }
}

export interface GraphMove {
  u: number;
  len: number;
  dir: Dir;
}

export interface DijkstraArgs {
  algorithm: SolveWorkMetrics['algorithm'];
  vertexCount: number;
  vertexAt: (v: number) => Pt;
  startV: number;
  /** 源固定短段的行进方向（到达 Q_s 时的“上一段方向”） */
  startDir: Dir;
  goalV: number;
  /** 目标端口声明的朝外方向 d_t；末端固定短段行进方向为 opposite(d_t) */
  targetOutwardDir: Dir;
  penalty: number;
  source: FlowPort;
  target: FlowPort;
  neighbors: (v: number) => readonly GraphMove[];
  graphInfo?: Pick<SolveWorkMetrics, 'graphVertices' | 'graphEdges' | 'gridCells' | 'buildMs'>;
}

/** 执行状态 Dijkstra 并组装完整路线 */
export function runStateDijkstra(args: DijkstraArgs): RouteResult {
  const searchStart = nowMs();
  const {
    vertexCount,
    vertexAt,
    startV,
    startDir,
    goalV,
    targetOutwardDir,
    penalty,
    source,
    target,
  } = args;

  const stateCount = vertexCount * 4;
  const dist = new Float64Array(stateCount).fill(Number.POSITIVE_INFINITY);
  const prev = new Int32Array(stateCount).fill(-1);
  const startId = startV * 4 + startDir;
  dist[startId] = 0;

  const heap = new MinHeap();
  heap.push(startId, 0);

  const work: SolveWorkMetrics = {
    algorithm: args.algorithm,
    graphVertices: args.graphInfo?.graphVertices,
    graphEdges: args.graphInfo?.graphEdges,
    gridCells: args.graphInfo?.gridCells,
    buildMs: args.graphInfo?.buildMs ?? 0,
    searchMs: 0,
    statesExpanded: 0,
    relaxations: 0,
    pushes: 1,
  };

  while (heap.size > 0) {
    const entry = heap.pop();
    if (!entry) break;
    const { id, d } = entry;
    if (d > dist[id]) continue; // 过期堆项
    work.statesExpanded += 1;

    const v = id >> 2;
    const inDir = (id & 3) as Dir;
    for (const mv of args.neighbors(v)) {
      const w = mv.len + (mv.dir === inDir ? 0 : penalty);
      const nid = mv.u * 4 + mv.dir;
      work.relaxations += 1;
      const nd = d + w;
      if (nd < dist[nid]) {
        dist[nid] = nd;
        prev[nid] = id;
        heap.push(nid, nd);
        work.pushes += 1;
      }
    }
  }

  work.searchMs = nowMs() - searchStart;

  // 目标端：末段连接器方向 e 与目标短段进入方向 opposite(d_t) 比较，计入末端转向
  const finalStubDir = oppositeDir(targetOutwardDir);
  let bestGoalId = -1;
  let bestTotal = Number.POSITIVE_INFINITY;
  for (const e of DIR_ORDER) {
    const gid = goalV * 4 + e;
    if (!Number.isFinite(dist[gid])) continue;
    const targetTurn = e === finalStubDir ? 0 : penalty;
    const total = dist[gid] + 2 /* 两端固定短段长度各 1 */ + targetTurn;
    if (total < bestTotal) {
      bestTotal = total;
      bestGoalId = gid;
    }
  }

  if (bestGoalId < 0) {
    return {
      ok: false,
      reason: '两端口之间不存在满足闭矩形避让约束的整数直角路径（可能被节点闭矩形完全隔断）',
      metrics: work,
    };
  }

  // 回溯连接器顶点序列 Q_s ... Q_t
  const chainV: number[] = [];
  let cur = bestGoalId;
  let guard = 0;
  while (cur !== -1 && guard++ < stateCount + 1) {
    chainV.push(cur >> 2);
    if (cur === startId) break;
    cur = prev[cur];
  }
  chainV.reverse();
  const connector = chainV.map(vertexAt);

  // 组装完整路线 P_s → Q_s → … → Q_t → P_t
  const full: Pt[] = [
    { x: source.x, y: source.y },
    ...connector,
    { x: target.x, y: target.y },
  ];

  const m = measureRoute(full, penalty);
  const solution: RouteSolution = {
    ok: true,
    points: full,
    length: m.length,
    turns: m.turns,
    cost: m.cost,
    metrics: work,
  };
  // 内部代价与度量一致性自检（整数确定性；不一致说明建模错误）
  if (solution.cost !== bestTotal) {
    return {
      ok: false,
      reason: `求解内部代价不一致：Dijkstra=${bestTotal} 度量=${solution.cost}`,
      metrics: work,
    } satisfies RouteFailure;
  }
  return solution;
}

/** 两个求解器共用的端口预检 */
export function precheckPorts(input: SolveInput):
  | { ok: true; qs: Pt; qt: Pt }
  | { ok: false; result: RouteFailure } {
  const sourceNode = input.nodes.find((n) => n.id === input.source.nodeId);
  const targetNode = input.nodes.find((n) => n.id === input.target.nodeId);
  const sv = validatePort(input.source, sourceNode, input.nodes, input.W, input.H);
  if (!sv.valid) {
    return {
      ok: false,
      result: { ok: false, reason: sv.reason, metrics: emptyMetrics('visibility') },
    };
  }
  const tv = validatePort(input.target, targetNode, input.nodes, input.W, input.H);
  if (!tv.valid) {
    return {
      ok: false,
      result: { ok: false, reason: tv.reason, metrics: emptyMetrics('visibility') },
    };
  }
  return { ok: true, qs: sv.q, qt: tv.q };
}

export function emptyMetrics(algorithm: SolveWorkMetrics['algorithm']): SolveWorkMetrics {
  return {
    algorithm,
    buildMs: 0,
    searchMs: 0,
    statesExpanded: 0,
    relaxations: 0,
    pushes: 0,
  };
}

export function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export { stubOuterPoint };
