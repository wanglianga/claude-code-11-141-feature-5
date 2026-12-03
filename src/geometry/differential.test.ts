import { describe, expect, it } from 'vitest';
import { Dir, FlowNode, FlowPort } from '../types';
import { validatePort, verifyRouteLegality } from './grid';
import { solveGridReference } from './grid-reference';
import { solveWithVisibility } from './visibility';

/**
 * 随机差分测试：在大量随机合法布局（互不相交闭矩形 + 边内整数端口）上，
 * 断言压缩可见图与完整整数格参考的最优代价一致，且压缩路径通过独立合法性复核。
 * 这是“选定算法等价于小图整格参考最优代价”的核心证据。
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rectsDisjointClosed(a: FlowNode, b: FlowNode): boolean {
  // 严格不相交（边界不相触）
  return (
    a.x + a.w < b.x ||
    b.x + b.w < a.x ||
    a.y + a.h < b.y ||
    b.y + b.h < a.y
  );
}

function randomLayout(rand: () => number, big: boolean): { W: number; H: number; nodes: FlowNode[] } {
  const W = big ? 90 + Math.floor(rand() * 70) : 24 + Math.floor(rand() * 26);
  const H = big ? 60 + Math.floor(rand() * 40) : 20 + Math.floor(rand() * 18);
  const count = 2 + Math.floor(rand() * 5); // 2..6 个节点
  const nodes: FlowNode[] = [];
  for (let i = 0; i < count; i++) {
    const w = 3 + Math.floor(rand() * 6);
    const h = 3 + Math.floor(rand() * 6);
    let placed: FlowNode | null = null;
    for (let attempt = 0; attempt < 300; attempt++) {
      const x = Math.floor(rand() * (W - w + 1));
      const y = Math.floor(rand() * (H - h + 1));
      const candidate: FlowNode = { id: `n${i}`, title: `节点${i}`, x, y, w, h };
      if (nodes.every((n) => rectsDisjointClosed(candidate, n))) {
        placed = candidate;
        break;
      }
    }
    if (placed) nodes.push(placed);
  }
  return { W, H, nodes };
}

/** 在节点随机边上找一个合法（短段不被挡/不越界）的端口；失败返回 null */
function randomValidPort(
  rand: () => number,
  node: FlowNode,
  nodes: FlowNode[],
  W: number,
  H: number,
  id: string,
): FlowPort | null {
  const dirs: Dir[] = [0, 1, 2, 3];
  // 打乱方向
  for (let i = dirs.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [dirs[i], dirs[j]] = [dirs[j], dirs[i]];
  }
  for (const dir of dirs) {
    const alongChoices: number[] = [];
    if (dir === 0 || dir === 2) {
      for (let y = node.y + 1; y <= node.y + node.h - 1; y++) alongChoices.push(y);
    } else {
      for (let x = node.x + 1; x <= node.x + node.w - 1; x++) alongChoices.push(x);
    }
    // 随机起点遍历
    const start = Math.floor(rand() * alongChoices.length);
    for (let k = 0; k < alongChoices.length; k++) {
      const along = alongChoices[(start + k) % alongChoices.length];
      const port: FlowPort =
        dir === 0
          ? { id, nodeId: node.id, x: node.x + node.w, y: along, dir }
          : dir === 2
            ? { id, nodeId: node.id, x: node.x, y: along, dir }
            : dir === 1
              ? { id, nodeId: node.id, x: along, y: node.y + node.h, dir }
              : { id, nodeId: node.id, x: along, y: node.y, dir };
      const v = validatePort(port, node, nodes, W, H);
      if (v.valid) return port;
    }
  }
  return null;
}

describe('压缩可见图 vs 整格参考 随机差分', () => {
  it('240 组随机布局（含大画布）最优代价全部一致且路径合法', () => {
    const rand = mulberry32(20261203);
    let compared = 0;
    let bothBlocked = 0;
    let skipped = 0;
    const mismatches: string[] = [];

    for (let iter = 0; iter < 240; iter++) {
      const big = iter % 7 === 0; // 约 1/7 使用大画布（验证空白压缩收益且不改变正确性）
      const { W, H, nodes } = randomLayout(rand, big);
      if (nodes.length < 2) {
        skipped++;
        continue;
      }
      const a = nodes[0];
      const b = nodes[nodes.length - 1];
      const source = randomValidPort(rand, a, nodes, W, H, 'ps');
      const target = randomValidPort(rand, b, nodes, W, H, 'pt');
      if (!source || !target) {
        skipped++;
        continue;
      }
      const penalty = [0, 1, 2, 3, 5, 10, 20][Math.floor(rand() * 7)];
      const input = { W, H, nodes, ports: [source, target], source, target, penalty };
      const ref = solveGridReference(input);
      const vis = solveWithVisibility(input);

      if (!ref.ok && !vis.ok) {
        bothBlocked++;
        continue;
      }
      if (!ref.ok || !vis.ok) {
        mismatches.push(
          `iter${iter} 单算法失败 ref=${ref.ok ? 'ok' : ref.reason} vis=${vis.ok ? 'ok' : vis.reason} layout=${JSON.stringify({ W, H, nodes })}`,
        );
        continue;
      }
      compared++;
      if (ref.cost !== vis.cost) {
        mismatches.push(
          `iter${iter} 代价不一致 P=${penalty} ref=${ref.cost}(长${ref.length}/转${ref.turns}) vis=${vis.cost}(长${vis.length}/转${vis.turns}) ` +
            `layout=${JSON.stringify({ W, H, nodes })} ports=${JSON.stringify({ source, target })}`,
        );
        continue;
      }
      const legal = verifyRouteLegality({ points: vis.points, source, target, nodes, W, H });
      if (!legal.ok) mismatches.push(`iter${iter} 压缩路径非法：${legal.reason}`);
      const legalRef = verifyRouteLegality({ points: ref.points, source, target, nodes, W, H });
      if (!legalRef.ok) mismatches.push(`iter${iter} 参考路径非法：${legalRef.reason}`);
    }

    // eslint-disable-next-line no-console
    console.log(`差分对拍：成功比较 ${compared} 组，双无解 ${bothBlocked} 组，跳过 ${skipped} 组，不一致 ${mismatches.length} 组`);
    expect(mismatches, mismatches.slice(0, 5).join('\n')).toHaveLength(0);
    expect(compared).toBeGreaterThan(120);
  }, 60000);
});
