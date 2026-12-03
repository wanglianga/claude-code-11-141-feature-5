/**
 * 基准场景：两个框之间三块挡板的同一图。
 *
 * 场景演化（与题目验证要求一一对应）：
 *  1. small    ：紧凑小画布（72×56），双框 + 三块交错挡板，跑“小图整格参考”与压缩可见图；
 *  2. expanded ：同一几何坐标，把画布扩到 420×220，远侧留出大片空白；
 *               选定算法在大画布上求解，对照小图整格参考的最优代价（空白不应改变最优值）；
 *  3. dragged  ：在大画布上把中间挡板 baffle-2 平移 (+6,-8)（模拟一次拖动提交），
 *               记录图准备/展开/拖动后重建更新工作，并再次与紧凑整格参考对拍。
 *
 * 同时给出罚值扫描，展示罚值改变如何在“长度”与“转向”间改变最优解。
 * 本模块同时被 Vitest（写出 benchmark/report.json）与应用内“算法基准”面板使用。
 */
import { FlowNode, ProjectDoc, Pt } from '../types';
import { verifyRouteLegality } from './grid';
import { solveGridReference } from './grid-reference';
import { buildGraphForDoc, solveOnGraph } from './visibility';
import { RouteResult, SolveWorkMetrics } from './solver-types';

export const SCENARIO = {
  smallW: 72,
  smallH: 56,
  largeW: 420,
  largeH: 220,
  dragDelta: { x: 6, y: -8 } as Pt,
  boxA: { id: 'box-a', title: '起始框 A', x: 6, y: 18, w: 10, h: 12 } as FlowNode,
  boxB: { id: 'box-b', title: '目标框 B', x: 56, y: 18, w: 10, h: 12 } as FlowNode,
  baffle1: { id: 'baffle-1', title: '挡板一', x: 24, y: 4, w: 3, h: 20 } as FlowNode,
  baffle2: { id: 'baffle-2', title: '挡板二（中间·可拖）', x: 36, y: 20, w: 3, h: 20 } as FlowNode,
  baffle3: { id: 'baffle-3', title: '挡板三', x: 48, y: 4, w: 3, h: 20 } as FlowNode,
  portA: { id: 'port-a', nodeId: 'box-a', x: 16, y: 24, dir: 0 as const },
  portB: { id: 'port-b', nodeId: 'box-b', x: 56, y: 24, dir: 2 as const },
  relationId: 'rel-1',
};

function makeDoc(W: number, H: number, baffle2: FlowNode, penalty: number): ProjectDoc {
  return {
    name: '双框三挡板基准',
    width: W,
    height: H,
    turnPenalty: penalty,
    nodes: [SCENARIO.boxA, SCENARIO.boxB, SCENARIO.baffle1, baffle2, SCENARIO.baffle3].map((n) => ({
      ...n,
    })),
    ports: [{ ...SCENARIO.portA }, { ...SCENARIO.portB }],
    relations: [{ id: SCENARIO.relationId, sourcePortId: 'port-a', targetPortId: 'port-b' }],
  };
}

export interface AlgoSummary {
  algorithm: string;
  ok: boolean;
  cost?: number;
  length?: number;
  turns?: number;
  reason?: string;
  legal?: boolean;
  metrics?: SolveWorkMetrics;
}

function summarize(result: RouteResult, doc: ProjectDoc): AlgoSummary {
  if (!result.ok) {
    return { algorithm: result.metrics.algorithm, ok: false, reason: result.reason, metrics: result.metrics };
  }
  const source = doc.ports.find((p) => p.id === SCENARIO.portA.id)!;
  const target = doc.ports.find((p) => p.id === SCENARIO.portB.id)!;
  const legal = verifyRouteLegality({
    points: result.points,
    source,
    target,
    nodes: doc.nodes,
    W: doc.width,
    H: doc.height,
  });
  return {
    algorithm: result.metrics.algorithm,
    ok: true,
    cost: result.cost,
    length: result.length,
    turns: result.turns,
    legal: legal.ok,
    reason: legal.ok ? undefined : legal.reason,
    metrics: result.metrics,
  };
}

interface StageRun {
  doc: ProjectDoc;
  reference: AlgoSummary;
  chosen: AlgoSummary;
  graph?: { vertices: number; edges: number; buildMs: number };
}

export interface BenchmarkStage {
  stageId: 'small' | 'expanded' | 'dragged';
  label: string;
  description: string;
  canvas: { W: number; H: number };
  reference: AlgoSummary;
  chosen: AlgoSummary;
  chosenCompact?: AlgoSummary;
  expandedReference?: AlgoSummary;
  graphPrep?: { vertices: number; edges: number; buildMs: number };
  dragUpdate?: {
    delta: Pt;
    baffleBefore: { x: number; y: number };
    baffleAfter: { x: number; y: number };
    graphBefore: { vertices: number; edges: number; buildMs: number };
    graphAfter: { vertices: number; edges: number; buildMs: number };
    vertexDelta: number;
    edgeDelta: number;
    rebuildMs: number;
    reSolve: SolveWorkMetrics;
  };
  costMatch: boolean;
  blankInvariantMatch?: boolean;
}

export interface PenaltySweepRow {
  penalty: number;
  referenceCost: number;
  chosenCost: number;
  chosenLength: number;
  chosenTurns: number;
  match: boolean;
}

export interface BenchmarkReport {
  title: string;
  penalty: number;
  scenarioDescription: string;
  stages: BenchmarkStage[];
  penaltySweep: PenaltySweepRow[];
  conclusions: string[];
}

function inputOf(doc: ProjectDoc) {
  const rel = doc.relations[0];
  const source = doc.ports.find((p) => p.id === rel.sourcePortId)!;
  const target = doc.ports.find((p) => p.id === rel.targetPortId)!;
  return { W: doc.width, H: doc.height, nodes: doc.nodes, ports: doc.ports, source, target, penalty: doc.turnPenalty };
}

function runStage(doc: ProjectDoc, runExpandedReference = false): StageRun & { expandedReference?: AlgoSummary } {
  const input = inputOf(doc);
  const reference = summarize(solveGridReference(input), doc);
  const graph = buildGraphForDoc(doc);
  const chosenResult = solveOnGraph(graph, input);
  const chosen = summarize(chosenResult, doc);
  let expandedReference: AlgoSummary | undefined;
  if (runExpandedReference) {
    expandedReference = summarize(solveGridReference(input), doc);
  }
  return {
    doc,
    reference,
    chosen,
    graph: { vertices: graph.vertices.length, edges: graph.edgeCount, buildMs: graph.buildMs },
    expandedReference,
  };
}

/** 运行完整基准。penalty 为各阶段主罚值；罚值扫描固定在小图上进行。 */
export function runBenchmark(penalty = 3, includeExpandedReference = true): BenchmarkReport {
  const b2Initial: FlowNode = { ...SCENARIO.baffle2 };
  const b2Dragged: FlowNode = {
    ...SCENARIO.baffle2,
    x: SCENARIO.baffle2.x + SCENARIO.dragDelta.x,
    y: SCENARIO.baffle2.y + SCENARIO.dragDelta.y,
  };

  const docSmall = makeDoc(SCENARIO.smallW, SCENARIO.smallH, b2Initial, penalty);
  const docExpanded = makeDoc(SCENARIO.largeW, SCENARIO.largeH, b2Initial, penalty);
  const docDraggedExpanded = makeDoc(SCENARIO.largeW, SCENARIO.largeH, b2Dragged, penalty);
  const docDraggedCompact = makeDoc(SCENARIO.smallW, SCENARIO.smallH, b2Dragged, penalty);

  // 阶段 1：紧凑小图，双算法直接对拍
  const smallRun = runStage(docSmall);
  const stageSmall: BenchmarkStage = {
    stageId: 'small',
    label: '① 紧凑小图（72×56）',
    description: '两个框与三块交错挡板的原始图，整格参考与压缩可见图同图对拍。',
    canvas: { W: docSmall.width, H: docSmall.height },
    reference: smallRun.reference,
    chosen: smallRun.chosen,
    graphPrep: smallRun.graph,
    costMatch: costEqual(smallRun.reference, smallRun.chosen),
  };

  // 阶段 2：扩大远侧空白；选定算法跑大画布，参考仍用小图最优代价
  const expandedRun = runStage(docExpanded, includeExpandedReference);
  const smallRefCost = smallRun.reference.cost as number;
  const stageExpanded: BenchmarkStage = {
    stageId: 'expanded',
    label: '② 扩出远侧空白（420×220）',
    description: '几何坐标不变，画布向右/向下扩出大片空白；压缩图规模只随障碍/端口关键线增长。',
    canvas: { W: docExpanded.width, H: docExpanded.height },
    reference: smallRun.reference,
    chosen: expandedRun.chosen,
    chosenCompact: smallRun.chosen,
    expandedReference: expandedRun.expandedReference,
    graphPrep: expandedRun.graph,
    costMatch: costEqual(smallRun.reference, expandedRun.chosen),
    blankInvariantMatch: expandedRun.chosen.cost === smallRefCost,
  };

  // 阶段 3：拖动中间挡板（大画布），并与拖动后紧凑整格参考对拍；记录更新工作
  const draggedRun = runStage(docDraggedExpanded);
  const draggedCompactRun = runStage(docDraggedCompact);
  const graphBefore = buildGraphForDoc(docExpanded);
  const graphAfter = buildGraphForDoc(docDraggedExpanded);
  const dragInput = inputOf(docDraggedExpanded);
  const reSolve = solveOnGraph(graphAfter, dragInput);
  const reSolveSummary = summarize(reSolve, docDraggedExpanded);
  const stageDragged: BenchmarkStage = {
    stageId: 'dragged',
    label: '③ 拖动中间挡板 (+6,-8)',
    description: '提交一次中间挡板拖动：压缩图按新版本重建并重解，记录准备/展开/更新工作量。',
    canvas: { W: docDraggedExpanded.width, H: docDraggedExpanded.height },
    reference: draggedCompactRun.reference,
    chosen: draggedRun.chosen,
    chosenCompact: draggedCompactRun.chosen,
    graphPrep: draggedRun.graph,
    dragUpdate: {
      delta: SCENARIO.dragDelta,
      baffleBefore: { x: b2Initial.x, y: b2Initial.y },
      baffleAfter: { x: b2Dragged.x, y: b2Dragged.y },
      graphBefore: {
        vertices: graphBefore.vertices.length,
        edges: graphBefore.edgeCount,
        buildMs: graphBefore.buildMs,
      },
      graphAfter: {
        vertices: graphAfter.vertices.length,
        edges: graphAfter.edgeCount,
        buildMs: graphAfter.buildMs,
      },
      vertexDelta: graphAfter.vertices.length - graphBefore.vertices.length,
      edgeDelta: graphAfter.edgeCount - graphBefore.edgeCount,
      rebuildMs: graphAfter.buildMs,
      reSolve: reSolveSummary.metrics as SolveWorkMetrics,
    },
    costMatch: costEqual(draggedCompactRun.reference, draggedRun.chosen),
  };

  // 罚值扫描（小图，双算法代价必须一致）
  const penaltySweep: PenaltySweepRow[] = [0, 1, 3, 8, 20].map((p) => {
    const doc = makeDoc(SCENARIO.smallW, SCENARIO.smallH, b2Initial, p);
    const input = inputOf(doc);
    const ref = solveGridReference(input);
    const graph = buildGraphForDoc(doc);
    const cho = solveOnGraph(graph, input);
    if (!ref.ok || !cho.ok) {
      return {
        penalty: p,
        referenceCost: ref.ok ? ref.cost : -1,
        chosenCost: cho.ok ? cho.cost : -1,
        chosenLength: cho.ok ? cho.length : -1,
        chosenTurns: cho.ok ? cho.turns : -1,
        match: false,
      };
    }
    return {
      penalty: p,
      referenceCost: ref.cost,
      chosenCost: cho.cost,
      chosenLength: cho.length,
      chosenTurns: cho.turns,
      match: ref.cost === cho.cost,
    };
  });

  const conclusions: string[] = [];
  conclusions.push(
    `阶段①紧凑小图：整格参考最优代价 ${fmtCost(smallRun.reference)}，压缩可见图最优代价 ${fmtCost(smallRun.chosen)}，对拍${stageSmall.costMatch ? '一致' : '不一致'}。`,
  );
  conclusions.push(
    `阶段②扩大空白至 ${SCENARIO.largeW}×${SCENARIO.largeH}：压缩图仅 ${expandedRun.graph?.vertices} 顶点 / ${expandedRun.graph?.edges} 压缩段，` +
      `选定算法代价 ${fmtCost(expandedRun.chosen)}，与小图参考 ${smallRefCost}${stageExpanded.blankInvariantMatch ? '相同（远侧空白不影响最优代价）' : '不同'}。`,
  );
  if (expandedRun.expandedReference?.ok && expandedRun.expandedReference.metrics) {
    conclusions.push(
      `作为对照，若在大画布上直接跑整格参考：网格点 ${expandedRun.expandedReference.metrics.gridCells}、` +
        `展开状态 ${expandedRun.expandedReference.metrics.statesExpanded}，代价 ${expandedRun.expandedReference.cost}；` +
        `压缩图展开状态仅 ${expandedRun.chosen.metrics?.statesExpanded}。`,
    );
  }
  const du = stageDragged.dragUpdate!;
  conclusions.push(
    `阶段③拖动中间挡板后：挡板 ${du.baffleBefore.x},${du.baffleBefore.y} → ${du.baffleAfter.x},${du.baffleAfter.y}；` +
      `图重建 ${du.rebuildMs.toFixed(3)}ms（顶点 ${du.graphBefore.vertices}→${du.graphAfter.vertices}，` +
      `压缩段 ${du.graphBefore.edges}→${du.graphAfter.edges}），重解展开 ${du.reSolve.statesExpanded} 状态；` +
      `大画布选定代价 ${fmtCost(stageDragged.chosen)}，拖动后紧凑参考 ${fmtCost(stageDragged.reference)}，对拍${stageDragged.costMatch ? '一致' : '不一致'}。`,
  );
  conclusions.push(
    `罚值扫描：${penaltySweep.map((r) => `P=${r.penalty}: 代价${r.chosenCost}（长${r.chosenLength}/转${r.chosenTurns}）`).join('；')}。` +
      `罚值增大时最优解以更长曼哈顿长度换取更少转向，且两种算法各档代价全部一致：${penaltySweep.every((r) => r.match) ? '是' : '否'}。`,
  );

  return {
    title: '双框三挡板 · 压缩可见图 vs 小图整格参考 基准对照',
    penalty,
    scenarioDescription:
      '两个矩形框（各带一个朝外端口）之间布置三块交错闭矩形挡板；先在紧凑画布对拍，再扩出 420×220 远侧空白，最后平移中间挡板。',
    stages: [stageSmall, stageExpanded, stageDragged],
    penaltySweep,
    conclusions,
  };
}

function costEqual(a: AlgoSummary, b: AlgoSummary): boolean {
  return a.ok && b.ok && a.cost === b.cost && a.legal !== false && b.legal !== false;
}

function fmtCost(s: AlgoSummary): string {
  return s.ok && s.cost !== undefined ? `${s.cost}（长${s.length}/转${s.turns}）` : `无解(${s.reason ?? '未知'})`;
}
