/** 求解器共享类型 */
import { FlowNode, FlowPort, Pt } from '../types';

/** 单次关系求解的完整输入（求解输入版本由调用方用 key 绑定） */
export interface SolveInput {
  W: number;
  H: number;
  /** 全部节点（含源/目标所属框与所有挡板） */
  nodes: readonly FlowNode[];
  /** 全部端口（用于构建压缩图的候选线；求解单条关系时也可只传相关端口） */
  ports: readonly FlowPort[];
  source: FlowPort;
  target: FlowPort;
  /** 用户给定非负整数转向罚值 */
  penalty: number;
}

/** 搜索工作量记录（不止最终折线数：图准备 / 状态展开 / 松弛 / 入堆） */
export interface SolveWorkMetrics {
  algorithm: 'grid-reference' | 'visibility';
  /** 压缩图顶点数 */
  graphVertices?: number;
  /** 压缩图无向压缩段数 */
  graphEdges?: number;
  /** 整格参考的网格点数 (W+1)*(H+1) */
  gridCells?: number;
  /** 图准备耗时 ms（候选线/顶点/边或自由格数组） */
  buildMs: number;
  /** Dijkstra 搜索耗时 ms */
  searchMs: number;
  /** 实际结算（弹出且非过期）的状态数 */
  statesExpanded: number;
  /** 边松弛尝试次数 */
  relaxations: number;
  /** 优先队列入堆次数 */
  pushes: number;
}

export interface RouteSolution {
  ok: true;
  /** 确认的完整路径：P_s → Q_s → 压缩/整格连接器 → Q_t → P_t（整数点） */
  points: Pt[];
  length: number;
  turns: number;
  cost: number;
  metrics: SolveWorkMetrics;
}

export interface RouteFailure {
  ok: false;
  /** 阻断原因（关系仍保留在文档中） */
  reason: string;
  metrics: SolveWorkMetrics;
}

export type RouteResult = RouteSolution | RouteFailure;
