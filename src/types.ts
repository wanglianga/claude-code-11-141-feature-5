/**
 * 流程图编排应用 —— 领域模型类型
 *
 * 坐标约定：整数网格，y 轴向下（与 SVG 一致）。
 * 画布为有限整数网格 [0, W] × [0, H]，所有模型坐标均为整数。
 * 节点是闭矩形 [x, x+w] × [y, y+h]，其边界同样不可被任何线段触碰。
 */
import type { ExecutionDraftConfig } from './execution/types';

/** 方向编号：固定次序 E(0, +x) → S(1, +y) → W(2, -x) → N(3, -y) */
export type Dir = 0 | 1 | 2 | 3;

export interface DirVec {
  dx: number;
  dy: number;
  /** 单字母标识，用于固定次序与调试 */
  name: 'E' | 'S' | 'W' | 'N';
  /** 中文方位 */
  label: string;
}

/** 声明的固定搜索/平局次序：东、南、西、北 */
export const DIRS: readonly DirVec[] = [
  { dx: 1, dy: 0, name: 'E', label: '右' },
  { dx: 0, dy: 1, name: 'S', label: '下' },
  { dx: -1, dy: 0, name: 'W', label: '左' },
  { dx: 0, dy: -1, name: 'N', label: '上' },
];

export const DIR_ORDER: readonly Dir[] = [0, 1, 2, 3];

export function dirVec(d: Dir): DirVec {
  return DIRS[d];
}

/** 反方向（路线末端沿目标端口固定短段进入时使用） */
export function oppositeDir(d: Dir): Dir {
  return ((d + 2) % 4) as Dir;
}

export interface Pt {
  x: number;
  y: number;
}

/** 闭矩形节点：包含四条边界 */
export interface FlowNode {
  id: string;
  /** 稳定编号之外的用户标题 */
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * 端口：位于某节点某条边的内部整数点（不是角点），
 * dir 为声明的朝外方向；从端口先沿 dir 走一格形成固定出线短段。
 */
export interface FlowPort {
  id: string;
  nodeId: string;
  x: number;
  y: number;
  dir: Dir;
}

/** 有向关系：从 sourcePort 的固定短段出发，到 targetPort 的固定短段进入 */
export interface FlowRelation {
  id: string;
  sourcePortId: string;
  targetPortId: string;
}

/** 工程文档（IndexedDB 中持久化的唯一内容；不持久化任何求解路径） */
export interface ProjectDoc {
  name: string;
  width: number;
  height: number;
  /** 用户给定的非负整数转向罚值（每个转向附加代价） */
  turnPenalty: number;
  nodes: FlowNode[];
  ports: FlowPort[];
  relations: FlowRelation[];
  /**
   * 教学流程执行稿配置：直接在基础节点上赋入口/出口/任务(正整数耗时)/分叉/汇合。
   * 可选；旧文档与纯几何示例可以没有，执行工作室按默认空稿处理。
   */
  execution?: ExecutionDraftConfig;
}

export type SelectionKind = 'node' | 'port' | 'relation';

export interface Selection {
  kind: SelectionKind;
  id: string;
}

/** 视图变换（只影响屏幕呈现，绝不进入模型坐标与最优代价） */
export interface ViewState {
  zoom: number;
  tx: number;
  ty: number;
}

export const DEFAULT_DOC: ProjectDoc = {
  name: '未命名工程',
  width: 96,
  height: 60,
  turnPenalty: 3,
  nodes: [],
  ports: [],
  relations: [],
};
