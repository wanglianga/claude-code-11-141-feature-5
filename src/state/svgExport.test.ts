import { describe, expect, it } from 'vitest';
import { createSeedDoc } from './docUtils';
import { buildGraphForDoc, solveOnGraph } from '../geometry/visibility';
import { buildSvgDocument, ExportBlockedError } from './svgExport';

describe('SVG 导出', () => {
  it('使用当前版本确认的完整路径与箭头，包含节点/端口/关系编号', () => {
    const doc = createSeedDoc();
    const graph = buildGraphForDoc(doc);
    const rel = doc.relations[0];
    const source = doc.ports.find((p) => p.id === rel.sourcePortId)!;
    const target = doc.ports.find((p) => p.id === rel.targetPortId)!;
    const result = solveOnGraph(graph, {
      W: doc.width,
      H: doc.height,
      nodes: doc.nodes,
      ports: doc.ports,
      source,
      target,
      penalty: doc.turnPenalty,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);

    const svg = buildSvgDocument(doc, [{ relationId: rel.id, path: result }]);
    expect(svg).toContain('<svg');
    expect(svg).toContain('marker-end="url(#flow-arrow)"');
    expect(svg).toContain('<polyline');
    // 完整路径的关键端点都在导出中
    expect(svg).toContain(`${source.x},${source.y}`);
    expect(svg).toContain(`${target.x},${target.y}`);
    expect(svg).toContain(rel.id);
    expect(svg).toContain('双框三挡板示例');
    expect(svg).toContain('挡板二（可拖）');
    // XML 转义安全（标题含括号等不影响）
    expect(svg).not.toContain('undefined');
  });

  it('缺少某关系的确认路径时拒绝导出（不输出兜底线）', () => {
    const doc = createSeedDoc();
    expect(() => buildSvgDocument(doc, [])).toThrow(ExportBlockedError);
  });

  it('路径与文档端口不一致（旧版本/伪造路径）时复核拦截', () => {
    const doc = createSeedDoc();
    const rel = doc.relations[0];
    const source = doc.ports.find((p) => p.id === rel.sourcePortId)!;
    const target = doc.ports.find((p) => p.id === rel.targetPortId)!;
    const graph = buildGraphForDoc(doc);
    const result = solveOnGraph(graph, {
      W: doc.width,
      H: doc.height,
      nodes: doc.nodes,
      ports: doc.ports,
      source,
      target,
      penalty: doc.turnPenalty,
    });
    if (!result.ok) throw new Error(result.reason);
    // 篡改路径点（穿框兜底线）后导出复核必须失败
    const tampered = { ...result, points: [{ x: 0, y: 0 }, ...result.points.slice(1)] };
    expect(() => buildSvgDocument(doc, [{ relationId: rel.id, path: tampered }])).toThrow(ExportBlockedError);
  });
});
