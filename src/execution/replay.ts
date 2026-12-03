/**
 * 轨迹重放与独立复核：给定导出包，从冻结定义 + 控制命令重新驱动确定性引擎，
 * 逐刻复算容量、依赖推进与出口资格，并与包内事件轨迹逐条比对。
 * 死锁/取消的运行不得被复核为成功。
 */
import { createSession, requestCancel, runTickAt, startRun } from './engine';
import { ExecutionBundle, SessionOutcome, TraceEvent } from './types';
import { summarizeOutcome } from './definition';

export interface ReplayReport {
  ok: boolean;
  /** 事件签名是否与原轨迹完全一致 */
  eventsMatch: boolean;
  eventCount: number;
  recomputedEventCount: number;
  mismatches: string[];
  /** 逐刻容量复算结果（每刻 occupied/free/occupants） */
  capacityByTick: ExecutionBundle['samples'];
  outcome: SessionOutcome;
  /** 每个运行的出口资格（是否出现 exit-fired 且状态 succeeded） */
  exitQualification: Array<{ runId: string; definitionId: string; reachedExit: boolean; status: string; finishAt: number | null }>;
  maxTick: number;
}

interface EventSignature {
  seq: number;
  t: number;
  kind: TraceEvent['kind'];
  runId?: string;
  nodeId?: string;
}

function signature(e: TraceEvent): EventSignature {
  return { seq: e.seq, t: e.t, kind: e.kind, runId: e.runId, nodeId: e.nodeId };
}

export function replayBundle(raw: unknown): ReplayReport {
  const mismatches: string[] = [];
  const empty: ReplayReport = {
    ok: false,
    eventsMatch: false,
    eventCount: 0,
    recomputedEventCount: 0,
    mismatches: ['无法识别的轨迹包：缺少 format=flow-execution-trace/v1 或 session 数据'],
    capacityByTick: [],
    outcome: { status: 'idle', runs: [], successCount: 0, canceledCount: 0, deadlockedCount: 0 },
    exitQualification: [],
    maxTick: 0,
  };
  if (typeof raw !== 'object' || raw === null) return empty;
  const bundle = raw as Partial<ExecutionBundle>;
  if (bundle.format !== 'flow-execution-trace/v1' || !Array.isArray(bundle.definitions) || !Array.isArray(bundle.commands) || !Array.isArray(bundle.events)) {
    return empty;
  }

  const defById = new Map(bundle.definitions.map((d) => [d.id, d]));
  // 优先用导出会话实际持有的共享池容量（命令就是在该容量下执行的）
  const capacity = bundle.session?.capacity ?? bundle.draftConfig?.capacity ?? 2;
  const s = createSession(capacity);

  const maxTick = Math.max(
    0,
    ...bundle.events.map((e) => e.t),
    ...bundle.commands.map((c) => c.at),
    bundle.session?.clock ? Math.max(0, bundle.session.clock - 1) : 0,
  );

  // 按刻重放控制命令，再执行该刻完整四相位流水线
  for (let t = 0; t <= maxTick; t++) {
    const dueCommands = bundle.commands
      .filter((c) => c.at === t)
      .sort((a, b) => a.seq - b.seq);
    for (const c of dueCommands) {
      if (c.kind === 'start-run') {
        const def = c.definitionId ? defById.get(c.definitionId) : undefined;
        if (!def) {
          mismatches.push(`t=${t} 启动命令 ${c.runId} 引用的冻结定义 ${c.definitionId} 不在包内`);
          continue;
        }
        startRun(s, def, { runId: c.runId, seq: c.runSeq, at: t });
      } else if (c.kind === 'cancel-run') {
        requestCancel(s, c.runId, t);
      }
    }
    runTickAt(s, t);
  }

  // 事件逐条比对（签名 + 数量）
  const original = bundle.events;
  const recomputed = s.events;
  const n = Math.max(original.length, recomputed.length);
  for (let i = 0; i < n; i++) {
    const a = original[i];
    const b = recomputed[i];
    if (!a || !b) {
      mismatches.push(`事件条数不一致：原轨迹 ${original.length} 条，重放 ${recomputed.length} 条（首个差异位置 #${i}）`);
      break;
    }
    const sa = JSON.stringify(signature(a));
    const sb = JSON.stringify(signature(b));
    if (sa !== sb) {
      mismatches.push(`事件 #${i} 不一致：原 ${sa} vs 重放 ${sb}`);
      if (mismatches.length >= 8) break;
    }
  }
  const eventsMatch = mismatches.length === 0;

  const outcome = summarizeOutcome(s);
  const exitQualification = s.runs.map((r) => ({
    runId: r.id,
    definitionId: r.definition.id,
    reachedExit: r.status === 'succeeded' && r.firedZero.includes(
      r.definition.nodes.find((n) => n.role === 'exit')?.id ?? '__none__',
    ),
    status: r.status,
    finishAt: r.finishedAt,
  }));

  // 与包内自报结局交叉核对：取消/死锁不得被算作成功
  if (bundle.outcome) {
    for (const ro of bundle.outcome.runs) {
      const re = outcome.runs.find((x) => x.runId === ro.runId);
      if (!re || re.status !== ro.status) {
        mismatches.push(`运行 ${ro.runId} 结局不一致：包内 ${ro.status}，重放 ${re?.status ?? '缺失'}`);
      }
    }
  }

  return {
    ok: eventsMatch && mismatches.length === 0,
    eventsMatch,
    eventCount: original.length,
    recomputedEventCount: recomputed.length,
    mismatches,
    capacityByTick: s.samples,
    outcome,
    exitQualification,
    maxTick,
  };
}
