/**
 * 教学执行图 SVG 视图：
 * - 正常态绘制冻结执行定义（或当前校验通过的执行稿）；
 * - 校验失败时绘制源图原始节点/边并高亮问题节点与关系；
 * - 叠加选中运行的节点状态、在途任务/工位/剩余、边上 token（带分叉上下文配色）、
 *   汇合缺失分支徽标；
 * - 支持滚轮缩放、拖空白平移、点击节点选择。坐标即模型整数坐标，缩放不改变模型。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { ProjectDoc } from '../../types';
import { deriveNodeEdges } from '../../execution/draftAdapter';
import { missingJoinBranches } from '../../execution/definition';
import {
  ExecEdgeDef,
  ExecRole,
  ExecutionDefinition,
  ExecutionDraftConfig,
  GraphIssue,
  RunState,
} from '../../execution/types';

interface RawNode {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
  role: ExecRole | 'none';
  duration: number;
  matchForkId: string | null;
  stableIndex: number;
}

export interface GraphModel {
  nodes: RawNode[];
  edges: ExecEdgeDef[];
  byId: Record<string, RawNode>;
  outEdges: Record<string, string[]>;
  def?: ExecutionDefinition;
}

/** 校验失败时用源文档 + 配置拼一个可渲染的原始模型（不做执行语义） */
export function buildRawGraphModel(doc: ProjectDoc, config: ExecutionDraftConfig): GraphModel {
  const nodes: RawNode[] = doc.nodes.map((n, i) => {
    const ann = config.annotations[n.id];
    return {
      id: n.id,
      title: n.title,
      x: n.x,
      y: n.y,
      w: n.w,
      h: n.h,
      role: ann?.role ?? 'none',
      duration: ann?.role === 'task' && typeof ann.duration === 'number' ? ann.duration : 0,
      matchForkId: ann?.role === 'join' ? ann.matchForkId ?? null : null,
      stableIndex: i,
    };
  });
  const byId: Record<string, RawNode> = {};
  nodes.forEach((n) => (byId[n.id] = n));
  const rawEdges = deriveNodeEdges(doc);
  const edges: ExecEdgeDef[] = rawEdges.map((e) => ({
    id: e.id,
    from: e.from,
    to: e.to,
    relationIds: e.relationIds,
    forkBranchIndex: -1,
  }));
  const outEdges: Record<string, string[]> = {};
  for (const n of nodes) outEdges[n.id] = [];
  // 给分叉出边编分支序号（按边稳定序）
  for (const n of nodes) {
    if (n.role !== 'fork') continue;
    let branch = 0;
    for (const e of edges) {
      if (e.from !== n.id) continue;
      e.forkBranchIndex = branch;
      outEdges[n.id].push(e.id);
      branch += 1;
    }
  }
  for (const e of edges) {
    if (!outEdges[e.from]) outEdges[e.from] = [];
    if (!outEdges[e.from].includes(e.id) && (byId[e.from]?.role !== 'fork')) outEdges[e.from].push(e.id);
  }
  return { nodes, edges, byId, outEdges };
}

const ROLE_FILL: Record<ExecRole | 'none', string> = {
  entry: '#d1fae5',
  exit: '#d1fae5',
  task: '#ffffff',
  fork: '#dbeafe',
  join: '#fef3c7',
  none: '#f1f5f9',
};
const ROLE_STROKE: Record<ExecRole | 'none', string> = {
  entry: '#059669',
  exit: '#059669',
  task: '#94a3b8',
  fork: '#2563eb',
  join: '#d97706',
  none: '#cbd5e1',
};
const CONTEXT_COLORS = ['#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5'];

function contextColor(ctx: string | null | undefined): string {
  if (!ctx) return '#64748b';
  let h = 0;
  for (let i = 0; i < ctx.length; i++) h = (Math.imul(h, 31) + ctx.charCodeAt(i)) >>> 0;
  return CONTEXT_COLORS[h % CONTEXT_COLORS.length];
}

interface Pt {
  x: number;
  y: number;
}

function center(n: RawNode): Pt {
  return { x: n.x + n.w / 2, y: n.y + n.h / 2 };
}

/** 矩形中心指向目标点时与矩形边界的交点（边的起止锚点） */
function borderAnchor(n: RawNode, toward: Pt): Pt {
  const c = center(n);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (dx === 0 && dy === 0) return c;
  const kx = dx !== 0 ? n.w / 2 / Math.abs(dx) : Infinity;
  const ky = dy !== 0 ? n.h / 2 / Math.abs(dy) : Infinity;
  const k = Math.min(kx, ky);
  return { x: c.x + dx * k, y: c.y + dy * k };
}

interface Props {
  def?: ExecutionDefinition;
  raw?: GraphModel;
  run: RunState | null;
  clock: number;
  selectedNodeId: string | null;
  onSelectNode: (id: string | null) => void;
  issues?: GraphIssue[];
}

export default function ExecGraphView({ def, raw, run, clock, selectedNodeId, onSelectNode, issues = [] }: Props) {
  const model: GraphModel = useMemo(() => {
    if (def) {
      return { nodes: def.nodes as RawNode[], edges: def.edges, byId: def.byId as Record<string, RawNode>, outEdges: def.outEdges, def };
    }
    return raw!;
  }, [def, raw]);

  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState({ w: 900, h: 620 });
  const [view, setView] = useState({ k: 0.8, tx: 24, ty: 24 });
  const dragRef = useRef<{ px: number; py: number; tx: number; ty: number; moved: boolean } | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const r = entries[0]?.contentRect;
      if (r) setSize({ w: Math.max(200, r.width), h: Math.max(200, r.height) });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const bounds = useMemo(() => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of model.nodes) {
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + n.h);
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 100, maxY: 100, bw: 100, bh: 100 };
    return { minX, minY, maxX, maxY, bw: Math.max(1, maxX - minX), bh: Math.max(1, maxY - minY) };
  }, [model]);

  const fit = useCallback(() => {
    const pad = 56;
    const k = Math.max(0.18, Math.min(1.7, Math.min((size.w - pad * 2) / bounds.bw, (size.h - pad * 2) / bounds.bh)));
    setView({
      k,
      tx: (size.w - bounds.bw * k) / 2 - bounds.minX * k,
      ty: (size.h - bounds.bh * k) / 2 - bounds.minY * k,
    });
  }, [size.w, size.h, bounds]);

  const fingerprint = def?.fingerprint ?? `raw-${model.nodes.length}-${model.edges.length}`;
  useEffect(() => {
    fit();
    // 图结构切换（换稿/换冻结运行）时重新自适应；尺寸变化也重算
  }, [fit, fingerprint]);

  // 滚轮缩放（非 passive，才能 preventDefault）
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      setView((v) => {
        const f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        const k = Math.max(0.15, Math.min(4, v.k * f));
        const ratio = k / v.k;
        return { k, tx: mx - (mx - v.tx) * ratio, ty: my - (my - v.ty) * ratio };
      });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, []);

  const issueNodeIds = useMemo(() => new Set(issues.map((i) => i.nodeId).filter(Boolean) as string[]), [issues]);
  const issueRelIds = useMemo(() => new Set(issues.flatMap((i) => i.relationIds ?? [])), [issues]);
  const issueEdgeIds = useMemo(() => {
    const s = new Set<string>();
    for (const e of model.edges) {
      if (e.relationIds.some((r) => issueRelIds.has(r))) s.add(e.id);
    }
    for (const i of issues) if (i.edgeId) s.add(i.edgeId);
    return s;
  }, [issues, model.edges, issueRelIds]);

  const nodeRunState = useCallback(
    (id: string): { cls: string; statusText: string; badge: string | null; missing: number } => {
      const n = model.byId[id];
      if (!run || !def) return { cls: '', statusText: '', badge: null, missing: 0 };
      const tim = run.timing[id];
      if (n.role === 'task') {
        if (tim?.status === 'running') {
          const rt = run.running.find((x) => x.nodeId === id);
          const rem = rt ? Math.max(0, rt.endAt - clock) : 0;
          return { cls: 'exec-node-running', statusText: `占用 ${rt?.stationId ?? '?'} · 剩 ${rem} 刻`, badge: '▶', missing: 0 };
        }
        if (tim?.status === 'done') return { cls: 'exec-node-done', statusText: `完成 @${tim.endAt}`, badge: '✓', missing: 0 };
        if (tim?.status === 'canceled') return { cls: 'exec-node-canceled', statusText: '已取消', badge: '✕', missing: 0 };
        if (tim?.status === 'ready') return { cls: 'exec-node-ready', statusText: `就绪 @${tim.readyAt} · 等工位`, badge: '⏳', missing: 0 };
        return { cls: '', statusText: '未到达', badge: null, missing: 0 };
      }
      if (run.firedZero.includes(id)) {
        const cls = n.role === 'join' ? 'exec-node-join-fired' : 'exec-node-zero-fired';
        return { cls, statusText: '已闭合', badge: '✓', missing: 0 };
      }
      if (n.role === 'join') {
        const missing = missingJoinBranches(def, run, id).length;
        return { cls: missing ? 'exec-node-join-wait' : '', statusText: missing ? `汇合缺 ${missing} 分支` : '待闭合', badge: missing ? `${missing}` : null, missing };
      }
      return { cls: '', statusText: '', badge: null, missing: 0 };
    },
    [run, def, clock, model],
  );

  const tokenByEdge = useMemo(() => {
    const m = new Map<string, RunState['tokens']>();
    if (run) for (const t of run.tokens) {
      const arr = m.get(t.edgeId) ?? [];
      arr.push(t);
      m.set(t.edgeId, arr);
    }
    return m;
  }, [run]);

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    dragRef.current = { px: e.clientX, py: e.clientY, tx: view.tx, ty: view.ty, moved: false };
  };
  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
    setView((v) => ({ ...v, tx: d.tx + dx, ty: d.ty + dy }));
  };
  const onPointerUp = () => {
    dragRef.current = null;
  };

  return (
    <div ref={wrapRef} className="exec-graph-wrap">
      <svg
        ref={svgRef}
        className="exec-svg"
        width="100%"
        height="100%"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerUp}
        onClick={(e) => {
          if (dragRef.current?.moved) return;
          if (e.target === svgRef.current || (e.target as SVGElement).tagName === 'rect' && (e.target as SVGElement).dataset.bg === '1') {
            onSelectNode(null);
          }
        }}
      >
        <defs>
          <marker id="exec-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="#94a3b8" />
          </marker>
          <marker id="exec-arrow-ok" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="#16a34a" />
          </marker>
          <marker id="exec-arrow-err" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="#dc2626" />
          </marker>
        </defs>
        <rect data-bg="1" x={0} y={0} width={size.w} height={size.h} fill="transparent" />
        <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`}>
          {/* 边 */}
          {model.edges.map((e) => {
            const u = model.byId[e.from];
            const v = model.byId[e.to];
            if (!u || !v) return null;
            const a = borderAnchor(u, center(v));
            const b = borderAnchor(v, center(u));
            const isIssue = issueEdgeIds.has(e.id);
            // 运行叠加下的边着色：源节点已激活且目标已推进 → 绿色；问题边红
            let edgeColor = isIssue ? '#dc2626' : '#94a3b8';
            let marker = isIssue ? 'url(#exec-arrow-err)' : 'url(#exec-arrow)';
            if (run && def && !isIssue) {
              const srcFired = run.firedZero.includes(e.from) || run.completedTasks.includes(e.from);
              const dstDone = run.timing[e.to]?.status === 'done' || run.firedZero.includes(e.to);
              if (srcFired && dstDone) {
                edgeColor = '#16a34a';
                marker = 'url(#exec-arrow-ok)';
              } else if (srcFired) {
                edgeColor = '#60a5fa';
              }
            }
            const tokens = tokenByEdge.get(e.id) ?? [];
            const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
            return (
              <g key={e.id} className="exec-edge">
                <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={edgeColor} strokeWidth={isIssue ? 2.6 : 1.8} markerEnd={marker} />
                {e.forkBranchIndex >= 0 && (
                  <g transform={`translate(${a.x + (b.x - a.x) * 0.28},${a.y + (b.y - a.y) * 0.28})`}>
                    <circle r={9} fill="#ffffff" stroke={ROLE_STROKE.fork} strokeWidth={1.4} />
                    <text textAnchor="middle" dominantBaseline="central" fontSize={10} fontWeight={800} fill={ROLE_STROKE.fork}>
                      {e.forkBranchIndex + 1}
                    </text>
                  </g>
                )}
                {isIssue && (
                  <text x={mid.x} y={mid.y - 8} textAnchor="middle" fontSize={11} fontWeight={700} fill="#dc2626">
                    ✕ 非法关系
                  </text>
                )}
                {tokens.map((tok, i) => {
                  const cx = mid.x + (i - (tokens.length - 1) / 2) * 16;
                  const color = contextColor(tok.contextId);
                  return (
                    <g key={tok.id} className="exec-token" transform={`translate(${cx},${mid.y})`}>
                      <circle r={8} fill={color} stroke="#ffffff" strokeWidth={2} />
                      <text textAnchor="middle" dominantBaseline="central" fontSize={9} fontWeight={800} fill="#ffffff">
                        ●
                      </text>
                      <title>{`token ${tok.id} 上下文 ${tok.contextId ?? '根'}${tok.branchIndex !== null ? ` 分支${(tok.branchIndex ?? 0) + 1}` : ''}`}</title>
                    </g>
                  );
                })}
              </g>
            );
          })}

          {/* 节点 */}
          {model.nodes.map((n) => {
            const state = nodeRunState(n.id);
            const isSelected = selectedNodeId === n.id;
            const isIssueNode = issueNodeIds.has(n.id);
            const fill = state.cls.includes('done') ? '#dcfce7'
              : state.cls.includes('canceled') ? '#fee2e2'
              : state.cls.includes('running') ? '#dbeafe'
              : state.cls.includes('ready') ? '#fef9c3'
              : state.cls.includes('join-fired') ? '#fde68a'
              : state.cls.includes('zero-fired') ? (n.role === 'entry' || n.role === 'exit' ? '#a7f3d0' : '#bfdbfe')
              : ROLE_FILL[n.role];
            const stroke = isIssueNode ? '#dc2626' : isSelected ? '#ea580c'
              : state.cls.includes('done') ? '#16a34a'
              : state.cls.includes('canceled') ? '#dc2626'
              : state.cls.includes('running') ? '#1d4ed8'
              : state.cls.includes('ready') ? '#ca8a04'
              : ROLE_STROKE[n.role];
            const sw = isSelected || isIssueNode || state.cls.includes('running') ? 3 : 1.8;
            return (
              <g
                key={n.id}
                className={`exec-node ${state.cls} ${isSelected ? 'exec-node-selected' : ''}`}
                transform={`translate(${n.x},${n.y})`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onSelectNode(n.id);
                }}
                style={{ cursor: 'pointer' }}
              >
                <title>{`${n.id}「${n.title}」角色=${n.role}${n.role === 'task' ? ` 耗时=${n.duration}` : ''}${n.matchForkId ? ` 匹配分叉=${n.matchForkId}` : ''}${state.statusText ? `；${state.statusText}` : ''}`}</title>
                <rect
                  width={n.w}
                  height={n.h}
                  rx={10}
                  ry={10}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={sw}
                  strokeDasharray={isIssueNode ? '6 3' : undefined}
                />
                <text x={n.w / 2} y={n.h / 2 - (n.role === 'task' ? 5 : 0)} textAnchor="middle" fontSize={13} fontWeight={700} fill="#0f172a" pointerEvents="none">
                  {n.title.length > 9 ? `${n.title.slice(0, 9)}…` : n.title}
                </text>
                <text x={n.w / 2} y={n.h / 2 + 13} textAnchor="middle" fontSize={10.5} fontWeight={600} fill={ROLE_STROKE[n.role]} pointerEvents="none">
                  {n.role === 'task' ? `任务 · ${n.duration} 刻` : n.role === 'none' ? '未赋角色' : `${ExecRoleLabel(n.role)}${n.role === 'join' && n.matchForkId ? ` → ${n.matchForkId}` : ''}`}
                </text>
                {state.badge && (
                  <g transform={`translate(${n.w - 8},-6)`}>
                    <circle r={10} fill={state.badge === '✓' ? '#16a34a' : state.badge === '✕' ? '#dc2626' : state.badge === '⏳' ? '#ca8a04' : '#2563eb'} stroke="#fff" strokeWidth={1.5} />
                    <text textAnchor="middle" dominantBaseline="central" fontSize={state.badge.length > 1 ? 10 : 11} fontWeight={800} fill="#fff">
                      {state.badge}
                    </text>
                  </g>
                )}
                {state.missing > 0 && (
                  <g transform={`translate(${n.w / 2},${n.h + 14})`}>
                    <rect x={-34} y={-10} width={68} height={18} rx={9} fill="#dc2626" />
                    <text textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={800} fill="#fff">
                      汇合缺 {state.missing} 分支
                    </text>
                  </g>
                )}
                {state.cls.includes('running') && (
                  <g transform={`translate(${n.w / 2},${-12})`}>
                    <rect x={-46} y={-11} width={92} height={19} rx={9.5} fill="#1d4ed8" />
                    <text textAnchor="middle" dominantBaseline="central" fontSize={11} fontWeight={700} fill="#fff">
                      {state.statusText}
                    </text>
                  </g>
                )}
                {isIssueNode && (
                  <text x={n.w / 2} y={-14} textAnchor="middle" fontSize={12} fontWeight={800} fill="#dc2626">
                    ⚠ 问题节点
                  </text>
                )}
              </g>
            );
          })}
        </g>
      </svg>
      <div className="exec-zoom-hint">滚轮缩放 · 拖空白平移 · 点击节点编辑角色</div>
    </div>
  );
}

function ExecRoleLabel(role: ExecRole): string {
  return { entry: '入口', exit: '出口', task: '任务', fork: '分叉', join: '汇合' }[role];
}
