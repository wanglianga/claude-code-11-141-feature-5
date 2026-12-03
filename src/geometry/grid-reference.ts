/**
 * 小图整格参考求解器：
 * 在完整整数网格 [0,W]×[0,H] 上，把“不在任何节点闭矩形内”的格点作为自由顶点，
 * 相邻自由格点之间的单位边即可行（整数单位轴对齐线段与整数闭矩形相交必经过
 * 被占端点，故端点自由等价于线段不触碰任何闭矩形）。
 *
 * 该算法不做任何压缩，是压缩可见图算法的最优代价参考基准；
 * 仅用于小网格 / 基准对照与差分测试，大图空白区域会使状态数随 W*H 膨胀。
 */
import { Dir, Pt } from '../types';
import { pointInAnyRect, ptKey, stubOuterPoint } from './grid';
import { GraphMove, precheckPorts, runStateDijkstra, nowMs } from './solver';
import { RouteResult, SolveInput } from './solver-types';

export function solveGridReference(input: SolveInput): RouteResult {
  const pre = precheckPorts(input);
  if (!pre.ok) {
    // 参考算法的指标标记为 grid-reference
    return { ...pre.result, metrics: { ...pre.result.metrics, algorithm: 'grid-reference' } };
  }
  const { qs, qt } = pre;
  const { W, H, nodes, penalty } = input;

  const buildStart = nowMs();
  const stride = W + 1;
  const cellCount = stride * (H + 1);
  const free = new Uint8Array(cellCount);
  for (let y = 0; y <= H; y++) {
    for (let x = 0; x <= W; x++) {
      if (!pointInAnyRect({ x, y }, nodes)) free[y * stride + x] = 1;
    }
  }
  const buildMs = nowMs() - buildStart;

  const startV = qs.y * stride + qs.x;
  const goalV = qt.y * stride + qt.x;
  if (!free[startV] || !free[goalV]) {
    return {
      ok: false,
      reason: '端口固定短段外端落在节点闭矩形内（端口无效）',
      metrics: {
        algorithm: 'grid-reference',
        gridCells: cellCount,
        buildMs,
        searchMs: 0,
        statesExpanded: 0,
        relaxations: 0,
        pushes: 0,
      },
    };
  }

  const vertexAt = (v: number): Pt => ({ x: v % stride, y: Math.floor(v / stride) });
  const neighbors = (v: number): readonly GraphMove[] => {
    const x = v % stride;
    const y = Math.floor(v / stride);
    const out: GraphMove[] = [];
    // 固定方向次序 E,S,W,N
    const deltas: ReadonlyArray<{ dx: number; dy: number; dir: Dir }> = [
      { dx: 1, dy: 0, dir: 0 },
      { dx: 0, dy: 1, dir: 1 },
      { dx: -1, dy: 0, dir: 2 },
      { dx: 0, dy: -1, dir: 3 },
    ];
    for (const d of deltas) {
      const nx = x + d.dx;
      const ny = y + d.dy;
      if (nx < 0 || nx > W || ny < 0 || ny > H) continue;
      const nv = ny * stride + nx;
      if (!free[nv]) continue;
      out.push({ u: nv, len: 1, dir: d.dir });
    }
    return out;
  };

  return runStateDijkstra({
    algorithm: 'grid-reference',
    vertexCount: cellCount,
    vertexAt,
    startV,
    startDir: input.source.dir,
    goalV,
    targetOutwardDir: input.target.dir,
    penalty,
    source: input.source,
    target: input.target,
    neighbors,
    graphInfo: { gridCells: cellCount, buildMs },
  });
}

/** 仅供测试/调试：返回自由格点集合的键（检查网格准备结果） */
export function freeGridKeys(input: SolveInput): Set<string> {
  const keys = new Set<string>();
  for (let y = 0; y <= input.H; y++) {
    for (let x = 0; x <= input.W; x++) {
      if (!pointInAnyRect({ x, y }, input.nodes)) keys.add(ptKey({ x, y }));
    }
  }
  return keys;
}

export { stubOuterPoint };
