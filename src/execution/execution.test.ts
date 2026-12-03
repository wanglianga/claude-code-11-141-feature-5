/**
 * 教学流程执行内核测试：
 * - 题目点名的 B6/D6/A1→C8、2 工位场景：FIFO=15、关键链=12，时刻与等待全部核对；
 * - 非法图（无匹配汇合/错配/元数/交叉/绕过/环/坏耗时）定位并拒绝启动；
 * - 嵌套分叉完整汇合；两次并发运行共享工位且运行间状态隔离；
 * - 同刻「完成释放 → 取消」相位次序与取消隔离；
 * - 停滞（无可运行但未到出口）不记成功；
 * - 轨迹导出 → 独立重放逐事件一致、逐刻容量与出口资格复核；
 * - 会话持久化往返恢复时钟与剩余完成时刻（不依赖真实时间）。
 */
import { describe, expect, it } from 'vitest';
import { buildExecutionDefinition, missingJoinBranches } from './definition';
import {
  advanceToNextEvent,
  createSession,
  requestCancel,
  runTickAt,
  runToCompletion,
  startRun,
  tickOnce,
} from './engine';
import { buildBundle } from './trace';
import { loadExecSession, saveExecSession } from './sessionStore';
import { replayBundle } from './replay';
import {
  BuildInputEdge,
  BuildInputNode,
  ExecutionDraftConfig,
  RunState,
  SessionState,
  StrategyId,
} from './types';

// ---------------- 图工厂 ----------------

interface GraphSpec {
  nodes: BuildInputNode[];
  edges: BuildInputEdge[];
  capacity?: number;
  strategy?: StrategyId;
}

function build(spec: GraphSpec) {
  const config: ExecutionDraftConfig = {
    capacity: spec.capacity ?? 2,
    strategy: spec.strategy ?? 'fifo',
    annotations: {},
  };
  return buildExecutionDefinition({ config, nodes: spec.nodes, edges: spec.edges, defId: 'test-def' });
}

/** 题目点名场景：稳定节点序 e,f,B,D,A,C,j,x（任务稳定序 B、D、A、C） */
function namedSpec(strategy: StrategyId): GraphSpec {
  const nodes: BuildInputNode[] = [
    { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
    { id: 'f', title: '分叉', x: 20, y: 0, w: 10, h: 10, annotation: { role: 'fork' } },
    { id: 'B', title: 'B6', x: 40, y: -40, w: 10, h: 10, annotation: { role: 'task', duration: 6 } },
    { id: 'D', title: 'D6', x: 40, y: 0, w: 10, h: 10, annotation: { role: 'task', duration: 6 } },
    { id: 'A', title: 'A1', x: 40, y: 40, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
    { id: 'C', title: 'C8', x: 60, y: 40, w: 10, h: 10, annotation: { role: 'task', duration: 8 } },
    { id: 'j', title: '汇合', x: 80, y: 0, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f' } },
    { id: 'x', title: '出口', x: 100, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
  ];
  const edges: BuildInputEdge[] = [
    { id: 'e1', from: 'e', to: 'f', relationIds: ['r1'] },
    { id: 'e2', from: 'f', to: 'B', relationIds: ['r2'] },
    { id: 'e3', from: 'f', to: 'D', relationIds: ['r3'] },
    { id: 'e4', from: 'f', to: 'A', relationIds: ['r4'] },
    { id: 'e5', from: 'A', to: 'C', relationIds: ['r5'] },
    { id: 'e6', from: 'B', to: 'j', relationIds: ['r6'] },
    { id: 'e7', from: 'D', to: 'j', relationIds: ['r7'] },
    { id: 'e8', from: 'C', to: 'j', relationIds: ['r8'] },
    { id: 'e9', from: 'j', to: 'x', relationIds: ['r9'] },
  ];
  return { nodes, edges, capacity: 2, strategy };
}

function runNamed(strategy: StrategyId, capacity = 2): { s: SessionState; r: RunState } {
  const result = build(namedSpec(strategy));
  if (!result.ok) throw new Error(`named graph should be valid: ${result.issues.map((i) => i.message).join('; ')}`);
  const s = createSession(capacity);
  const r = startRun(s, result.definition, { recordCommand: true });
  runToCompletion(s);
  return { s, r };
}

// ---------------- 1. 点名场景 ----------------

describe('点名场景：两工位三支路 B6/D6/A1→C8', () => {
  it('FIFO 稳定序 B,D,A,C：先 B、D，整次 15，时刻/等待全部正确', () => {
    const { r } = runNamed('fifo');
    expect(r.status).toBe('succeeded');
    expect(r.finishedAt).toBe(15);
    const t = r.timing;
    expect(t.B).toMatchObject({ status: 'done', readyAt: 0, startAt: 0, endAt: 6, wait: 0, stationId: 'st1' });
    expect(t.D).toMatchObject({ status: 'done', readyAt: 0, startAt: 0, endAt: 6, wait: 0, stationId: 'st2' });
    expect(t.A).toMatchObject({ status: 'done', readyAt: 0, startAt: 6, endAt: 7, wait: 6 });
    expect(t.C).toMatchObject({ status: 'done', readyAt: 7, startAt: 7, endAt: 15, wait: 0 });
    // 汇合在 t=15 放行一次，出口同刻闭合
    expect(r.firedZero).toEqual(expect.arrayContaining(['j', 'x']));
    const joinFired = r.joinArrivals.j;
    expect(joinFired.map((a) => a.fromNodeId).sort()).toEqual(['B', 'C', 'D']);
  });

  it('关键链（忽略资源的剩余最长链）：先 A、B，整次 12', () => {
    const { r } = runNamed('critical');
    expect(r.status).toBe('succeeded');
    expect(r.finishedAt).toBe(12);
    const t = r.timing;
    // 优先级：A 链=1+8=9 > B=D=6；同优先级按冻结稳定序 B 在 D 前
    expect(t.A).toMatchObject({ startAt: 0, endAt: 1, wait: 0 });
    expect(t.B).toMatchObject({ startAt: 0, endAt: 6, wait: 0, stationId: 'st2' });
    expect(t.C).toMatchObject({ readyAt: 1, startAt: 1, endAt: 9, wait: 0 });
    expect(t.D).toMatchObject({ readyAt: 0, startAt: 6, endAt: 12, wait: 6 });
  });

  it('同刻相位次序：t=6 先完成 B/D 释放，再选 A 开工（不是先排队外观）', () => {
    const result = build(namedSpec('fifo'));
    expect(result.ok).toBe(true);
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    startRun(s, def);
    const info0 = tickOnce(s); // t=0
    expect(info0.started.map((x) => x.nodeId)).toEqual(['B', 'D']);
    expect(s.stations.map((st) => st.occupied)).toEqual([true, true]);
    let info6: ReturnType<typeof tickOnce> | null = null;
    for (let t = 1; t <= 6; t++) {
      const info = tickOnce(s);
      if (info.t === 6) info6 = info;
    }
    expect(info6).not.toBeNull();
    expect(info6!.completed.map((c) => c.nodeId).sort()).toEqual(['B', 'D']);
    expect(info6!.started.map((x) => x.nodeId)).toEqual(['A']);
    // t=6 容量采样：B/D 完成释放两工位，相位4 仅 A 开工（C 要等 A 在 t=7 完成）
    const sample6 = s.samples.find((x) => x.t === 6)!;
    expect(sample6.occupied).toBe(1);
    expect(sample6.free).toBe(1);
    expect(sample6.occupants[0]).toMatchObject({ runId: 'run-1', nodeId: 'A' });
  });

  it('队列排序与实际选工一致：critical 的就绪顺序为 A,B,D,C 链上优先级', () => {
    const result = build(namedSpec('critical'));
    const def = result.ok ? result.definition : null!;
    expect(def.criticalPriority.A).toBe(9);
    expect(def.criticalPriority.C).toBe(8);
    expect(def.criticalPriority.B).toBe(6);
    expect(def.criticalPriority.D).toBe(6);
    // 静态分支描述：3 条分支，终端边分别来自 B/D/C
    const branches = def.branches.f;
    expect(branches).toHaveLength(3);
    expect(branches.map((b) => b.terminalNodeId).sort()).toEqual(['B', 'C', 'D']);
    // 初始汇合缺分支查询
    const fakeRun = { joinArrivals: {} };
    expect(missingJoinBranches(def, fakeRun, 'j').map((b) => b.index)).toEqual([0, 1, 2]);
  });
});

// ---------------- 2. 非法图拒绝 ----------------

describe('图校验：非法执行稿定位并拒绝启动', () => {
  it('汇合未指定匹配分叉 → JOIN_NO_MATCH 定位汇合节点', () => {
    const spec = namedSpec('fifo');
    spec.nodes = spec.nodes.map((n) =>
      n.id === 'j' ? { ...n, annotation: { role: 'join' } } : n,
    );
    const r = build(spec);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const issue = r.issues.find((i) => i.code === 'JOIN_NO_MATCH');
      expect(issue).toBeTruthy();
      expect(issue?.nodeId).toBe('j');
    }
  });

  it('汇合匹配的不是分叉 → JOIN_MATCH_NOT_FORK', () => {
    const spec = namedSpec('fifo');
    spec.nodes = spec.nodes.map((n) =>
      n.id === 'j' ? { ...n, annotation: { role: 'join', matchForkId: 'B' } } : n,
    );
    const r = build(spec);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.some((i) => i.code === 'JOIN_MATCH_NOT_FORK' && i.nodeId === 'j')).toBe(true);
  });

  it('分叉出边数与匹配汇合入边数不一致 → FORK_JOIN_ARITY 并带关系定位', () => {
    const spec = namedSpec('fifo');
    // 删掉 D→j 边，使 j 只有 2 入而 f 有 3 出
    spec.edges = spec.edges.filter((e) => e.id !== 'e7');
    const r = build(spec);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const issue = r.issues.find((i) => i.code === 'FORK_JOIN_ARITY' || i.code === 'JOIN_IN_ARITY');
      expect(issue).toBeTruthy();
      expect(issue?.relationIds?.length).toBeGreaterThan(0);
    }
  });

  it('分支交叉串入其它汇合 → JOIN_NESTING_MISMATCH 定位到错误汇合与关系', () => {
    // F1 匹配 J1，但 F1 的第一条分支走到了 F2 的汇合 J2
    const nodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 'f1', title: '分叉1', x: 10, y: 0, w: 10, h: 10, annotation: { role: 'fork' } },
      { id: 'f2', title: '分叉2', x: 30, y: 60, w: 10, h: 10, annotation: { role: 'fork' } },
      { id: 'a', title: 'A', x: 20, y: -30, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'b', title: 'B', x: 20, y: 30, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'c', title: 'C', x: 40, y: 50, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'd', title: 'D', x: 40, y: 70, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'j1', title: '汇合1', x: 60, y: 0, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f1' } },
      { id: 'j2', title: '汇合2', x: 50, y: 60, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f2' } },
      { id: 'x', title: '出口', x: 80, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const edges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 'f1' },
      { id: 'e2', from: 'f1', to: 'a' },
      { id: 'e3', from: 'a', to: 'j2', relationIds: ['r-cross-a'] },
      { id: 'e4', from: 'f1', to: 'b' },
      { id: 'e5', from: 'b', to: 'j1' },
      { id: 'e6', from: 'f2', to: 'c' },
      { id: 'e7', from: 'c', to: 'j2' },
      { id: 'e8', from: 'f2', to: 'd' },
      { id: 'e9', from: 'd', to: 'j2' },
      { id: 'e10', from: 'j1', to: 'x' },
    ];
    const r = build({ nodes, edges, strategy: 'fifo' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const codes = r.issues.map((i) => i.code);
      expect(codes).toContain('JOIN_NESTING_MISMATCH');
      const mismatch = r.issues.find((i) => i.code === 'JOIN_NESTING_MISMATCH');
      expect(mismatch?.nodeId).toBe('j2');
      expect(mismatch?.relationIds).toContain('r-cross-a');
    }
  });

  it('分支绕过匹配汇合直达出口 → BRANCH_BYPASS_EXIT', () => {
    const nodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 'f', title: '分叉', x: 10, y: 0, w: 10, h: 10, annotation: { role: 'fork' } },
      { id: 'A', title: 'A', x: 30, y: -20, w: 10, h: 10, annotation: { role: 'task', duration: 2 } },
      { id: 'B', title: 'B', x: 30, y: 20, w: 10, h: 10, annotation: { role: 'task', duration: 2 } },
      { id: 'j', title: '汇合', x: 50, y: 0, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f' } },
      { id: 'x', title: '出口', x: 70, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const edges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 'f' },
      { id: 'e2', from: 'f', to: 'A' },
      { id: 'e3', from: 'A', to: 'x', relationIds: ['r-bypass'] },
      { id: 'e4', from: 'f', to: 'B' },
      { id: 'e5', from: 'B', to: 'j' },
      { id: 'e6', from: 'j', to: 'x' },
    ];
    const r = build({ nodes, edges });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const issue = r.issues.find((i) => i.code === 'BRANCH_BYPASS_EXIT' || i.code === 'BRANCH_BYPASS_EDGE');
      expect(issue).toBeTruthy();
      expect(issue?.relationIds ?? []).toContain('r-bypass');
    }
  });

  it('有向环 → CYCLE；任务耗时非正整数 → BAD_DURATION；多入口 → MULTIPLE_ENTRY', () => {
    const cycleNodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 't1', title: 'T1', x: 10, y: 0, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 't2', title: 'T2', x: 20, y: 0, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'x', title: '出口', x: 40, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const cycleEdges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 't1' },
      { id: 'e2', from: 't1', to: 't2' },
      { id: 'e3', from: 't2', to: 't1' },
      { id: 'e4', from: 't2', to: 'x' },
    ];
    expect(build({ nodes: cycleNodes, edges: cycleEdges }).ok).toBe(false);
    const cycleResult = build({ nodes: cycleNodes, edges: cycleEdges });
    if (!cycleResult.ok) expect(cycleResult.issues.some((i) => i.code === 'CYCLE')).toBe(true);

    const badDur = namedSpec('fifo');
    badDur.nodes = badDur.nodes.map((n) => (n.id === 'B' ? { ...n, annotation: { role: 'task', duration: 0 } } : n));
    const bd = build(badDur);
    expect(bd.ok).toBe(false);
    if (!bd.ok) expect(bd.issues.some((i) => i.code === 'BAD_DURATION' && i.nodeId === 'B')).toBe(true);

    const twoEntry = namedSpec('fifo');
    twoEntry.nodes = twoEntry.nodes.map((n) => (n.id === 'D' ? { ...n, annotation: { role: 'entry' } } : n));
    const te = build(twoEntry);
    expect(te.ok).toBe(false);
    if (!te.ok) expect(te.issues.some((i) => i.code === 'MULTIPLE_ENTRY')).toBe(true);
  });
});

// ---------------- 3. 嵌套分叉 ----------------

describe('嵌套分叉/汇合', () => {
  it('内层分叉先闭合、外层汇合等长链 N，全程确定性成功（9）', () => {
    const nodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 'f1', title: '外分叉', x: 10, y: 0, w: 10, h: 10, annotation: { role: 'fork' } },
      { id: 'A', title: 'A2', x: 20, y: -30, w: 10, h: 10, annotation: { role: 'task', duration: 2 } },
      { id: 'f2', title: '内分叉', x: 30, y: -30, w: 10, h: 10, annotation: { role: 'fork' } },
      { id: 'a1', title: 'a1=1', x: 40, y: -50, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'a2', title: 'a2=3', x: 40, y: -10, w: 10, h: 10, annotation: { role: 'task', duration: 3 } },
      { id: 'j2', title: '内汇合', x: 60, y: -30, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f2' } },
      { id: 'N', title: 'N=4', x: 70, y: -30, w: 10, h: 10, annotation: { role: 'task', duration: 4 } },
      { id: 'B', title: 'B=5', x: 20, y: 30, w: 10, h: 10, annotation: { role: 'task', duration: 5 } },
      { id: 'j1', title: '外汇合', x: 90, y: 0, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f1' } },
      { id: 'x', title: '出口', x: 110, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const edges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 'f1' },
      { id: 'e2', from: 'f1', to: 'A' },
      { id: 'e3', from: 'A', to: 'f2' },
      { id: 'e4', from: 'f2', to: 'a1' },
      { id: 'e5', from: 'f2', to: 'a2' },
      { id: 'e6', from: 'a1', to: 'j2' },
      { id: 'e7', from: 'a2', to: 'j2' },
      { id: 'e8', from: 'j2', to: 'N' },
      { id: 'e9', from: 'N', to: 'j1' },
      { id: 'e10', from: 'f1', to: 'B' },
      { id: 'e11', from: 'B', to: 'j1' },
      { id: 'e12', from: 'j1', to: 'x' },
    ];
    const result = build({ nodes, edges, capacity: 3, strategy: 'fifo' });
    if (!result.ok) throw new Error(result.issues.map((i) => i.message).join('\n'));
    const def = result.definition;
    // 分支区域嵌套正确
    expect(def.branches.f1).toHaveLength(2);
    const outerBranch0 = def.branches.f1[0];
    expect(outerBranch0.memberNodeIds).toEqual(expect.arrayContaining(['f2', 'a1', 'a2', 'j2', 'N']));
    expect(def.branches.f1[1].memberNodeIds).toEqual(['B']);
    expect(def.branches.f2).toHaveLength(2);

    const s = createSession(3);
    const r = startRun(s, def);
    runToCompletion(s);
    expect(r.status).toBe('succeeded');
    expect(r.finishedAt).toBe(9);
    expect(r.timing.a1.endAt).toBe(3);
    expect(r.timing.a2.endAt).toBe(5);
    expect(r.timing.N).toMatchObject({ startAt: 5, endAt: 9 });
    expect(r.timing.B).toMatchObject({ startAt: 0, endAt: 5 });
    // 内层汇合在 t=5 放行、外层在 t=9
    const j2Fire = s.events.find((e) => e.kind === 'join-fired' && e.nodeId === 'j2')!;
    const j1Fire = s.events.find((e) => e.kind === 'join-fired' && e.nodeId === 'j1')!;
    expect(j2Fire.t).toBe(5);
    expect(j1Fire.t).toBe(9);
    // 两个分叉上下文不同，汇合记录不串组
    expect(r.joinContext.j2).not.toBe(r.joinContext.j1);
  });
});

// ---------------- 4. 两次并发运行共享容量 ----------------

describe('多运行并发与容量共享', () => {
  it('容量 1：两个线性运行按启动序号排队共享工位，各自成功且时刻正确', () => {
    const nodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 'T', title: 'T=3', x: 20, y: 0, w: 10, h: 10, annotation: { role: 'task', duration: 3 } },
      { id: 'x', title: '出口', x: 40, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const edges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 'T' },
      { id: 'e2', from: 'T', to: 'x' },
    ];
    const result = build({ nodes, edges, capacity: 1, strategy: 'fifo' });
    expect(result.ok).toBe(true);
    const def = result.ok ? result.definition : null!;
    const s = createSession(1);
    const r1 = startRun(s, def, { recordCommand: true });
    const r2 = startRun(s, def, { recordCommand: true });
    runToCompletion(s);
    expect(r1.status).toBe('succeeded');
    expect(r2.status).toBe('succeeded');
    expect(r1.timing.T).toMatchObject({ startAt: 0, endAt: 3, stationId: 'st1' });
    expect(r2.timing.T).toMatchObject({ startAt: 3, endAt: 6, wait: 3, stationId: 'st1' });
    expect(r1.finishedAt).toBe(3);
    expect(r2.finishedAt).toBe(6);
    // 运行状态隔离：token/到达互不引用
    expect(r1.tokens).toHaveLength(0);
    expect(r2.tokens).toHaveLength(0);
    // t=0 容量 1 占用；t=3 切换给 run-2
    expect(s.samples.find((x) => x.t === 0)?.occupants[0].runId).toBe('run-1');
    expect(s.samples.find((x) => x.t === 3)?.occupants[0].runId).toBe('run-2');
  });

  it('容量 2：第二运行在第一运行进行中启动，并行占用另一工位，互不干扰', () => {
    const result = build(namedSpec('fifo'));
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    const r1 = startRun(s, def);
    tickOnce(s); // t=0：r1 启动 B、D
    expect(r1.running.map((x) => x.nodeId).sort()).toEqual(['B', 'D']);
    // 时钟已到 1，启动第二次运行
    const r2 = startRun(s, def, { at: s.clock });
    tickOnce(s); // t=1：r2 的入口/分叉闭合，按序选 B、D（两个工位已被 r1 占？）
    // r1 的 B/D endAt=6 仍占用 st1/st2 → r2 全部排队
    expect(r2.running).toHaveLength(0);
    expect(r2.readyQueue.map((q) => q.nodeId).sort()).toEqual(['A', 'B', 'D']);
    expect(s.stations.every((st) => st.occupied)).toBe(true);
    runToCompletion(s);
    expect(r1.status).toBe('succeeded');
    expect(r2.status).toBe('succeeded');
    // 两个运行各自独立完成 15；r2 因晚启动且共享工位，结束于更晚的绝对时刻
    expect(r1.finishedAt).toBe(15);
    expect(r2.finishedAt).toBeGreaterThan(15);
    // 事件轨迹中两个 runId 都存在
    const runIds = new Set(s.events.map((e) => e.runId).filter(Boolean));
    expect(runIds.has('run-1')).toBe(true);
    expect(runIds.has('run-2')).toBe(true);
  });
});

// ---------------- 5. 同刻取消 + 取消隔离 ----------------

describe('取消语义与同刻相位次序', () => {
  it('t=1 同时有任务到时完成与运行取消：先完成释放，再取消在途任务；其他运行继续', () => {
    const nodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 'f', title: '分叉', x: 10, y: 0, w: 10, h: 10, annotation: { role: 'fork' } },
      { id: 'S', title: '短任务=1', x: 30, y: -20, w: 10, h: 10, annotation: { role: 'task', duration: 1 } },
      { id: 'L', title: '长任务=10', x: 30, y: 20, w: 10, h: 10, annotation: { role: 'task', duration: 10 } },
      { id: 'j', title: '汇合', x: 60, y: 0, w: 10, h: 10, annotation: { role: 'join', matchForkId: 'f' } },
      { id: 'x', title: '出口', x: 80, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const edges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 'f' },
      { id: 'e2', from: 'f', to: 'S' },
      { id: 'e3', from: 'f', to: 'L' },
      { id: 'e4', from: 'S', to: 'j' },
      { id: 'e5', from: 'L', to: 'j' },
      { id: 'e6', from: 'j', to: 'x' },
    ];
    const result = build({ nodes, edges, capacity: 2 });
    expect(result.ok).toBe(true);
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    const r1 = startRun(s, def, { recordCommand: true });
    const r2 = startRun(s, def, { recordCommand: true }); // 第二运行共享
    tickOnce(s); // t=0：两运行各启动？容量2，候选按 run seq：r1 的 S,L 占满两工位 → r2 排队
    expect(r1.running.map((x) => x.nodeId).sort()).toEqual(['L', 'S']);
    expect(r2.running).toHaveLength(0);

    // t=1 前请求取消 r1（时钟游标=1）
    requestCancel(s, r1.id);
    const info1 = tickOnce(s); // 处理 t=1
    // 相位1：r1 的 S 到时完成
    expect(info1.completed).toEqual([{ runId: 'run-1', nodeId: 'S' }]);
    // 相位2：r1 的 L 被取消并释放工位
    const canceledRunning = info1.canceled.filter((c) => c.phase === 'running');
    expect(canceledRunning).toEqual([{ runId: 'run-1', nodeId: 'L', phase: 'running' }]);
    expect(r1.status).toBe('canceled');
    expect(r1.finishedAt).toBe(1);
    expect(r1.timing.S.status).toBe('done'); // 到时完成不被取消抹掉
    expect(r1.timing.L.status).toBe('canceled');
    expect(r1.tokens).toHaveLength(0);
    // r1 不再占用任何工位（S 由完成释放、L 由取消释放）；同一刻相位4 起工位转给 r2
    expect(s.stations.every((st) => st.runId !== r1.id)).toBe(true);
    // 事件次序：S 完成 → L 取消 → run-canceled
    const kindsAt1 = s.events.filter((e) => e.t === 1).map((e) => e.kind);
    expect(kindsAt1.indexOf('task-completed')).toBeLessThan(kindsAt1.indexOf('task-canceled'));
    expect(kindsAt1.indexOf('task-canceled')).toBeLessThan(kindsAt1.indexOf('run-canceled'));

    // 其他运行 r2 继续：t=1 相位4 获得两个空闲工位启动 S、L
    expect(r2.status).toBe('running');
    expect(r2.running.map((x) => x.nodeId).sort()).toEqual(['L', 'S']);
    runToCompletion(s);
    expect(r2.status).toBe('succeeded');
    expect(r2.finishedAt).toBe(11); // r2 在 t=1 开工：S 1→2、L 1→11，汇合 t=11
  });

  it('取消后立即释放工位，等待中的另一运行同一刻可开工', () => {
    const result = build(namedSpec('fifo'));
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    const r1 = startRun(s, def);
    tickOnce(s); // t=0 r1 占 B,D
    const r2 = startRun(s, def, { at: 1 });
    // 推进到 t=3（B/D 仍在跑）
    for (let t = 1; t <= 3; t++) tickOnce(s);
    // 在下一个待处理刻（clock=4）请求取消并立即处理该刻
    requestCancel(s, r1.id);
    tickOnce(s); // t=4：无到时任务（B/D endAt6），取消 r1 释放两工位；r2 队列开工
    expect(r1.status).toBe('canceled');
    expect(s.stations.every((st) => !st.occupied || st.runId === r2.id)).toBe(true);
    expect(r2.running.length).toBe(2);
    runToCompletion(s);
    expect(r2.status).toBe('succeeded');
  });
});

// ---------------- 6. 停滞状态不记成功 ----------------

describe('停滞/死锁分类', () => {
  it('无可运行任务且未到出口的运行被标记 deadlocked，不计成功', () => {
    const result = build(namedSpec('fifo'));
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    const r = startRun(s, def);
    tickOnce(s); // 正常 t=0
    // 白盒构造一个“无在途、无队列、汇合缺分支”的停滞态
    r.running = [];
    r.readyQueue = [];
    r.tokens = [];
    r.joinArrivals = { j: [{ edgeId: 'e6', branchIndex: 0, fromNodeId: 'B', contextId: 'ctx-x', at: 0 }] };
    r.status = 'running';
    runTickAt(s, 42);
    expect(r.status).toBe('deadlocked');
    expect(r.finishedAt).toBe(42);
    const deadEvt = s.events.find((e) => e.kind === 'run-deadlocked');
    expect(deadEvt).toBeTruthy();
    const bundle = buildBundle(s, { capacity: 2, strategy: 'fifo', annotations: {} }, '2026-01-01T00:00:00.000Z');
    expect(bundle.outcome.successCount).toBe(0);
    expect(bundle.outcome.deadlockedCount).toBe(1);
  });
});

// ---------------- 7. 导出 / 重放 ----------------

describe('轨迹导出与独立重放', () => {
  it('点名 FIFO 轨迹包重放：事件逐条一致、逐刻容量复算、出口资格正确', () => {
    const { s } = runNamed('fifo');
    const bundle = buildBundle(s, { capacity: 2, strategy: 'fifo', annotations: {} }, '2026-12-03T00:00:00.000Z');
    const report = replayBundle(bundle);
    expect(report.ok).toBe(true);
    expect(report.eventsMatch).toBe(true);
    expect(report.mismatches).toEqual([]);
    expect(report.outcome.successCount).toBe(1);
    expect(report.exitQualification[0]).toMatchObject({ runId: 'run-1', reachedExit: true, status: 'succeeded', finishAt: 15 });
    // 逐刻容量：t=0 起占用 2（B/D），t=6 切换 A，t=7 切换 C，t=15 归零
    const cap = report.capacityByTick;
    expect(cap.find((c) => c.t === 0)?.occupied).toBe(2);
    expect(cap.find((c) => c.t === 6)?.occupants.map((o) => o.nodeId)).toEqual(['A']);
    expect(cap.find((c) => c.t === 7)?.occupants.map((o) => o.nodeId)).toEqual(['C']);
    expect(cap.find((c) => c.t === 15)?.occupied).toBe(0);
  });

  it('含两次并发与同刻取消的轨迹同样可精确重放，取消结局不被记成功', () => {
    const nodes: BuildInputNode[] = [
      { id: 'e', title: '入口', x: 0, y: 0, w: 10, h: 10, annotation: { role: 'entry' } },
      { id: 'T', title: 'T=4', x: 20, y: 0, w: 10, h: 10, annotation: { role: 'task', duration: 4 } },
      { id: 'x', title: '出口', x: 40, y: 0, w: 10, h: 10, annotation: { role: 'exit' } },
    ];
    const edges: BuildInputEdge[] = [
      { id: 'e1', from: 'e', to: 'T' },
      { id: 'e2', from: 'T', to: 'x' },
    ];
    const result = build({ nodes, edges, capacity: 2 });
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    const r1 = startRun(s, def, { recordCommand: true });
    const r2 = startRun(s, def, { recordCommand: true });
    tickOnce(s); // t=0 两运行各占一工位
    requestCancel(s, r1.id, 1);
    tickOnce(s); // t=1 取消 r1（其 T 未到完成），释放工位
    runToCompletion(s); // r2 继续到 t=4
    expect(r1.status).toBe('canceled');
    expect(r2.status).toBe('succeeded');
    const bundle = buildBundle(s, { capacity: 2, strategy: 'fifo', annotations: {} }, 'now');
    const report = replayBundle(bundle);
    expect(report.ok).toBe(true);
    expect(report.outcome.canceledCount).toBe(1);
    expect(report.outcome.successCount).toBe(1);
    const q1 = report.exitQualification.find((q) => q.runId === 'run-1')!;
    const q2 = report.exitQualification.find((q) => q.runId === 'run-2')!;
    expect(q1.reachedExit).toBe(false);
    expect(q2.reachedExit).toBe(true);
  });

  it('被篡改/截断的包重放失败并给出差异', () => {
    const { s } = runNamed('critical');
    const bundle = buildBundle(s, { capacity: 2, strategy: 'critical', annotations: {} }, 'now');
    const tampered = JSON.parse(JSON.stringify(bundle));
    tampered.events[5].kind = 'task-started' === tampered.events[5].kind ? 'run-succeeded' : tampered.events[5].kind;
    // 直接删一条事件造成条数不一致
    tampered.events.pop();
    const report = replayBundle(tampered);
    expect(report.ok).toBe(false);
    expect(report.mismatches.length).toBeGreaterThan(0);
    expect(replayBundle({ format: 'nope' }).ok).toBe(false);
  });
});

// ---------------- 8. 刷新恢复（会话持久化） ----------------

describe('刷新恢复：时钟与剩余耗时', () => {
  it('持久化中途会话并恢复后继续，结果与连续运行一致', () => {
    const result = build(namedSpec('fifo'));
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    startRun(s, def);
    tickOnce(s); // t=0：B/D 开工，clock=1
    // 模拟刷新：序列化 → 反序列化（node 环境无 localStorage，走内存存储）
    const config: ExecutionDraftConfig = { capacity: 2, strategy: 'fifo', annotations: {} };
    saveExecSession(config, s);
    const restored = loadExecSession()!;
    expect(restored).toBeTruthy();
    const s2 = restored.session;
    const r2 = s2.runs[0];
    expect(s2.clock).toBe(1);
    expect(r2.running.map((x) => [x.nodeId, x.endAt])).toEqual([
      ['B', 6],
      ['D', 6],
    ]);
    // 剩余完成时刻由绝对 endAt 与 clock 决定，不依赖真实时间
    expect(r2.running.find((x) => x.nodeId === 'B')!.endAt - s2.clock).toBe(5);
    runToCompletion(s2);
    expect(r2.status).toBe('succeeded');
    expect(r2.finishedAt).toBe(15);
    // 与不刷新的对照会话结果一致
    const fresh = runNamed('fifo').r;
    expect(r2.finishedAt).toBe(fresh.finishedAt);
  });

  it('advanceToNextEvent 跳过空秒并在事件刻停止', () => {
    const result = build(namedSpec('fifo'));
    const def = result.ok ? result.definition : null!;
    const s = createSession(2);
    startRun(s, def);
    tickOnce(s); // t=0 已处理
    const adv = advanceToNextEvent(s);
    expect(adv.stopped).toBe('event');
    expect(adv.eventfulTick).toBe(6); // 下一个事件是 B/D 完成
  });
});
