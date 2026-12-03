/**
 * 压缩直角可见图（选定的主算法）。
 *
 * 思路：大图中绝大多数整数格点是无障碍空白，逐格搜索会让状态数随 W*H 膨胀。
 * 真正影响最优直角路径的转折点只可能落在“关键整数线”的交点上：
 *   - 画布边界线 x=0/W、y=0/H；
 *   - 每个闭矩形的边界坐标 x/r.x+r.w、y/r.y+r.h（其上的交点被闭矩形占用，会被剔除）
 *     以及紧贴外侧的邻线 x=r.x-1、x=r.x+r.w+1、y=r.y-1、y=r.y+r.h+1
 *     （闭矩形边界不可触碰，最近可行线恰为外邻一格）；
 *   - 每个端口固定短段外端 Q 的 x/y 坐标（端点与端口相关的转向）。
 *
 * 取这些关键线的全部整数交点，剔除落在任一闭矩形内（含边界）的点作为图顶点；
 * 沿每条关键行/列把相邻存活顶点连成长压缩边，并用线段-闭矩形相交做合法性复核
 * （被挡的相邻连接直接不建边）。随后在 (顶点, 进入方向) 状态图上跑带转向罚的
 * Dijkstra，代价模型与整格参考完全一致。
 *
 * 完备性依据：对任意固定转向序列的直角路径，其最短实现会贴到障碍外邻线；
 * 加入转向罚只是在不同转向序列间选择，每个序列的最优实现都在本压缩图中，
 * 因此最优代价与整格参考一致（由差分测试与基准对拍验证）。
 */
import { FlowNode, FlowPort, Pt } from '../types';
import {
  pointInAnyRect,
  ptKey,
  segmentHitsAnyRect,
  stubOuterPoint,
  validatePort,
} from './grid';
import { GraphMove, precheckPorts, runStateDijkstra, nowMs } from './solver';
import { RouteResult, SolveInput } from './solver-types';

export interface CompressedGraph {
  vertices: Pt[];
  index: Map<string, number>;
  /** 无向压缩段对应的有向邻接表 */
  adj: GraphMove[][];
  /** 无向压缩段数量 */
  edgeCount: number;
  buildMs: number;
  /** 构建时使用的几何指纹（调用方可缓存复用） */
  key: string;
}

export interface BuildGraphArgs {
  W: number;
  H: number;
  nodes: readonly FlowNode[];
  /** 全部端口的固定短段外端（只传有效端口；无效端口的 Q 不可用） */
  portOuterPoints?: readonly Pt[];
}

/** 计算几何输入指纹：节点矩形 + 画布 + 端口外端 */
export function geometryKey(args: BuildGraphArgs): string {
  const parts: string[] = [`W${args.W}`, `H${args.H}`];
  for (const r of [...args.nodes].sort((a, b) => a.id.localeCompare(b.id))) {
    parts.push(`N${r.id}:${r.x},${r.y},${r.w},${r.h}`);
  }
  for (const q of [...(args.portOuterPoints ?? [])].sort((a, b) => a.x - b.x || a.y - b.y)) {
    parts.push(`Q${q.x},${q.y}`);
  }
  return parts.join('|');
}

export function buildCompressedGraph(args: BuildGraphArgs): CompressedGraph {
  const start = nowMs();
  const { W, H, nodes } = args;
  const key = geometryKey(args);

  const xs = new Set<number>([0, W]);
  const ys = new Set<number>([0, H]);
  const addRectLines = (r: FlowNode) => {
    xs.add(r.x);
    xs.add(r.x + r.w);
    xs.add(r.x - 1);
    xs.add(r.x + r.w + 1);
    ys.add(r.y);
    ys.add(r.y + r.h);
    ys.add(r.y - 1);
    ys.add(r.y + r.h + 1);
  };
  nodes.forEach(addRectLines);
  for (const q of args.portOuterPoints ?? []) {
    xs.add(q.x);
    ys.add(q.y);
  }

  const xLines = [...xs].filter((x) => Number.isInteger(x) && x >= 0 && x <= W).sort((a, b) => a - b);
  const yLines = [...ys].filter((y) => Number.isInteger(y) && y >= 0 && y <= H).sort((a, b) => a - b);

  // 关键线交点 → 自由顶点（剔除闭矩形内/边界点）
  const vertices: Pt[] = [];
  const index = new Map<string, number>();
  for (const y of yLines) {
    for (const x of xLines) {
      if (pointInAnyRect({ x, y }, nodes)) continue;
      const id = vertices.length;
      vertices.push({ x, y });
      index.set(ptKey({ x, y }), id);
    }
  }

  const adj: GraphMove[][] = vertices.map(() => []);
  let edgeCount = 0;

  // 按行/列组织顶点（顶点按 y 外层、x 内层生成，这里重新分组保证顺序）
  const rows = new Map<number, number[]>();
  const cols = new Map<number, number[]>();
  vertices.forEach((p, id) => {
    let row = rows.get(p.y);
    if (!row) {
      row = [];
      rows.set(p.y, row);
    }
    row.push(id);
    let col = cols.get(p.x);
    if (!col) {
      col = [];
      cols.set(p.x, col);
    }
    col.push(id);
  });

  const addUndirectedEdge = (a: number, b: number) => {
    const pa = vertices[a];
    const pb = vertices[b];
    if (segmentHitsAnyRect(pa, pb, nodes)) return; // 压缩段被挡 → 不建边
    if (pa.y === pb.y) {
      const len = Math.abs(pb.x - pa.x);
      if (len === 0) return;
      if (pb.x > pa.x) {
        adj[a].push({ u: b, len, dir: 0 /* E */ });
        adj[b].push({ u: a, len, dir: 2 /* W */ });
      } else {
        adj[a].push({ u: b, len, dir: 2 /* W */ });
        adj[b].push({ u: a, len, dir: 0 /* E */ });
      }
    } else {
      const len = Math.abs(pb.y - pa.y);
      if (len === 0) return;
      if (pb.y > pa.y) {
        adj[a].push({ u: b, len, dir: 1 /* S */ });
        adj[b].push({ u: a, len, dir: 3 /* N */ });
      } else {
        adj[a].push({ u: b, len, dir: 3 /* N */ });
        adj[b].push({ u: a, len, dir: 1 /* S */ });
      }
    }
    edgeCount += 1;
  };

  for (const ids of rows.values()) {
    ids.sort((i, j) => vertices[i].x - vertices[j].x);
    for (let i = 0; i + 1 < ids.length; i++) addUndirectedEdge(ids[i], ids[i + 1]);
  }
  for (const ids of cols.values()) {
    ids.sort((i, j) => vertices[i].y - vertices[j].y);
    for (let i = 0; i + 1 < ids.length; i++) addUndirectedEdge(ids[i], ids[i + 1]);
  }

  return {
    vertices,
    index,
    adj,
    edgeCount,
    buildMs: nowMs() - start,
    key,
  };
}

/** 用已构建的压缩图求解单条关系（图可按文档版本缓存复用） */
export function solveOnGraph(graph: CompressedGraph, input: SolveInput): RouteResult {
  const pre = precheckPorts(input);
  if (!pre.ok) return pre.result;
  const { qs, qt } = pre;
  const startV = graph.index.get(ptKey(qs));
  const goalV = graph.index.get(ptKey(qt));
  if (startV === undefined || goalV === undefined) {
    return {
      ok: false,
      reason: `压缩图缺少端口短段外端顶点 ${ptKey(qs)} / ${ptKey(qt)}（端口可能无效）`,
      metrics: {
        algorithm: 'visibility',
        graphVertices: graph.vertices.length,
        graphEdges: graph.edgeCount,
        buildMs: graph.buildMs,
        searchMs: 0,
        statesExpanded: 0,
        relaxations: 0,
        pushes: 0,
      },
    };
  }

  return runStateDijkstra({
    algorithm: 'visibility',
    vertexCount: graph.vertices.length,
    vertexAt: (v) => graph.vertices[v],
    startV,
    startDir: input.source.dir,
    goalV,
    targetOutwardDir: input.target.dir,
    penalty: input.penalty,
    source: input.source,
    target: input.target,
    neighbors: (v) => graph.adj[v],
    graphInfo: {
      graphVertices: graph.vertices.length,
      graphEdges: graph.edgeCount,
      buildMs: graph.buildMs,
    },
  });
}

/** 便捷入口：自行收集全部有效端口外端并建图求解 */
export function solveWithVisibility(input: SolveInput): RouteResult {
  const outerPoints: Pt[] = [];
  for (const p of input.ports) {
    const owner = input.nodes.find((n) => n.id === p.nodeId);
    const v = validatePort(p, owner, input.nodes, input.W, input.H);
    if (v.valid) outerPoints.push(v.q);
  }
  const graph = buildCompressedGraph({
    W: input.W,
    H: input.H,
    nodes: input.nodes,
    portOuterPoints: outerPoints,
  });
  return solveOnGraph(graph, input);
}

/** 从文档构建“当前版本”的压缩图（路径引擎每版本构建一次，供全部关系复用） */
export function buildGraphForDoc(doc: {
  width: number;
  height: number;
  nodes: readonly FlowNode[];
  ports: readonly FlowPort[];
}): CompressedGraph {
  const outerPoints: Pt[] = [];
  for (const p of doc.ports) {
    const owner = doc.nodes.find((n) => n.id === p.nodeId);
    const v = validatePort(p, owner, doc.nodes, doc.width, doc.height);
    if (v.valid) outerPoints.push(v.q);
  }
  return buildCompressedGraph({
    W: doc.width,
    H: doc.height,
    nodes: doc.nodes,
    portOuterPoints: outerPoints,
  });
}

export { stubOuterPoint };
