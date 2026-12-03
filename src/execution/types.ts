/**
 * 教学流程执行稿 —— 领域类型（框架无关的纯数据）
 *
 * 概念分层（题目要求四类状态各自独立）：
 * 1. ExecutionDefinition：由源图 + 节点角色标注构建并校验后的**冻结执行定义**（不可变）；
 * 2. RunState：一次运行的 token、就绪队列、在途任务、汇合到达记录（运行之间完全隔离）；
 * 3. SessionState.stations：所有运行共享的工作位容量池；
 * 4. SessionState.events / samples：只追加的事件轨迹与每刻容量采样。
 *
 * 时间全部为模拟整数时刻（t 为整数），不读取页面真实经过时间。
 */

/** 基础节点上直接赋予的执行角色（不依赖分组、标签或线束扩展） */
export type ExecRole = 'entry' | 'exit' | 'task' | 'fork' | 'join';

/** 就绪任务选开工者的确定性策略 */
export type StrategyId = 'fifo' | 'critical';

export type RunStatus = 'running' | 'succeeded' | 'canceled' | 'deadlocked';

export type SessionStatus = 'idle' | 'running' | 'settled' | 'deadlocked';

export const EXEC_ROLES: readonly ExecRole[] = ['entry', 'exit', 'task', 'fork', 'join'];

export const EXEC_ROLE_LABEL: Record<ExecRole, string> = {
  entry: '入口',
  exit: '出口',
  task: '任务',
  fork: '并行分叉',
  join: '汇合',
};

/** 单个基础节点的执行标注 */
export interface ExecAnnotation {
  role: ExecRole;
  /** role=task 时的正整数耗时（模拟整数时间） */
  duration?: number;
  /** role=join 时唯一匹配的分叉节点 id */
  matchForkId?: string;
}

/** 执行稿配置（随 ProjectDoc.execution 持久化，是“当前编辑中的执行稿”） */
export interface ExecutionDraftConfig {
  /** 用户给定正整数：共享工作位总数 */
  capacity: number;
  /** 选定的就绪排序策略 */
  strategy: StrategyId;
  /** 节点 id -> 标注 */
  annotations: Record<string, ExecAnnotation>;
}

export function createDefaultExecutionConfig(): ExecutionDraftConfig {
  return { capacity: 2, strategy: 'critical', annotations: {} };
}

/** 冻结定义中的节点（几何仅用于界面渲染，执行只依赖角色/耗时/连接） */
export interface ExecNodeDef {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  role: ExecRole;
  /** task 正整数耗时；其余角色为 0（零耗时闭合） */
  duration: number;
  /** join 匹配的 fork 节点 id；其余为 null */
  matchForkId: string | null;
  /** 冻结图中的稳定次序（源文档节点序），平局排序的最终 tie-break */
  stableIndex: number;
}

/** 节点级有向边（由源图有向关系归并而来） */
export interface ExecEdgeDef {
  id: string;
  from: string;
  to: string;
  /** 归并到这条执行边的源关系 id（非法图定位到具体关系用） */
  relationIds: string[];
  /** from 为 fork 时：该出边在 fork 出边稳定序中的序号（0 起）；否则 -1 */
  forkBranchIndex: number;
  /** to 为 join 时：该入边对应匹配分叉的分支序号；否则 undefined */
  joinBranchIndex?: number;
}

/** 分叉的一条完整分支的静态描述（校验通过后生成，供界面查看汇合缺哪些分支） */
export interface BranchDef {
  forkId: string;
  joinId: string;
  /** 分支序号 = fork 出边序号 */
  index: number;
  /** fork -> 分支首节点 的边 */
  edgeId: string;
  headNodeId: string;
  /** 分支末端进入匹配 join 的唯一边 */
  terminalEdgeId: string;
  /** 分支末端节点 */
  terminalNodeId: string;
  /** 分支区域内节点（含嵌套块，不含 fork/join 边界） */
  memberNodeIds: string[];
  /** 给人看的分支名（首节点标题） */
  label: string;
}

/** 校验通过、可被多次运行冻结引用的执行定义 */
export interface ExecutionDefinition {
  id: string;
  name: string;
  strategy: StrategyId;
  capacity: number;
  nodes: ExecNodeDef[];
  edges: ExecEdgeDef[];
  nodeOrder: string[];
  byId: Record<string, ExecNodeDef>;
  edgeById: Record<string, ExecEdgeDef>;
  /** nodeId -> 出边 id（按冻结稳定序） */
  outEdges: Record<string, string[]>;
  /** nodeId -> 入边 id */
  inEdges: Record<string, string[]>;
  /** joinId -> 匹配 forkId */
  joinMatch: Record<string, string>;
  /** forkId -> 匹配 joinId */
  forkJoin: Record<string, string>;
  /** forkId -> 分支描述（按序号） */
  branches: Record<string, BranchDef[]>;
  /** 忽略资源后的剩余最长链权重（含自身耗时），critical 策略排序键 */
  criticalPriority: Record<string, number>;
  /** 图结构指纹 */
  fingerprint: string;
}

/** 带定位信息的图问题；nodeId/edgeId/relationIds 至少有一个可定位 */
export interface GraphIssue {
  code: string;
  message: string;
  nodeId?: string;
  edgeId?: string;
  relationIds?: string[];
}

export interface BuildInputNode {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** 源文档中该节点的执行标注（也可统一走 config.annotations） */
  annotation?: ExecAnnotation;
}

export interface BuildInputEdge {
  id: string;
  from: string;
  to: string;
  relationIds?: string[];
}

export interface BuildDefinitionInput {
  name?: string;
  config: ExecutionDraftConfig;
  /** 源文档全部基础节点（未标注者作为警告跳过） */
  nodes: BuildInputNode[];
  /** 源图归并后的节点级有向边 */
  edges: BuildInputEdge[];
  /** 显式定义 id（测试/持久化用）；缺省按指纹生成 */
  defId?: string;
}

export interface BuildOk {
  ok: true;
  definition: ExecutionDefinition;
  /** 阻断性问题（成功时为空） */
  issues: GraphIssue[];
  /** 非阻断提示（如未参与执行稿的节点） */
  warnings: GraphIssue[];
}

export interface BuildFail {
  ok: false;
  issues: GraphIssue[];
  warnings: GraphIssue[];
}

export type BuildResult = BuildOk | BuildFail;

// ---------------- 运行时状态 ----------------

/** 运行中的 token：停留在某条边上，携带同一分叉上下文与分支序号 */
export interface TokenState {
  id: string;
  edgeId: string;
  toNodeId: string;
  /** 最近一层分叉上下文 id；穿过嵌套汇合后恢复外层上下文 */
  contextId: string | null;
  branchIndex: number | null;
}

/** 就绪队列条目：已持有输入 token、等待空闲工作位的任务 */
export interface ReadyEntry {
  nodeId: string;
  /** 变为就绪的模拟时刻（输入 token 到达） */
  readyAt: number;
  enqueueSeq: number;
}

/** 正在独占一个工作位的任务（非抢占） */
export interface RunningTask {
  nodeId: string;
  stationId: string;
  startAt: number;
  endAt: number;
  duration: number;
  contextId: string | null;
  branchIndex: number | null;
}

export type TaskRuntimeStatus = 'pending' | 'ready' | 'running' | 'done' | 'canceled';

export interface NodeTiming {
  status: TaskRuntimeStatus;
  readyAt: number | null;
  startAt: number | null;
  endAt: number | null;
  stationId: string | null;
  /** 等待工位时长 = startAt - readyAt */
  wait: number | null;
}

/** 汇合的一条分支到达记录（按入边去重） */
export interface JoinArrival {
  edgeId: string;
  branchIndex: number;
  fromNodeId: string;
  contextId: string;
  at: number;
}

/** 单次运行的全部独立状态 */
export interface RunState {
  id: string;
  /** 启动序号：跨运行的确定性次序 */
  seq: number;
  /** 启动时冻结的执行定义（编辑源图不影响本运行） */
  definition: ExecutionDefinition;
  status: RunStatus;
  /** 启动时的会话时钟 */
  startedAt: number;
  finishedAt: number | null;
  cancelRequested: boolean;
  tokens: TokenState[];
  readyQueue: ReadyEntry[];
  running: RunningTask[];
  timing: Record<string, NodeTiming>;
  /** joinId -> 已到达分支记录 */
  joinArrivals: Record<string, JoinArrival[]>;
  /** joinId -> 该汇合组对应的分叉上下文 id */
  joinContext: Record<string, string>;
  /** forkId -> 本运行分叉上下文与其外层上下文（嵌套汇合放行后恢复） */
  forkContext: Record<
    string,
    { contextId: string; parentContextId: string | null; parentBranchIndex: number | null }
  >;
  /** 已触发过的零耗节点 id（entry/fork/join/exit 各只触发一次） */
  firedZero: string[];
  completedTasks: string[];
  canceledNodes: string[];
  nextTokenSeq: number;
  nextReadySeq: number;
  nextCtxSeq: number;
}

/** 共享工作位 */
export interface StationState {
  id: string;
  occupied: boolean;
  runId: string | null;
  nodeId: string | null;
  startAt: number | null;
  endAt: number | null;
}

/** 某一时刻的容量快照（导出/回放时可逐刻重算） */
export interface CapacityOccupant {
  stationId: string;
  runId: string;
  nodeId: string;
  endAt: number;
}

export interface CapacitySample {
  t: number;
  capacity: number;
  occupied: number;
  free: number;
  occupants: CapacityOccupant[];
}

export type TraceEventKind =
  | 'run-started'
  | 'entry-fired'
  | 'fork-fired'
  | 'join-arrived'
  | 'join-fired'
  | 'exit-fired'
  | 'task-ready'
  | 'task-started'
  | 'task-completed'
  | 'task-canceled'
  | 'run-cancel-requested'
  | 'run-canceled'
  | 'run-succeeded'
  | 'run-deadlocked';

/** 只追加事件轨迹；data 携带结构化细节，全部为可 JSON 序列化的纯数据 */
export interface TraceEvent {
  seq: number;
  t: number;
  kind: TraceEventKind;
  runId?: string;
  nodeId?: string;
  message: string;
  data?: Record<string, unknown>;
}

/** 控制命令记录（回放时按时刻重放启动/取消） */
export interface ControlCommand {
  /** 命令自身序号 */
  seq: number;
  /** 命令生效的整数刻 */
  at: number;
  kind: 'start-run' | 'cancel-run';
  runId: string;
  /** start-run 时该运行的启动序号（跨运行确定性次序） */
  runSeq?: number;
  definitionId?: string;
}

/** 整个执行会话：共享时钟 + 共享工位池 + 多运行 + 全局轨迹 */
export interface SessionState {
  /** 下一个待处理整数刻（同时作为当前模拟时钟游标） */
  clock: number;
  capacity: number;
  stations: StationState[];
  runs: RunState[];
  events: TraceEvent[];
  samples: CapacitySample[];
  commands: ControlCommand[];
  status: SessionStatus;
  nextEventSeq: number;
  nextRunSeq: number;
  nextCommandSeq: number;
}

/** 一个 tick 的相位诊断（供界面/测试核对同刻次序） */
export interface TickInfo {
  t: number;
  completed: Array<{ runId: string; nodeId: string }>;
  canceled: Array<{ runId: string; nodeId: string; phase: 'running' | 'queued' | 'pending' }>;
  zeroFired: Array<{ runId: string; nodeId: string; role: ExecRole }>;
  started: Array<{ runId: string; nodeId: string; stationId: string; wait: number }>;
  capacity: CapacitySample;
}

export interface RunOutcome {
  runId: string;
  seq: number;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  definitionId: string;
}

export interface SessionOutcome {
  status: SessionStatus;
  runs: RunOutcome[];
  successCount: number;
  canceledCount: number;
  deadlockedCount: number;
}

/** 导出的可重放轨迹包 */
export interface ExecutionBundle {
  format: 'flow-execution-trace/v1';
  exportedAt: string;
  draftConfig: ExecutionDraftConfig;
  definitions: ExecutionDefinition[];
  commands: ControlCommand[];
  events: TraceEvent[];
  samples: CapacitySample[];
  session: SessionState;
  outcome: SessionOutcome;
}
