/**
 * ProjectDoc（编辑器源图）→ 执行稿构建输入 的适配器。
 * 执行边直接来自源图有向关系在节点层面的归并：不依赖分组、标签或线束扩展。
 */
import type { ProjectDoc } from '../types';
import { BuildDefinitionInput, ExecutionDraftConfig } from './types';
import { createDefaultExecutionConfig } from './types';
import { sanitizeExecutionConfig } from './definition';

/** 读取源文档上的执行稿配置；缺失/损坏时回退默认（容量 2、关键链策略） */
export function getDraftConfig(doc: ProjectDoc): ExecutionDraftConfig {
  if (!doc.execution) return createDefaultExecutionConfig();
  return sanitizeExecutionConfig(doc.execution) ?? createDefaultExecutionConfig();
}

interface NodeEdgeGroup {
  from: string;
  to: string;
  relationIds: string[];
}

/** 把端口级有向关系归并为节点级有向边；同对节点的多条关系合并并保留全部关系 id */
export function deriveNodeEdges(doc: ProjectDoc): Array<{ id: string; from: string; to: string; relationIds: string[] }> {
  const portNode = new Map(doc.ports.map((p) => [p.id, p.nodeId]));
  const groups = new Map<string, NodeEdgeGroup>();
  const order: string[] = [];
  for (const rel of doc.relations) {
    const from = portNode.get(rel.sourcePortId);
    const to = portNode.get(rel.targetPortId);
    if (!from || !to || from === to) continue;
    const key = `${from}=>${to}`;
    let group = groups.get(key);
    if (!group) {
      group = { from, to, relationIds: [] };
      groups.set(key, group);
      order.push(key);
    }
    group.relationIds.push(rel.id);
  }
  return order.map((key, i) => {
    const g = groups.get(key)!;
    return { id: `xe${i + 1}`, from: g.from, to: g.to, relationIds: g.relationIds };
  });
}

/** 构建一次执行定义输入（每次渲染/启动都从当前源图重新派生；运行持有各自冻结结果） */
export function docToBuildInput(doc: ProjectDoc, defId?: string): BuildDefinitionInput {
  return {
    name: doc.name,
    config: getDraftConfig(doc),
    nodes: doc.nodes.map((n) => ({ id: n.id, title: n.title, x: n.x, y: n.y, w: n.w, h: n.h })),
    edges: deriveNodeEdges(doc),
    ...(defId ? { defId } : {}),
  };
}
