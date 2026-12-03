/**
 * 整数网格几何基础：点、闭矩形、轴对齐线段碰撞、端口有效性、路径度量与合法性校验。
 *
 * 关键语义（题目硬性约束）：
 * - 节点是闭矩形，边界也不可穿过/触碰；
 * - 端口在边的内部整数点，声明朝外方向，先沿该方向走 1 格形成固定短段；
 * - 除“自己端口这个接点”外，任何线段不得触碰任一节点闭矩形；
 * - 短段被其他框挡住或越界 => 端口无效。
 */
import { DIRS, Dir, FlowNode, FlowPort, Pt, oppositeDir } from '../types';

export function ptKey(p: Pt): string {
  return `${p.x},${p.y}`;
}

export function samePt(a: Pt, b: Pt): boolean {
  return a.x === b.x && a.y === b.y;
}

export function rectRight(r: FlowNode): number {
  return r.x + r.w;
}
export function rectBottom(r: FlowNode): number {
  return r.y + r.h;
}

/** 点是否落在闭矩形内（含边界） */
export function pointInClosedRect(p: Pt, r: FlowNode): boolean {
  return p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
}

export function pointInAnyRect(p: Pt, rects: readonly FlowNode[]): FlowNode | null {
  for (const r of rects) if (pointInClosedRect(p, r)) return r;
  return null;
}

/**
 * 两个闭矩形是否相交（边界相触也算相交 —— 节点之间要求互不相交）。
 */
export function rectsIntersectClosed(a: FlowNode, b: FlowNode): boolean {
  return (
    a.x <= b.x + b.w &&
    b.x <= a.x + a.w &&
    a.y <= b.y + b.h &&
    b.y <= a.y + a.h
  );
}

/** 轴对齐线段与闭矩形是否相交（含触碰边界）。线段端点为整数点。 */
export function segmentHitsRect(a: Pt, b: Pt, r: FlowNode): boolean {
  if (a.x === b.x) {
    const x = a.x;
    const yLo = Math.min(a.y, b.y);
    const yHi = Math.max(a.y, b.y);
    return x >= r.x && x <= r.x + r.w && yHi >= r.y && yLo <= r.y + r.h;
  }
  if (a.y === b.y) {
    const y = a.y;
    const xLo = Math.min(a.x, b.x);
    const xHi = Math.max(a.x, b.x);
    return y >= r.y && y <= r.y + r.h && xHi >= r.x && xLo <= r.x + r.w;
  }
  // 本应用的路径全部为轴对齐线段
  throw new Error('segmentHitsRect 仅支持轴对齐线段');
}

export function segmentHitsAnyRect(
  a: Pt,
  b: Pt,
  rects: readonly FlowNode[],
): FlowNode | null {
  for (const r of rects) if (segmentHitsRect(a, b, r)) return r;
  return null;
}

/** 端口固定短段的外端 Q = P + dir（走出一格） */
export function stubOuterPoint(port: Pick<FlowPort, 'x' | 'y' | 'dir'>): Pt {
  const v = DIRS[port.dir];
  return { x: port.x + v.dx, y: port.y + v.dy };
}

export type PortValidity =
  | { valid: true; q: Pt }
  | { valid: false; reason: string; blockerId?: string; blockerTitle?: string };

/**
 * 校验端口：
 * 1. 端口点必须位于所属节点对应边的内部整数点（方向与边一致、非角点）；
 * 2. 固定短段外端必须在画布 [0,W]×[0,H] 内；
 * 3. 短段（单位格）不得进入/触碰任何节点闭矩形 —— 单位整数段的碰撞等价于
 *    外端点 Q 落在某个闭矩形中（含所属节点，方向朝内时即被自己挡住）。
 */
export function validatePort(
  port: FlowPort,
  owner: FlowNode | undefined,
  allNodes: readonly FlowNode[],
  W: number,
  H: number,
): PortValidity {
  if (!owner) {
    return { valid: false, reason: `端口 ${port.id} 缺少所属节点` };
  }
  const edgeOk = isOnDeclaredEdge(port, owner);
  if (!edgeOk) {
    return {
      valid: false,
      reason: `端口 ${port.id} 的声明方向与所在边不一致或位于角点/边外`,
    };
  }
  const q = stubOuterPoint(port);
  if (q.x < 0 || q.x > W || q.y < 0 || q.y > H) {
    return {
      valid: false,
      reason: `端口 ${port.id} 的固定短段越界（外端 ${q.x},${q.y} 超出画布 ${W}×${H}）`,
    };
  }
  const blocker = pointInAnyRect(q, allNodes);
  if (blocker) {
    return {
      valid: false,
      reason: `端口 ${port.id} 的出线短段被「${blocker.title || blocker.id}」挡住`,
      blockerId: blocker.id,
      blockerTitle: blocker.title,
    };
  }
  return { valid: true, q };
}

/** 端口点是否确实在其声明方向对应的边的内部（严格介于两角之间） */
export function isOnDeclaredEdge(port: FlowPort, r: FlowNode): boolean {
  const interiorX = port.x > r.x && port.x < r.x + r.w;
  const interiorY = port.y > r.y && port.y < r.y + r.h;
  switch (port.dir) {
    case 0 /* E：右边 */:
      return port.x === r.x + r.w && interiorY;
    case 1 /* S：下边 */:
      return port.y === r.y + r.h && interiorX;
    case 2 /* W：左边 */:
      return port.x === r.x && interiorY;
    case 3 /* N：上边 */:
      return port.y === r.y && interiorX;
  }
}

/** 由两点求轴对齐线段的行进方向（要求相邻或同一直线；用于长压缩边） */
export function directionOfSegment(a: Pt, b: Pt): Dir {
  if (a.x === b.x) return b.y > a.y ? 1 /* S */ : 3 /* N */;
  if (a.y === b.y) return b.x > a.x ? 0 /* E */ : 2 /* W */;
  throw new Error('directionOfSegment 需要轴对齐线段');
}

export interface RouteMetrics {
  /** 路径总曼哈顿长度（含两端各 1 格固定短段） */
  length: number;
  /** 全程转向次数（短段↔后续、压缩边之间均计入） */
  turns: number;
  /** 目标值 = length + penalty * turns */
  cost: number;
}

/** 计算完整折线路径的长度/转向/代价 */
export function measureRoute(points: readonly Pt[], penalty: number): RouteMetrics {
  let length = 0;
  let turns = 0;
  let prevDir: Dir | null = null;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    const d = directionOfSegment(a, b);
    const segLen = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    if (segLen === 0) continue; // 退化重合点不计
    length += segLen;
    if (prevDir !== null && d !== prevDir) turns += 1;
    prevDir = d;
  }
  return { length, turns, cost: length + penalty * turns };
}

/** 点到轴对齐线段的欧氏距离（用于屏幕容差命中） */
export function distancePointToSegment(p: Pt, a: Pt, b: Pt): number {
  if (a.x === b.x) {
    const yLo = Math.min(a.y, b.y);
    const yHi = Math.max(a.y, b.y);
    const dy = p.y < yLo ? yLo - p.y : p.y > yHi ? p.y - yHi : 0;
    return Math.hypot(p.x - a.x, dy);
  }
  if (a.y === b.y) {
    const xLo = Math.min(a.x, b.x);
    const xHi = Math.max(a.x, b.x);
    const dx = p.x < xLo ? xLo - p.x : p.x > xHi ? p.x - xHi : 0;
    return Math.hypot(p.y - a.y, dx);
  }
  return Math.hypot(p.x - a.x, p.y - a.y);
}

/** 点到整条折线的最小距离 */
export function distanceToPolyline(p: Pt, points: readonly Pt[]): number {
  let best = Infinity;
  for (let i = 0; i < points.length - 1; i++) {
    best = Math.min(best, distancePointToSegment(p, points[i], points[i + 1]));
  }
  return best;
}

/**
 * 独立合法性复核：求解器产出的完整路径必须满足全部几何约束。
 * 引擎在回填前与导出前都会调用，不信任求解器自述。
 *
 * 允许的唯一接触：源端口接点 P_s（源短段与所属节点）、
 * 目标端口接点 P_t（目标短段与所属节点）。
 */
export function verifyRouteLegality(args: {
  points: readonly Pt[];
  source: FlowPort;
  target: FlowPort;
  nodes: readonly FlowNode[];
  W: number;
  H: number;
}): { ok: true } | { ok: false; reason: string } {
  const { points, source, target, nodes, W, H } = args;
  if (points.length < 4) {
    return { ok: false, reason: '路径点数量不足（应包含源端口、两短段外端、目标端口）' };
  }
  const ps = { x: source.x, y: source.y };
  const pt = { x: target.x, y: target.y };
  const qs = stubOuterPoint(source);
  const qt = stubOuterPoint(target);
  if (!samePt(points[0], ps)) return { ok: false, reason: '路径起点不是源端口' };
  if (!samePt(points[points.length - 1], pt)) {
    return { ok: false, reason: '路径终点不是目标端口' };
  }
  if (!samePt(points[1], qs)) return { ok: false, reason: '路径第二段不是源固定短段外端' };
  if (!samePt(points[points.length - 2], qt)) {
    return { ok: false, reason: '路径倒数第二段不是目标固定短段外端' };
  }
  // 短段方向复核
  if (directionOfSegment(points[0], points[1]) !== source.dir) {
    return { ok: false, reason: '源短段方向与端口声明方向不符' };
  }
  if (directionOfSegment(points[points.length - 2], points[points.length - 1]) !== oppositeDir(target.dir)) {
    return { ok: false, reason: '目标端未沿其固定短段反向进入' };
  }

  const sourceNode = nodes.find((n) => n.id === source.nodeId);
  const targetNode = nodes.find((n) => n.id === target.nodeId);

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.x < 0 || a.x > W || a.y < 0 || a.y > H || b.x < 0 || b.x > W || b.y < 0 || b.y > H) {
      return { ok: false, reason: `线段 ${ptKey(a)}→${ptKey(b)} 越出画布` };
    }
    if (a.x !== b.x && a.y !== b.y) {
      return { ok: false, reason: `线段 ${ptKey(a)}→${ptKey(b)} 非轴对齐` };
    }
    const isSourceStub = i === 0;
    const isTargetStub = i === points.length - 2;
    for (const r of nodes) {
      if (!segmentHitsRect(a, b, r)) continue;
      // 源短段只允许在源端口 P_s 处接触所属节点
      if (isSourceStub && sourceNode && r.id === sourceNode.id) {
        const contact = segmentRectContactPoint(a, b, r);
        if (contact && samePt(contact, ps)) continue;
      }
      // 目标短段只允许在目标端口 P_t 处接触所属节点
      if (isTargetStub && targetNode && r.id === targetNode.id) {
        const contact = segmentRectContactPoint(a, b, r);
        if (contact && samePt(contact, pt)) continue;
      }
      return {
        ok: false,
        reason: `线段 ${ptKey(a)}→${ptKey(b)} 触碰节点「${r.title || r.id}」闭矩形`,
      };
    }
  }
  return { ok: true };
}

/** 轴对齐线段与矩形接触时，若接触集为单点则返回该点，否则返回 null（整段重叠） */
function segmentRectContactPoint(a: Pt, b: Pt, r: FlowNode): Pt | null {
  if (a.x === b.x) {
    const x = a.x;
    const yLo = Math.min(a.y, b.y);
    const yHi = Math.max(a.y, b.y);
    const lo = Math.max(yLo, r.y);
    const hi = Math.min(yHi, r.y + r.h);
    if (lo === hi && x >= r.x && x <= r.x + r.w) return { x, y: lo };
    return null;
  }
  const y = a.y;
  const xLo = Math.min(a.x, b.x);
  const xHi = Math.max(a.x, b.x);
  const lo = Math.max(xLo, r.x);
  const hi = Math.min(xHi, r.x + r.w);
  if (lo === hi && y >= r.y && y <= r.y + r.h) return { x: lo, y };
  return null;
}

/** 校验一组节点是否满足“均在画布内部且两两闭矩形不相交”的不变量 */
export function validateNodeLayout(nodes: readonly FlowNode[], W: number, H: number): string[] {
  const errors: string[] = [];
  for (const n of nodes) {
    if (![n.x, n.y, n.w, n.h].every(Number.isInteger)) errors.push(`节点 ${n.id} 坐标/尺寸非整数`);
    if (n.w < 1 || n.h < 1) errors.push(`节点 ${n.id} 尺寸必须为正整数`);
    if (n.x < 0 || n.y < 0 || n.x + n.w > W || n.y + n.h > H) {
      errors.push(`节点 ${n.id}「${n.title}」超出画布 ${W}×${H}`);
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (rectsIntersectClosed(nodes[i], nodes[j])) {
        errors.push(`节点「${nodes[i].title || nodes[i].id}」与「${nodes[j].title || nodes[j].id}」闭矩形相交`);
      }
    }
  }
  return errors;
}
