/**
 * 确定性离散整数时间调度引擎（框架无关纯函数 + 可变 SessionState）。
 *
 * 同一时刻 t 的严格相位次序（题目强制）：
 *   1) 完成所有到时任务（endAt === t）并释放工作位；
 *   2) 处理取消请求：终止该运行未完成任务与全部 token，立即释放其占用工位；
 *   3) 定点闭合零耗节点：入口 → 分叉 → 汇合 → 出口（同刻级联到不动点）；
 *   4) 从各运行就绪队列按冻结策略排序，依共享空闲工位选开工者。
 *
 * 关键不变量：
 * - 每个 RunState 持有自己的 token/队列/到达记录，跨运行绝不混用；
 * - 分叉在同一次运行的同一分叉上下文内产生一组 token，汇合仅在该组分支
 *   全部到达后放行一次；
 * - 任务非抢占、独占一个工位；新开工任务 endAt = t + duration，不可能同刻完成；
 * - 不使用 Date/Math.random；所有 id 由会话/运行计数器生成，回放可逐事件复现。
 */
import { compareReady, missingJoinBranches, summarizeOutcome } from './definition';
import {
  CapacitySample,
  ControlCommand,
  ExecutionDefinition,
  NodeTiming,
  RunState,
  SessionState,
  StationState,
  TickInfo,
  TraceEvent,
} from './types';

const MAX_TICKS = 200_000;

// ---------------- 会话构造 ----------------

export function createSession(capacity: number): SessionState {
  const cap = positiveInt(capacity, 2);
  return {
    clock: 0,
    capacity: cap,
    stations: makeStations(cap),
    runs: [],
    events: [],
    samples: [],
    commands: [],
    status: 'idle',
    nextEventSeq: 0,
    nextRunSeq: 0,
    nextCommandSeq: 0,
  };
}

function makeStations(cap: number): StationState[] {
  return Array.from({ length: cap }, (_, i) => ({
    id: `st${i + 1}`,
    occupied: false,
    runId: null,
    nodeId: null,
    startAt: null,
    endAt: null,
  }));
}

/** 调整共享工位总数；仅在没有运行中的运行时调用（UI 已加锁），语义最直观 */
export function resizeCapacity(s: SessionState, capacity: number): void {
  const cap = positiveInt(capacity, s.capacity);
  s.capacity = cap;
  s.stations = makeStations(cap);
}

function positiveInt(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? Math.floor(v) : Number.parseInt(String(v), 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, 9999);
}

// ---------------- 事件 ----------------

function emit(s: SessionState, ev: Omit<TraceEvent, 'seq'>): TraceEvent {
  const full: TraceEvent = { ...ev, seq: ++s.nextEventSeq };
  s.events.push(full);
  return full;
}

// ---------------- 运行启动 / 取消 ----------------

export interface StartRunOptions {
  runId?: string;
  seq?: number;
  at?: number;
  recordCommand?: boolean;
}

/** 冻结定义 → 新运行；运行状态与其它运行完全隔离 */
export function startRun(s: SessionState, def: ExecutionDefinition, opts: StartRunOptions = {}): RunState {
  const seq = opts.seq ?? s.nextRunSeq + 1;
  s.nextRunSeq = Math.max(s.nextRunSeq, seq);
  const runId = opts.runId ?? `run-${seq}`;
  const at = opts.at ?? s.clock;
  const timing: Record<string, NodeTiming> = {};
  for (const n of def.nodes) {
    timing[n.id] = { status: 'pending', readyAt: null, startAt: null, endAt: null, stationId: null, wait: null };
  }
  const run: RunState = {
    id: runId,
    seq,
    definition: def,
    status: 'running',
    startedAt: at,
    finishedAt: null,
    cancelRequested: false,
    tokens: [],
    readyQueue: [],
    running: [],
    timing,
    joinArrivals: {},
    joinContext: {},
    forkContext: {},
    firedZero: [],
    completedTasks: [],
    canceledNodes: [],
    nextTokenSeq: 0,
    nextReadySeq: 0,
    nextCtxSeq: 0,
  };
  s.runs.push(run);
  s.status = 'running';
  emit(s, {
    t: at,
    kind: 'run-started',
    runId,
    message: `运行 ${runId} 启动（第 ${seq} 次运行），冻结定义 ${def.id}，策略=${def.strategy === 'fifo' ? '就绪 FIFO' : '剩余最长链优先'}，工位=${def.capacity}`,
    data: { seq, definitionId: def.id, strategy: def.strategy, capacity: def.capacity },
  });
  if (opts.recordCommand) {
    recordCommand(s, { at, kind: 'start-run', runId, runSeq: seq, definitionId: def.id });
  }
  return run;
}

/** 请求取消：仅置标志并记事件；真正终止发生在下一个 tick 的相位 2（保证同刻次序） */
export function requestCancel(s: SessionState, runId: string, at?: number): boolean {
  const run = s.runs.find((r) => r.id === runId);
  if (!run || run.status !== 'running') return false;
  if (!run.cancelRequested) {
    run.cancelRequested = true;
    emit(s, {
      t: at ?? s.clock,
      kind: 'run-cancel-requested',
      runId,
      message: `已请求取消运行 ${runId}：将在当前刻的完成处理之后终止其未完成任务与 token，占用工位立即释放`,
    });
    recordCommand(s, { at: at ?? s.clock, kind: 'cancel-run', runId });
  }
  return true;
}

export function recordCommand(s: SessionState, cmd: Omit<ControlCommand, 'seq'>): ControlCommand {
  const full: ControlCommand = { ...cmd, seq: ++s.nextCommandSeq };
  s.commands.push(full);
  return full;
}

// ---------------- token / 就绪 / 汇合到达 ----------------

interface SpawnArgs {
  edgeId: string;
  contextId: string | null;
  branchIndex: number | null;
  at: number;
}

function spawnToken(s: SessionState, r: RunState, args: SpawnArgs): void {
  const def = r.definition;
  const edge = def.edgeById[args.edgeId];
  if (!edge) return;
  const token = {
    id: `tok-${r.id}-${++r.nextTokenSeq}`,
    edgeId: args.edgeId,
    toNodeId: edge.to,
    contextId: args.contextId,
    branchIndex: args.branchIndex,
  };
  r.tokens.push(token);
  const target = def.byId[edge.to];
  if (target.role === 'task') {
    enqueueReady(s, r, target.id, args.at);
  } else if (target.role === 'join') {
    recordJoinArrival(s, r, token.id, args.edgeId, args.contextId, args.branchIndex ?? -1, args.at);
  }
}

function enqueueReady(s: SessionState, r: RunState, nodeId: string, at: number): void {
  const tim = r.timing[nodeId];
  if (!tim || tim.status !== 'pending') return; // 每个任务每运行只就绪一次
  tim.status = 'ready';
  tim.readyAt = at;
  r.readyQueue.push({ nodeId, readyAt: at, enqueueSeq: ++r.nextReadySeq });
  emit(s, {
    t: at,
    kind: 'task-ready',
    runId: r.id,
    nodeId,
    message: `任务 ${nodeId}「${r.definition.byId[nodeId].title}」就绪（t=${at}），进入就绪队列等待工位`,
    data: { readyAt: at },
  });
}

/** 汇合的一条分支到达记录（按入边去重） */
function recordJoinArrival(
  s: SessionState,
  r: RunState,
  tokenId: string,
  edgeId: string,
  contextId: string | null,
  branchIndex: number,
  at: number,
): void {
  const def = r.definition;
  const edge = def.edgeById[edgeId];
  const joinId = edge.to;
  const arr = r.joinArrivals[joinId] ?? (r.joinArrivals[joinId] = []);
  if (arr.some((a) => a.edgeId === edgeId)) return; // 同一入边只记录一次
  const ctx = contextId ?? r.joinContext[joinId] ?? `ctx-${r.id}-${joinId}`;
  if (!r.joinContext[joinId]) r.joinContext[joinId] = ctx;
  const bi = edge.joinBranchIndex ?? branchIndex;
  arr.push({ edgeId, branchIndex: bi, fromNodeId: edge.from, contextId: ctx, at });
  const needed = def.inEdges[joinId].length;
  const missing = missingJoinBranches(def, r, joinId);
  emit(s, {
    t: at,
    kind: 'join-arrived',
    runId: r.id,
    nodeId: joinId,
    message: `汇合 ${joinId}「${def.byId[joinId].title}」收到分支 ${bi + 1}（来自 ${edge.from}）到达 t=${at}；已到 ${arr.length}/${needed}，缺：${
      missing.length ? missing.map((b) => `分支${b.index + 1}「${b.label}」`).join('、') : '无'
    }`,
    data: {
      tokenId,
      edgeId,
      branchIndex: bi,
      fromNodeId: edge.from,
      contextId: r.joinContext[joinId],
      arrived: arr.length,
      needed,
      missingBranches: missing.map((b) => ({ index: b.index, label: b.label, headNodeId: b.headNodeId })),
    },
  });
}

// ---------------- 相位 1：完成 ----------------

function completeDueTasks(s: SessionState, t: number, info: TickInfo): void {
  for (const r of s.runs) {
    if (r.status !== 'running') continue;
    const due = r.running.filter((rt) => rt.endAt === t);
    for (const rt of due) {
      const idx = r.running.indexOf(rt);
      if (idx >= 0) r.running.splice(idx, 1);
      const station = s.stations.find((st) => st.id === rt.stationId);
      if (station) {
        station.occupied = false;
        station.runId = null;
        station.nodeId = null;
        station.startAt = null;
        station.endAt = null;
      }
      const tim = r.timing[rt.nodeId];
      tim.status = 'done';
      tim.endAt = t;
      r.completedTasks.push(rt.nodeId);
      info.completed.push({ runId: r.id, nodeId: rt.nodeId });
      emit(s, {
        t,
        kind: 'task-completed',
        runId: r.id,
        nodeId: rt.nodeId,
        message: `任务 ${rt.nodeId}「${r.definition.byId[rt.nodeId].title}」完成（${rt.startAt}→${t}，耗时 ${rt.duration}），释放工位 ${rt.stationId}`,
        data: { stationId: rt.stationId, startAt: rt.startAt, endAt: t, duration: rt.duration },
      });
      const outIds = r.definition.outEdges[rt.nodeId] ?? [];
      if (outIds.length === 1) {
        spawnToken(s, r, { edgeId: outIds[0], contextId: rt.contextId, branchIndex: rt.branchIndex, at: t });
      }
    }
  }
}

// ---------------- 相位 2：取消 ----------------

function processCancels(s: SessionState, t: number, info: TickInfo): void {
  for (const r of s.runs) {
    if (r.status !== 'running' || !r.cancelRequested) continue;
    cancelRunNow(s, r, t, info);
  }
}

export function cancelRunNow(s: SessionState, r: RunState, t: number, info?: TickInfo): void {
  const def = r.definition;
  // 在途任务：释放工位（即使本刻恰好有到时任务，相位 1 已先处理完毕）
  for (const rt of [...r.running]) {
    const station = s.stations.find((st) => st.id === rt.stationId);
    if (station) {
      station.occupied = false;
      station.runId = null;
      station.nodeId = null;
      station.startAt = null;
      station.endAt = null;
    }
    const tim = r.timing[rt.nodeId];
    tim.status = 'canceled';
    r.canceledNodes.push(rt.nodeId);
    info?.canceled.push({ runId: r.id, nodeId: rt.nodeId, phase: 'running' });
    emit(s, {
      t,
      kind: 'task-canceled',
      runId: r.id,
      nodeId: rt.nodeId,
      message: `任务 ${rt.nodeId} 被取消：正在占用工位 ${rt.stationId}，立即释放（原计划 ${rt.startAt}→${rt.endAt}）`,
      data: { stationId: rt.stationId, phase: 'running', startAt: rt.startAt, endAt: rt.endAt },
    });
  }
  r.running = [];
  // 就绪队列中未开工任务
  for (const q of [...r.readyQueue]) {
    r.timing[q.nodeId].status = 'canceled';
    r.canceledNodes.push(q.nodeId);
    info?.canceled.push({ runId: r.id, nodeId: q.nodeId, phase: 'queued' });
    emit(s, {
      t,
      kind: 'task-canceled',
      runId: r.id,
      nodeId: q.nodeId,
      message: `任务 ${q.nodeId} 在就绪队列中被取消（尚未占用工位；就绪于 t=${q.readyAt}）`,
      data: { phase: 'queued', readyAt: q.readyAt },
    });
  }
  r.readyQueue = [];
  // 从未就绪的任务（依赖未满足）
  for (const n of def.nodes) {
    if (n.role !== 'task') continue;
    const tim = r.timing[n.id];
    if (tim.status === 'pending') {
      tim.status = 'canceled';
      r.canceledNodes.push(n.id);
      info?.canceled.push({ runId: r.id, nodeId: n.id, phase: 'pending' });
      emit(s, {
        t,
        kind: 'task-canceled',
        runId: r.id,
        nodeId: n.id,
        message: `任务 ${n.id} 随运行取消而终止（依赖未满足，从未开工）`,
        data: { phase: 'pending' },
      });
    }
  }
  // 该次运行的全部 token 终止；汇合到达记录保留用于界面展示“停在缺哪些分支”
  r.tokens = [];
  r.cancelRequested = false;
  r.status = 'canceled';
  r.finishedAt = t;
  emit(s, {
    t,
    kind: 'run-canceled',
    runId: r.id,
    message: `运行 ${r.id} 已取消：${r.canceledNodes.length} 个任务终止、全部 token 清除，工位已释放；其他运行继续`,
    data: { canceledTaskCount: r.canceledNodes.length },
  });
}

// ---------------- 相位 3：零耗节点闭合（定点） ----------------

function zeroNodeFireable(r: RunState, nodeId: string): boolean {
  const def = r.definition;
  const n = def.byId[nodeId];
  if (r.firedZero.includes(nodeId)) return false;
  if (n.role === 'entry') return true;
  if (n.role === 'fork') {
    const inId = def.inEdges[nodeId]?.[0];
    return !!inId && r.tokens.some((tok) => tok.edgeId === inId);
  }
  if (n.role === 'exit') {
    const inId = def.inEdges[nodeId]?.[0];
    return !!inId && r.tokens.some((tok) => tok.edgeId === inId);
  }
  if (n.role === 'join') {
    const inIds = def.inEdges[nodeId] ?? [];
    const arrived = new Set((r.joinArrivals[nodeId] ?? []).map((a) => a.edgeId));
    return inIds.length > 0 && inIds.every((eid) => arrived.has(eid));
  }
  return false;
}

function fireZeroNode(s: SessionState, r: RunState, nodeId: string, t: number, info: TickInfo): void {
  const def = r.definition;
  const n = def.byId[nodeId];
  r.firedZero.push(nodeId);
  info.zeroFired.push({ runId: r.id, nodeId, role: n.role });

  if (n.role === 'entry') {
    emit(s, { t, kind: 'entry-fired', runId: r.id, nodeId, message: `入口 ${nodeId} 闭合（零耗时），释放起始 token` });
    const outIds = def.outEdges[nodeId] ?? [];
    if (outIds.length === 1) spawnToken(s, r, { edgeId: outIds[0], contextId: null, branchIndex: null, at: t });
    return;
  }

  if (n.role === 'fork') {
    const inId = def.inEdges[nodeId]?.[0];
    const inputTok = inId ? r.tokens.find((tok) => tok.edgeId === inId) : undefined;
    if (inId) r.tokens = r.tokens.filter((tok) => tok.edgeId !== inId);
    const ctxId = `ctx-${r.id}-${nodeId}-t${t}-${++r.nextCtxSeq}`;
    const jId = def.forkJoin[nodeId];
    r.forkContext[nodeId] = {
      contextId: ctxId,
      parentContextId: inputTok?.contextId ?? null,
      parentBranchIndex: inputTok?.branchIndex ?? null,
    };
    if (jId) r.joinContext[jId] = ctxId;
    const outIds = def.outEdges[nodeId] ?? [];
    emit(s, {
      t,
      kind: 'fork-fired',
      runId: r.id,
      nodeId,
      message: `分叉 ${nodeId} 闭合：在同一分叉上下文 ${ctxId} 内产生 ${outIds.length} 个分支 token（${outIds.map((_, i) => `分支${i + 1}`).join('、')}），等待匹配汇合 ${jId ?? '?'} 全到齐`,
      data: {
        contextId: ctxId,
        joinId: jId,
        branches: outIds.map((eid, i) => ({ index: i, edgeId: eid, headNodeId: def.edgeById[eid].to })),
      },
    });
    outIds.forEach((eid, i) => {
      spawnToken(s, r, { edgeId: eid, contextId: ctxId, branchIndex: i, at: t });
    });
    return;
  }

  if (n.role === 'join') {
    const inIds = def.inEdges[nodeId] ?? [];
    // 消费本组全部到达 token
    r.tokens = r.tokens.filter((tok) => !inIds.includes(tok.edgeId));
    const forkId = def.joinMatch[nodeId];
    const ctx = r.joinContext[nodeId] ?? `ctx-${r.id}-${nodeId}`;
    const fctx = forkId ? r.forkContext[forkId] : undefined;
    const arrivals = r.joinArrivals[nodeId] ?? [];
    emit(s, {
      t,
      kind: 'join-fired',
      runId: r.id,
      nodeId,
      message: `汇合 ${nodeId} 放行一次：分叉 ${forkId ?? '?'} 组 ${inIds.length} 个分支全部到齐（上下文 ${ctx}），向下游释放 1 个 token`,
      data: {
        contextId: ctx,
        forkId,
        arrived: arrivals.map((a) => ({ branchIndex: a.branchIndex, fromNodeId: a.fromNodeId, at: a.at })),
      },
    });
    const outIds = def.outEdges[nodeId] ?? [];
    if (outIds.length === 1) {
      // 嵌套汇合放行后，token 恢复外层分叉上下文与分支序号
      spawnToken(s, r, {
        edgeId: outIds[0],
        contextId: fctx?.parentContextId ?? null,
        branchIndex: fctx?.parentBranchIndex ?? null,
        at: t,
      });
    }
    return;
  }

  if (n.role === 'exit') {
    const inId = def.inEdges[nodeId]?.[0];
    if (inId) r.tokens = r.tokens.filter((tok) => tok.edgeId !== inId);
    r.status = 'succeeded';
    r.finishedAt = t;
    emit(s, { t, kind: 'exit-fired', runId: r.id, nodeId, message: `出口 ${nodeId} 闭合：运行 ${r.id} 到达单出口，流程成功（模拟时刻 t=${t}）` });
    emit(s, {
      t,
      kind: 'run-succeeded',
      runId: r.id,
      message: `运行 ${r.id} 成功结束，总历时 ${t - r.startedAt} 个模拟整数时刻（绝对时钟 t=${t}）`,
      data: { finishAt: t, elapsed: t - r.startedAt },
    });
  }
}

function closeZeroNodes(s: SessionState, t: number, info: TickInfo): void {
  let changed = true;
  let guard = 0;
  while (changed && guard < 20000) {
    changed = false;
    guard += 1;
    for (const r of s.runs) {
      if (r.status !== 'running') continue;
      const zeroNodes = r.definition.nodes.filter((n) => n.role !== 'task');
      // 每轮按冻结稳定序扫描；同刻级联到不动点，事件次序确定
      for (const n of zeroNodes) {
        if (zeroNodeFireable(r, n.id)) {
          fireZeroNode(s, r, n.id, t, info);
          changed = true;
          if (r.status !== 'running') break; // 出口已闭合
        }
      }
    }
  }
}

// ---------------- 相位 4：选开工者 ----------------

interface Candidate {
  r: RunState;
  nodeId: string;
  queuePos: number;
}

function selectStarters(s: SessionState, t: number, info: TickInfo): void {
  const candidates: Candidate[] = [];
  for (const r of s.runs) {
    if (r.status !== 'running') continue;
    const ordered = [...r.readyQueue].sort((a, b) => compareReady(r.definition, a, b));
    ordered.forEach((q, pos) => candidates.push({ r, nodeId: q.nodeId, queuePos: pos }));
  }
  // 全局分配次序：运行启动序号优先（先启动的运行先竞争），同运行内按策略排序。
  // 这是确定的稳定次序；队列展示与实际选择使用同一个 compareReady。
  candidates.sort((a, b) => {
    if (a.r.seq !== b.r.seq) return a.r.seq - b.r.seq;
    if (a.queuePos !== b.queuePos) return a.queuePos - b.queuePos;
    return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
  });

  const freeStations = s.stations.filter((st) => !st.occupied);
  for (const c of candidates) {
    if (c.r.status !== 'running') continue;
    const qIdx = c.r.readyQueue.findIndex((q) => q.nodeId === c.nodeId);
    if (qIdx < 0) continue;
    const station = freeStations.shift();
    if (!station) break; // 工位全部占用：其余就绪者继续等待（真实排队，不是外观改序）
    const q = c.r.readyQueue[qIdx];
    c.r.readyQueue.splice(qIdx, 1);
    startTask(s, c.r, c.nodeId, q.readyAt, station, t, info);
  }
}

function startTask(
  s: SessionState,
  r: RunState,
  nodeId: string,
  readyAt: number,
  station: StationState,
  t: number,
  info: TickInfo,
): void {
  const def = r.definition;
  const node = def.byId[nodeId];
  // 消费该任务唯一入边上的 token
  const inId = def.inEdges[nodeId]?.[0];
  const tok = inId ? r.tokens.find((x) => x.edgeId === inId) : undefined;
  if (inId) r.tokens = r.tokens.filter((x) => x.edgeId !== inId);

  const duration = node.duration;
  const endAt = t + duration;
  station.occupied = true;
  station.runId = r.id;
  station.nodeId = nodeId;
  station.startAt = t;
  station.endAt = endAt;

  r.running.push({
    nodeId,
    stationId: station.id,
    startAt: t,
    endAt,
    duration,
    contextId: tok?.contextId ?? null,
    branchIndex: tok?.branchIndex ?? null,
  });
  const tim = r.timing[nodeId];
  tim.status = 'running';
  tim.startAt = t;
  tim.stationId = station.id;
  tim.wait = t - readyAt;
  info.started.push({ runId: r.id, nodeId, stationId: station.id, wait: tim.wait });
  emit(s, {
    t,
    kind: 'task-started',
    runId: r.id,
    nodeId,
    message: `任务 ${nodeId}「${node.title}」开工：占用工位 ${station.id}，t=${t} 开始、t=${endAt} 完成（耗时 ${duration}，等待工位 ${tim.wait} 刻）`,
    data: {
      stationId: station.id,
      startAt: t,
      endAt,
      duration,
      readyAt,
      wait: tim.wait,
      contextId: tok?.contextId ?? null,
      branchIndex: tok?.branchIndex ?? null,
    },
  });
}

// ---------------- 容量采样 / 停滞检测 ----------------

function sampleCapacity(s: SessionState, t: number): CapacitySample {
  const occupants = s.stations
    .filter((st) => st.occupied)
    .map((st) => ({ stationId: st.id, runId: st.runId!, nodeId: st.nodeId!, endAt: st.endAt! }));
  const sample: CapacitySample = {
    t,
    capacity: s.stations.length,
    occupied: occupants.length,
    free: s.stations.length - occupants.length,
    occupants,
  };
  s.samples.push(sample);
  return sample;
}

function fireableZeroRemaining(r: RunState): boolean {
  return r.definition.nodes.some((n) => n.role !== 'task' && zeroNodeFireable(r, n.id));
}

function detectStall(s: SessionState, t: number): void {
  for (const r of s.runs) {
    if (r.status !== 'running') continue;
    if (r.running.length > 0 || r.readyQueue.length > 0 || fireableZeroRemaining(r)) continue;
    // 该运行已无任何可推进动作却未到出口：记为死锁/停滞，绝不能算成功
    const missing: Array<{ joinId: string; branches: ReturnType<typeof missingJoinBranches> }> = [];
    for (const j of r.definition.nodes.filter((n) => n.role === 'join')) {
      const mb = missingJoinBranches(r.definition, r, j.id);
      if (mb.length) missing.push({ joinId: j.id, branches: mb });
    }
    r.status = 'deadlocked';
    r.finishedAt = t;
    emit(s, {
      t,
      kind: 'run-deadlocked',
      runId: r.id,
      message: `运行 ${r.id} 无可运行任务且未到达出口，判定为停滞/死锁（不记为成功）；未齐汇合：${
        missing.length
          ? missing.map((m) => `${m.joinId} 缺 ${m.branches.map((b) => `分支${b.index + 1}`).join('/')}`).join('；')
          : '无'
      }`,
      data: { missingJoins: missing.map((m) => ({ joinId: m.joinId, missing: m.branches.map((b) => b.index) })) },
    });
  }
  const anyRunning = s.runs.some((r) => r.status === 'running');
  if (anyRunning) {
    s.status = 'running';
  } else {
    s.status = s.runs.some((r) => r.status === 'deadlocked') ? 'deadlocked' : 'settled';
  }
}

// ---------------- 对外推进 API ----------------

/** 在显式时刻 t 执行完整四相位流水线（回放按 t=0,1,2… 调用） */
export function runTickAt(s: SessionState, t: number): TickInfo {
  const info: TickInfo = { t, completed: [], canceled: [], zeroFired: [], started: [], capacity: { t, capacity: s.capacity, occupied: 0, free: 0, occupants: [] } };
  completeDueTasks(s, t, info);
  processCancels(s, t, info);
  closeZeroNodes(s, t, info);
  selectStarters(s, t, info);
  info.capacity = sampleCapacity(s, t);
  detectStall(s, t);
  return info;
}

/** 单步一个整数刻：处理当前 clock 并把时钟游标 +1 */
export function tickOnce(s: SessionState): TickInfo {
  const t = s.clock;
  const info = runTickAt(s, t);
  s.clock = t + 1;
  return info;
}

export function allRunsTerminal(s: SessionState): boolean {
  return s.runs.length > 0 && s.runs.every((r) => r.status !== 'running');
}

export interface AdvanceResult {
  ticks: number;
  eventfulTick: number | null;
  stopped: 'event' | 'terminal' | 'limit';
}

/**
 * 推进到下一个产生轨迹事件的整数刻（跳过空秒）；
 * 每个空刻仍执行完整流水线并写容量采样，因此逐刻容量可重算。
 */
export function advanceToNextEvent(s: SessionState, maxTicks = MAX_TICKS): AdvanceResult {
  let ticks = 0;
  while (ticks < maxTicks) {
    const before = s.events.length;
    const t = s.clock;
    runTickAt(s, t);
    s.clock = t + 1;
    ticks += 1;
    if (s.events.length > before) return { ticks, eventfulTick: t, stopped: 'event' };
    if (allRunsTerminal(s)) return { ticks, eventfulTick: null, stopped: 'terminal' };
  }
  return { ticks, eventfulTick: null, stopped: 'limit' };
}

/** 一直推进到所有运行终态（测试与“全部跑完”用） */
export function runToCompletion(s: SessionState, maxTicks = MAX_TICKS): SessionState {
  let guard = 0;
  while (!allRunsTerminal(s) && guard < maxTicks) {
    tickOnce(s);
    guard += 1;
  }
  return s;
}

/** 供 UI/导出使用的结局汇总 */
export function getOutcome(s: SessionState) {
  return summarizeOutcome(s);
}
