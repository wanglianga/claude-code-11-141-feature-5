/**
 * SVG 画布：模型坐标 → 屏幕变换（zoom/tx/ty）只影响呈现。
 * 交互：
 * - 拖节点（整数格、越界/相交拒绝），节点端口随动；
 * - 从端口拖出橡皮筋到另一端口建立有向关系；
 * - 拖空白平移、滚轮以光标为中心缩放、双击适应；
 * - 点击折线按屏幕容差命中真实线段，同点多线按稳定关系编号循环轮选；
 * - 拖动中文档旧路径保留显示但标“待重算”。
 */
import { useEffect, useRef, useState } from 'react';
import { DIRS, FlowPort, Pt } from '../types';
import { distanceToPolyline, validatePort } from '../geometry/grid';
import { polylineMidpoint } from '../geometry/labels';
import { fitNodeTitle, titleHaloWidth } from '../geometry/textFit';
import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';

interface CanvasProps {
  store: ProjectStore;
}

interface WindowDrag {
  onMove: (e: PointerEvent) => void;
  onEnd: (e: PointerEvent) => void;
}

function attachWindowDrag({ onMove, onEnd }: WindowDrag): void {
  const move = (e: PointerEvent) => onMove(e);
  const up = (e: PointerEvent) => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
    onEnd(e);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
}

const ZOOM_MIN = 0.25;
const ZOOM_MAX = 16;
const HIT_TOL_PX = 8;

export default function Canvas({ store }: CanvasProps) {
  useStore(store);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const fittedRef = useRef(false);

  const [size, setSize] = useState({ w: 1000, h: 700 });
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [connectPoint, setConnectPoint] = useState<Pt | null>(null);
  const [hoverPort, setHoverPort] = useState<string | null>(null);
  const [hoverRel, setHoverRel] = useState<string | null>(null);
  const [draggingNode, setDraggingNode] = useState<string | null>(null);
  const [blockedMove, setBlockedMove] = useState(false);
  const dragActiveRef = useRef(false);

  // 容器尺寸观察
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  /** 模型坐标 ← 浏览器客户区坐标（SVG 铺满容器、无 viewBox 缩放） */
  const toModel = (clientX: number, clientY: number): Pt => {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const v = store.view;
    return { x: (sx - v.tx) / v.zoom, y: (sy - v.ty) / v.zoom };
  };

  const zoomAtScreen = (cx: number, cy: number, nextZoom: number): void => {
    const v = store.view;
    const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, nextZoom));
    const mx = (cx - v.tx) / v.zoom;
    const my = (cy - v.ty) / v.zoom;
    store.setView({ zoom: z, tx: cx - mx * z, ty: cy - my * z });
  };

  const fitView = (): void => {
    const el = wrapRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const pad = 48;
    const z = Math.max(
      ZOOM_MIN,
      Math.min(ZOOM_MAX, Math.min((w - pad * 2) / store.doc.width, (h - pad * 2) / store.doc.height)),
    );
    store.setView({
      zoom: z,
      tx: (w - store.doc.width * z) / 2,
      ty: (h - store.doc.height * z) / 2,
    });
  };

  // 首次拿到尺寸后适应画布
  useEffect(() => {
    if (!fittedRef.current && size.w > 100 && size.h > 100) {
      fittedRef.current = true;
      fitView();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [size.w, size.h]);

  // 非被动 wheel，阻止页面滚动并以光标为中心缩放
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = svg.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAtScreen(cx, cy, store.view.zoom * factor);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store]);

  /** 屏幕容差内命中端口（用于连线落点） */
  const portAtClient = (clientX: number, clientY: number, excludeId?: string): FlowPort | null => {
    const m = toModel(clientX, clientY);
    const radius = 13 / store.view.zoom;
    let best: FlowPort | null = null;
    let bestD = radius;
    for (const p of store.doc.ports) {
      if (p.id === excludeId) continue;
      const d = Math.hypot(p.x - m.x, p.y - m.y);
      if (d <= bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  };

  /** 屏幕容差命中真实线段，返回按文档稳定次序排列的关系 id */
  const edgesAtClient = (clientX: number, clientY: number): string[] => {
    const m = toModel(clientX, clientY);
    const tol = HIT_TOL_PX / store.view.zoom;
    const hits: string[] = [];
    for (const rel of store.doc.relations) {
      const rt = store.runtimes[rel.id];
      const pts = rt?.phase === 'confirmed' ? rt.path?.points : undefined;
      if (!pts) continue;
      if (distanceToPolyline(m, pts) <= tol) hits.push(rel.id);
    }
    return hits;
  };

  /** 空白点击：折线轮选 / 取消选择 */
  const handleBackgroundClick = (clientX: number, clientY: number): void => {
    const candidates = edgesAtClient(clientX, clientY);
    if (candidates.length === 0) {
      store.select(null);
      return;
    }
    const sel = store.selection;
    if (sel?.kind === 'relation') {
      const idx = candidates.indexOf(sel.id);
      if (idx >= 0) {
        // 同点多线：在命中集合中按稳定编号次序循环到下一条
        const next = candidates[(idx + 1) % candidates.length];
        store.select({ kind: 'relation', id: next });
        return;
      }
    }
    store.select({ kind: 'relation', id: candidates[0] });
  };

  // ---------- 节点拖动 ----------
  const onNodePointerDown = (e: React.PointerEvent<SVGGElement>, nodeId: string): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    store.select({ kind: 'node', id: nodeId });
    const node = store.doc.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const startClient = { x: e.clientX, y: e.clientY };
    const startPos = { x: node.x, y: node.y };
    let moved = false;
    dragActiveRef.current = true;
    setDraggingNode(nodeId);
    setBlockedMove(false);
    store.beginDrag('node', nodeId);

    attachWindowDrag({
      onMove: (ev) => {
        if (Math.abs(ev.clientX - startClient.x) + Math.abs(ev.clientY - startClient.y) > 3) moved = true;
        const z = store.view.zoom;
        const dx = (ev.clientX - startClient.x) / z;
        const dy = (ev.clientY - startClient.y) / z;
        const ok = store.dragNodeTo(nodeId, startPos.x + dx, startPos.y + dy);
        setBlockedMove(moved && !ok);
      },
      onEnd: () => {
        dragActiveRef.current = false;
        setDraggingNode(null);
        setBlockedMove(false);
        store.endDrag();
      },
    });
  };

  // ---------- 端口连线 ----------
  const onPortPointerDown = (e: React.PointerEvent<SVGGElement>, port: FlowPort): void => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    store.select({ kind: 'port', id: port.id });
    dragActiveRef.current = true;
    setConnectFrom(port.id);
    setConnectPoint(toModel(e.clientX, e.clientY));
    setHoverPort(null);
    attachWindowDrag({
      onMove: (ev) => {
        setConnectPoint(toModel(ev.clientX, ev.clientY));
        const target = portAtClient(ev.clientX, ev.clientY, port.id);
        setHoverPort(target?.id ?? null);
      },
      onEnd: (ev) => {
        dragActiveRef.current = false;
        const target = portAtClient(ev.clientX, ev.clientY, port.id);
        if (target) store.addRelation(port.id, target.id);
        setConnectFrom(null);
        setConnectPoint(null);
        setHoverPort(null);
      },
    });
  };

  // ---------- 空白平移 / 点击 ----------
  const onRootPointerDown = (e: React.PointerEvent<SVGSVGElement>): void => {
    if (e.button !== 0 && e.button !== 1) return;
    e.preventDefault();
    const startClient = { x: e.clientX, y: e.clientY };
    const startView = { ...store.view };
    let moved = false;
    dragActiveRef.current = true;
    attachWindowDrag({
      onMove: (ev) => {
        const dx = ev.clientX - startClient.x;
        const dy = ev.clientY - startClient.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        store.setView({ zoom: startView.zoom, tx: startView.tx + dx, ty: startView.ty + dy });
      },
      onEnd: (ev) => {
        dragActiveRef.current = false;
        if (!moved && e.button === 0) handleBackgroundClick(ev.clientX, ev.clientY);
      },
    });
  };

  const onSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>): void => {
    const m = toModel(e.clientX, e.clientY);
    store.setCursorModel({ x: Math.round(m.x), y: Math.round(m.y) });
    if (dragActiveRef.current) return;
    const hits = edgesAtClient(e.clientX, e.clientY);
    const next = hits.length > 0 ? hits[0] : null;
    setHoverRel((prev) => (prev === next ? prev : next));
  };

  const zoomButton = (factor: number) => {
    const el = wrapRef.current;
    if (!el) return;
    zoomAtScreen(el.clientWidth / 2, el.clientHeight / 2, store.view.zoom * factor);
  };

  const { doc, view } = store;
  const summary = store.pathSummary();
  const connectSource = connectFrom ? doc.ports.find((p) => p.id === connectFrom) ?? null : null;

  const cursorStyle = hoverRel ? 'pointer' : 'default';

  return (
    <div className="canvas-wrap" ref={wrapRef}>
      <svg
        ref={svgRef}
        className="canvas-svg"
        style={{ cursor: cursorStyle }}
        onPointerDown={onRootPointerDown}
        onPointerMove={onSvgPointerMove}
        onDoubleClick={fitView}
        role="img"
        aria-label="流程图画布"
      >
        <defs>
          <marker id="fo-arrow-blue" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="2.1" markerHeight="2.1" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L10,5 L0,10 Z" fill="#1d4ed8" />
          </marker>
          <marker id="fo-arrow-orange" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="2.1" markerHeight="2.1" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L10,5 L0,10 Z" fill="#ea580c" />
          </marker>
          <marker id="fo-arrow-amber" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="2.1" markerHeight="2.1" orient="auto" markerUnits="userSpaceOnUse">
            <path d="M0,0 L10,5 L0,10 Z" fill="#d97706" />
          </marker>
          <pattern id="fo-grid-minor" width="1" height="1" patternUnits="userSpaceOnUse">
            <path d="M1 0 H0 V1" fill="none" stroke="#eef2f7" strokeWidth="0.07" />
          </pattern>
          <pattern id="fo-grid-major" width="10" height="10" patternUnits="userSpaceOnUse">
            <rect width="10" height="10" fill="url(#fo-grid-minor)" />
            <path d="M10 0 H0 V10" fill="none" stroke="#dbe3ee" strokeWidth="0.13" />
          </pattern>
        </defs>

        <g transform={`translate(${view.tx} ${view.ty}) scale(${view.zoom})`}>
          {/* 有限整数画布底板 */}
          <rect x={0} y={0} width={doc.width} height={doc.height} fill="#fbfdff" />
          <rect x={0} y={0} width={doc.width} height={doc.height} fill="url(#fo-grid-major)" />
          <rect
            x={0.1}
            y={0.1}
            width={doc.width - 0.2}
            height={doc.height - 0.2}
            fill="none"
            stroke="#94a3b8"
            strokeWidth={1.4}
            vectorEffect="non-scaling-stroke"
          />

          {/* 关系折线层（不接收指针，命中由屏幕容差算法处理） */}
          <g className="edge-layer" pointerEvents="none">
            {doc.relations.map((rel) => {
              const rt = store.runtimes[rel.id];
              const path = rt?.phase === 'confirmed' ? rt.path : undefined;
              if (!path) return null;
              const selected = store.selection?.kind === 'relation' && store.selection.id === rel.id;
              const stale = !!rt?.stale;
              const color = selected ? '#ea580c' : stale ? '#d97706' : '#1d4ed8';
              const marker = selected ? 'url(#fo-arrow-orange)' : stale ? 'url(#fo-arrow-amber)' : 'url(#fo-arrow-blue)';
              const pts = path.points.map((p) => `${p.x},${p.y}`).join(' ');
              return (
                <g key={rel.id}>
                  {selected && (
                    <polyline points={pts} fill="none" stroke="#ffffff" strokeWidth={6.5} vectorEffect="non-scaling-stroke" strokeLinecap="round" strokeLinejoin="round" opacity={0.85} />
                  )}
                  <polyline
                    points={pts}
                    fill="none"
                    stroke={color}
                    strokeWidth={selected ? 3.4 : 2.4}
                    vectorEffect="non-scaling-stroke"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={stale ? '7 5' : undefined}
                    opacity={stale ? 0.55 : 0.95}
                    markerEnd={marker}
                  />
                </g>
              );
            })}

            {/* 连线橡皮筋 */}
            {connectSource && connectPoint && (
              <line
                x1={connectSource.x}
                y1={connectSource.y}
                x2={connectPoint.x}
                y2={connectPoint.y}
                stroke="#16a34a"
                strokeWidth={2.4}
                vectorEffect="non-scaling-stroke"
                strokeDasharray="7 5"
                strokeLinecap="round"
              />
            )}
          </g>

          {/* 节点层 */}
          {doc.nodes.map((n) => {
            const selected = store.selection?.kind === 'node' && store.selection.id === n.id;
            const isDragging = draggingNode === n.id;
            const titleFit = fitNodeTitle(n.title, n.w, n.h);
            return (
              <g
                key={n.id}
                transform={`translate(${n.x} ${n.y})`}
                className="node-shape"
                onPointerDown={(e) => onNodePointerDown(e, n.id)}
                style={{ cursor: isDragging ? (blockedMove ? 'not-allowed' : 'grabbing') : 'grab' }}
              >
                <rect
                  width={n.w}
                  height={n.h}
                  rx={0.9}
                  ry={0.9}
                  fill={selected ? '#fff7ed' : '#ffffff'}
                  stroke={selected ? '#ea580c' : blockedMove && isDragging ? '#dc2626' : '#475569'}
                  strokeWidth={selected ? 2.4 : 1.6}
                  vectorEffect="non-scaling-stroke"
                />
                <text x={0.9} y={1.9} fontSize={1.35} fill="#94a3b8" pointerEvents="none" className="node-id-text">
                  {n.id}
                </text>
                <text
                  x={n.w / 2}
                  y={n.h / 2 + (titleFit.vertical ? 0 : 0.7)}
                  fontSize={titleFit.fontSize}
                  fill="#0f172a"
                  textAnchor="middle"
                  dominantBaseline="central"
                  pointerEvents="none"
                  transform={titleFit.vertical ? `rotate(-90 ${n.w / 2} ${n.h / 2})` : undefined}
                  stroke="#ffffff"
                  strokeWidth={titleHaloWidth(titleFit.fontSize)}
                  paintOrder="stroke"
                >
                  {n.title}
                </text>
              </g>
            );
          })}

          {/* 端口层 */}
          {doc.ports.map((p) => {
            const owner = doc.nodes.find((n) => n.id === p.nodeId);
            const validity = validatePort(p, owner, doc.nodes, doc.width, doc.height);
            const invalid = !validity.valid;
            const selected = store.selection?.kind === 'port' && store.selection.id === p.id;
            const isHoverTarget = hoverPort === p.id;
            const blockedRel = doc.relations.some(
              (r) =>
                (r.sourcePortId === p.id || r.targetPortId === p.id) &&
                store.runtimes[r.id]?.phase === 'blocked',
            );
            const accent = invalid || blockedRel ? '#dc2626' : selected ? '#ea580c' : '#0f172a';
            const dv = DIRS[p.dir];
            return (
              <g key={p.id} className="port-marker" onPointerDown={(e) => onPortPointerDown(e, p)} style={{ cursor: 'crosshair' }}>
                <circle cx={p.x} cy={p.y} r={13 / view.zoom} fill="transparent" pointerEvents="all" />
                <line
                  x1={p.x}
                  y1={p.y}
                  x2={p.x + dv.dx * 1.15}
                  y2={p.y + dv.dy * 1.15}
                  stroke={accent}
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                  strokeLinecap="round"
                  pointerEvents="none"
                />
                <circle
                  cx={p.x}
                  cy={p.y}
                  r={0.62}
                  fill={invalid || blockedRel ? '#fee2e2' : '#ffffff'}
                  stroke={accent}
                  strokeWidth={1.7}
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
                {isHoverTarget && (
                  <circle cx={p.x} cy={p.y} r={1.5} fill="none" stroke="#16a34a" strokeWidth={2.2} vectorEffect="non-scaling-stroke" pointerEvents="none" />
                )}
                {selected && !isHoverTarget && (
                  <circle cx={p.x} cy={p.y} r={1.15} fill="none" stroke="#ea580c" strokeWidth={1.8} vectorEffect="non-scaling-stroke" pointerEvents="none" />
                )}
                <title>{`${p.id}（${owner?.title ?? p.nodeId}）朝${dv.label}出线${invalid ? `；无效：${validity.reason}` : ''}`}</title>
              </g>
            );
          })}

          {/* 标签/徽标覆盖层（最上层，保证可见） */}
          <g className="label-layer" pointerEvents="none">
            {doc.relations.map((rel) => {
              const rt = store.runtimes[rel.id];
              const selected = store.selection?.kind === 'relation' && store.selection.id === rel.id;
              const hovered = hoverRel === rel.id;
              if (rt?.phase === 'blocked') {
                const s = doc.ports.find((p) => p.id === rel.sourcePortId);
                const t = doc.ports.find((p) => p.id === rel.targetPortId);
                if (!s || !t) return null;
                const mid = { x: (s.x + t.x) / 2, y: (s.y + t.y) / 2 };
                return <Chip key={`chip-${rel.id}`} at={mid} text={`阻断 ${rel.id}`} tone="red" title={rt.reason ?? '无解'} />;
              }
              const path = rt?.phase === 'confirmed' ? rt.path : undefined;
              if (!path) return null;
              const stale = !!rt.stale;
              if (!selected && !hovered && !stale) return null;
              const mid = polylineMidpoint(path.points);
              const text = stale
                ? '待重算'
                : selected
                  ? `${rel.id} · 代价${path.cost} · 长${path.length} · 转${path.turns}`
                  : rel.id;
              return <Chip key={`chip-${rel.id}`} at={mid} text={text} tone={stale ? 'amber' : selected ? 'orange' : 'blue'} title={stale ? '文档已变化，路径正在重新求解' : `关系 ${rel.id}`} />;
            })}
          </g>
        </g>
      </svg>

      {/* 左上操作提示 */}
      <div className="canvas-hint">
        <span><b>拖框</b> 移动节点（连线自动绕障）</span>
        <span><b>拖端口</b> 到另一端口建立有向关系</span>
        <span><b>点折线</b> 按容差选中，同点多线再点轮选</span>
        <span><b>滚轮</b> 缩放 · <b>拖空白</b> 平移 · <b>双击</b> 适应</span>
      </div>

      {/* 版本状态横幅 */}
      {summary.total > 0 && (summary.blocked > 0 || summary.solving > 0 || summary.stale > 0) && (
        <div className={`canvas-banner ${summary.blocked > 0 ? 'is-error' : 'is-warn'}`}>
          {summary.blocked > 0 && <span>⛔ {summary.blocked} 条关系阻断（保留关系，不画穿框线）</span>}
          {(summary.solving > 0 || summary.stale > 0) && (
            <span>↻ {summary.solving + summary.stale} 条路径待重算/求解中，完成前禁止导出</span>
          )}
        </div>
      )}

      {/* 空工程提示 */}
      {doc.nodes.length === 0 && (
        <div className="canvas-empty">
          <p>画布还是空的</p>
          <button className="btn primary" onClick={() => store.addNode()}>＋ 添加第一个矩形节点</button>
          <p className="muted">或点击顶部「载入示例」查看双框三挡板基准图</p>
        </div>
      )}

      {/* 右下缩放控制 */}
      <div className="zoom-controls">
        <button className="zoom-btn" onClick={() => zoomButton(1 / 1.2)} title="缩小">−</button>
        <button
          className="zoom-label"
          title="恢复 100% 并以视图中心缩放"
          onClick={() => {
            const el = wrapRef.current;
            if (el) zoomAtScreen(el.clientWidth / 2, el.clientHeight / 2, 1);
          }}
        >
          {Math.round(view.zoom * 100)}%
        </button>
        <button className="zoom-btn" onClick={() => zoomButton(1.2)} title="放大">＋</button>
        <button className="zoom-btn" onClick={fitView} title="适应画布（双击空白）">⤢</button>
      </div>
    </div>
  );
}

function Chip({ at, text, tone, title }: { at: Pt; text: string; tone: 'red' | 'amber' | 'orange' | 'blue'; title?: string }) {
  const fontSize = text.length > 8 ? 1.5 : 1.7;
  const width = text.length * fontSize * 0.92 + 1.6;
  const height = fontSize * 1.75;
  const palette = {
    red: { fill: '#fef2f2', stroke: '#dc2626', text: '#b91c1c' },
    amber: { fill: '#fffbeb', stroke: '#d97706', text: '#92400e' },
    orange: { fill: '#fff7ed', stroke: '#ea580c', text: '#9a3412' },
    blue: { fill: '#eff6ff', stroke: '#1d4ed8', text: '#1e40af' },
  }[tone];
  return (
    <g transform={`translate(${at.x} ${at.y})`}>
      <title>{title}</title>
      <rect
        x={-width / 2}
        y={-height / 2}
        width={width}
        height={height}
        rx={0.5}
        ry={0.5}
        fill={palette.fill}
        stroke={palette.stroke}
        strokeWidth={0.22}
      />
      <text x={0} y={0.05} fontSize={fontSize} fill={palette.text} textAnchor="middle" dominantBaseline="central">
        {text}
      </text>
    </g>
  );
}
