import { describe, expect, it } from 'vitest';
import { FlowNode, FlowPort } from '../types';
import {
  distanceToPolyline,
  measureRoute,
  segmentHitsRect,
  validatePort,
  verifyRouteLegality,
} from './grid';
import { solveGridReference } from './grid-reference';
import { solveWithVisibility } from './visibility';
import { SolveInput } from './solver-types';

function makeInput(partial: {
  W: number;
  H: number;
  nodes: FlowNode[];
  source: FlowPort;
  target: FlowPort;
  penalty?: number;
  ports?: FlowPort[];
}): SolveInput {
  return {
    W: partial.W,
    H: partial.H,
    nodes: partial.nodes,
    ports: partial.ports ?? [partial.source, partial.target],
    source: partial.source,
    target: partial.target,
    penalty: partial.penalty ?? 0,
  };
}

describe('端口校验', () => {
  it('合法的四向端口（含负方向 N/W）通过', () => {
    const node: FlowNode = { id: 'n1', title: '框', x: 10, y: 10, w: 8, h: 8 };
    const cases: Array<[FlowPort, boolean]> = [
      [{ id: 'pE', nodeId: 'n1', x: 18, y: 14, dir: 0 }, true], // 右边 E
      [{ id: 'pS', nodeId: 'n1', x: 14, y: 18, dir: 1 }, true], // 下边 S
      [{ id: 'pW', nodeId: 'n1', x: 10, y: 14, dir: 2 }, true], // 左边 W（负 x）
      [{ id: 'pN', nodeId: 'n1', x: 14, y: 10, dir: 3 }, true], // 上边 N（负 y）
    ];
    for (const [port, expected] of cases) {
      const v = validatePort(port, node, [node], 60, 60);
      expect(v.valid, `${port.id} 应合法：${v.valid ? '' : v.reason}`).toBe(expected);
    }
  });

  it('短段被其他框挡住时端口无效（封闭端口）', () => {
    const a: FlowNode = { id: 'a', title: '源框', x: 4, y: 12, w: 6, h: 6 };
    const blocker: FlowNode = { id: 'c', title: '挡板', x: 11, y: 13, w: 3, h: 4 };
    const b: FlowNode = { id: 'b', title: '目标框', x: 30, y: 12, w: 6, h: 6 };
    const source: FlowPort = { id: 'ps', nodeId: 'a', x: 10, y: 15, dir: 0 };
    const target: FlowPort = { id: 'pt', nodeId: 'b', x: 30, y: 15, dir: 2 };
    const v = validatePort(source, a, [a, blocker, b], 40, 30);
    expect(v.valid).toBe(false);
    if (!v.valid) expect(v.reason).toContain('挡住');

    const input = makeInput({ W: 40, H: 30, nodes: [a, blocker, b], source, target, penalty: 2 });
    const vis = solveWithVisibility(input);
    expect(vis.ok).toBe(false);
    if (!vis.ok) expect(vis.reason).toContain('挡住');
    const ref = solveGridReference(input);
    expect(ref.ok).toBe(false);
  });

  it('固定短段越界时端口无效', () => {
    const node: FlowNode = { id: 'edge', title: '贴边框', x: 34, y: 12, w: 6, h: 6 };
    const port: FlowPort = { id: 'p', nodeId: 'edge', x: 40, y: 15, dir: 0 }; // 右边恰在 W=40
    const v = validatePort(port, node, [node], 40, 30);
    expect(v.valid).toBe(false);
    if (!v.valid) expect(v.reason).toContain('越界');
  });

  it('声明方向朝自己框内时端口无效', () => {
    const node: FlowNode = { id: 'n', title: '框', x: 10, y: 10, w: 8, h: 8 };
    // 在上边 y=10 却声明朝下 S，Q=(14,11) 落在自身闭矩形内
    const port: FlowPort = { id: 'p', nodeId: 'n', x: 14, y: 10, dir: 1 };
    const v = validatePort(port, node, [node], 60, 60);
    expect(v.valid).toBe(false);
  });
});

describe('紧贴障碍走线', () => {
  const W = 30;
  const H = 20;
  const a: FlowNode = { id: 'a', title: 'A', x: 2, y: 8, w: 4, h: 4 };
  const b: FlowNode = { id: 'b', title: 'B', x: 24, y: 8, w: 4, h: 4 };
  const wall: FlowNode = { id: 'wall', title: '中挡板', x: 14, y: 2, w: 2, h: 12 }; // y∈[2,14]
  const source: FlowPort = { id: 'pa', nodeId: 'a', x: 6, y: 10, dir: 0 };
  const target: FlowPort = { id: 'pb', nodeId: 'b', x: 24, y: 10, dir: 2 };
  const nodes = [a, b, wall];

  it('最优路径沿挡板外邻线 y=15（与闭矩形间距 1）通过且合法', () => {
    const input = makeInput({ W, H, nodes, source, target, penalty: 0 });
    const vis = solveWithVisibility(input);
    expect(vis.ok).toBe(true);
    if (!vis.ok) throw new Error(vis.reason);
    const legal = verifyRouteLegality({ points: vis.points, source, target, nodes, W, H });
    expect(legal.ok, legal.ok ? '' : legal.reason).toBe(true);

    // 最短长度 28（含两端短段），从挡板下方外邻线 y=15 绕行
    expect(vis.length).toBe(28);
    expect(vis.cost).toBe(28);
    const usesTightLine = vis.points.some(
      (p, i) =>
        i < vis.points.length - 1 &&
        p.y === 15 &&
        vis.points[i + 1].y === 15 &&
        Math.abs(vis.points[i + 1].x - p.x) >= 2,
    );
    expect(usesTightLine).toBe(true);

    // 逐段确认不触碰挡板闭矩形（独立于求解器复核）
    for (let i = 0; i < vis.points.length - 1; i++) {
      const hit = segmentHitsRect(vis.points[i], vis.points[i + 1], wall);
      const isAllowedEndStub = i === 0 || i === vis.points.length - 2;
      if (!isAllowedEndStub) expect(hit).toBe(false);
    }

    const ref = solveGridReference(input);
    expect(ref.ok).toBe(true);
    if (ref.ok) expect(ref.cost).toBe(vis.cost);
  });
});

describe('罚值改变', () => {
  it('P 增大时最优解以长度换转向，且代价公式一致、双算法同价', () => {
    const W = 72;
    const H = 56;
    const a: FlowNode = { id: 'box-a', title: 'A', x: 6, y: 18, w: 10, h: 12 };
    const b: FlowNode = { id: 'box-b', title: 'B', x: 56, y: 18, w: 10, h: 12 };
    const b1: FlowNode = { id: 'b1', title: '挡板一', x: 24, y: 4, w: 3, h: 20 };
    const b2: FlowNode = { id: 'b2', title: '挡板二', x: 36, y: 20, w: 3, h: 20 };
    const b3: FlowNode = { id: 'b3', title: '挡板三', x: 48, y: 4, w: 3, h: 20 };
    const source: FlowPort = { id: 'pa', nodeId: 'box-a', x: 16, y: 24, dir: 0 };
    const target: FlowPort = { id: 'pb', nodeId: 'box-b', x: 56, y: 24, dir: 2 };
    const nodes = [a, b, b1, b2, b3];

    const rows: Array<{ p: number; len: number; turns: number; cost: number }> = [];
    for (const p of [0, 1, 3, 8, 20]) {
      const input = makeInput({ W, H, nodes, source, target, penalty: p });
      const vis = solveWithVisibility(input);
      const ref = solveGridReference(input);
      expect(vis.ok).toBe(true);
      expect(ref.ok).toBe(true);
      if (!vis.ok || !ref.ok) continue;
      expect(vis.cost).toBe(ref.cost);
      const m = measureRoute(vis.points, p);
      expect(m.cost).toBe(vis.cost);
      expect(m.turns).toBe(vis.turns);
      const legal = verifyRouteLegality({ points: vis.points, source, target, nodes, W, H });
      expect(legal.ok, legal.ok ? '' : legal.reason).toBe(true);
      rows.push({ p, len: vis.length, turns: vis.turns, cost: vis.cost });
    }
    // 低罚值存在多转向短路径，高罚值切换到少转向路径
    const low = rows.find((r) => r.p === 0)!;
    const high = rows.find((r) => r.p === 20)!;
    expect(low.turns).toBeGreaterThan(high.turns);
    expect(high.len).toBeGreaterThanOrEqual(low.len);
    // 每个档代价严格等于 length + P*turns
    for (const r of rows) expect(r.cost).toBe(r.len + r.p * r.turns);
  });
});

describe('负向出线', () => {
  it('源端口朝上 N、目标端口朝左 W（负方向）可正确求解且短段方向正确', () => {
    const W = 40;
    const H = 30;
    const a: FlowNode = { id: 'a', title: '源框', x: 8, y: 18, w: 8, h: 8 };
    const b: FlowNode = { id: 'b', title: '目标框', x: 28, y: 6, w: 8, h: 8 };
    // 一块迫使绕行的挡板
    const wall: FlowNode = { id: 'w', title: '墙', x: 19, y: 4, w: 2, h: 18 };
    const source: FlowPort = { id: 'pn', nodeId: 'a', x: 12, y: 18, dir: 3 }; // 上边，朝 N
    const target: FlowPort = { id: 'pw', nodeId: 'b', x: 28, y: 10, dir: 2 }; // 左边，朝 W
    const nodes = [a, b, wall];
    const input = makeInput({ W, H, nodes, source, target, penalty: 2 });
    const vis = solveWithVisibility(input);
    expect(vis.ok).toBe(true);
    if (!vis.ok) throw new Error(vis.reason);
    expect(vis.points[0]).toEqual({ x: 12, y: 18 });
    expect(vis.points[1]).toEqual({ x: 12, y: 17 }); // 沿 N 一格
    const n = vis.points.length;
    expect(vis.points[n - 2]).toEqual({ x: 27, y: 10 }); // Q_t
    expect(vis.points[n - 1]).toEqual({ x: 28, y: 10 }); // 沿 -W 即 +x 进入 P_t
    const legal = verifyRouteLegality({ points: vis.points, source, target, nodes, W, H });
    expect(legal.ok, legal.ok ? '' : legal.reason).toBe(true);

    const ref = solveGridReference(input);
    expect(ref.ok).toBe(true);
    if (ref.ok) expect(ref.cost).toBe(vis.cost);
  });
});

describe('命中距离工具', () => {
  it('点到折线距离用于屏幕容差', () => {
    const pts: PtLike[] = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ];
    expect(distanceToPolyline({ x: 5, y: 3 }, pts)).toBeCloseTo(3, 6);
    expect(distanceToPolyline({ x: 12, y: 5 }, pts)).toBeCloseTo(2, 6);
    expect(distanceToPolyline({ x: 20, y: 20 }, pts)).toBeGreaterThan(10);
  });
});

type PtLike = { x: number; y: number };
