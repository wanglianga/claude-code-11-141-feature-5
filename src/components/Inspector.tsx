import { DIRS } from '../types';
import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';
import { NumberCommit, TextCommit } from './fields';

const EDGE_BUTTONS: Array<{ edge: 'E' | 'S' | 'W' | 'N'; label: string; dirIndex: 0 | 1 | 2 | 3 }> = [
  { edge: 'E', label: '右边 →', dirIndex: 0 },
  { edge: 'S', label: '下边 ↓', dirIndex: 1 },
  { edge: 'W', label: '左边 ←', dirIndex: 2 },
  { edge: 'N', label: '上边 ↑', dirIndex: 3 },
];

export default function Inspector({ store }: { store: ProjectStore }) {
  useStore(store);
  const sel = store.selection;

  if (!sel) {
    return (
      <div className="inspector-empty">
        <p>未选中任何对象</p>
        <p className="hint">
          点击节点编辑标题/尺寸并放置端口；点击端口可沿边调整；点击折线或在「关系」页选择关系查看求解代价。
        </p>
      </div>
    );
  }
  if (sel.kind === 'node') return <NodeInspector store={store} nodeId={sel.id} />;
  if (sel.kind === 'port') return <PortInspector store={store} portId={sel.id} />;
  return <RelationInspector store={store} relationId={sel.id} />;
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <h3 className="inspect-heading">{children}</h3>;
}

function NodeInspector({ store, nodeId }: { store: ProjectStore; nodeId: string }) {
  const node = store.doc.nodes.find((n) => n.id === nodeId);
  if (!node) return <Missing kind="节点" id={nodeId} />;
  const ports = store.doc.ports.filter((p) => p.nodeId === nodeId);
  return (
    <div className="inspector-body">
      <SectionLabel>矩形节点 <code>{node.id}</code></SectionLabel>
      <label className="field-label">标题</label>
      <TextCommit key={`title-${node.id}-${node.title}`} value={node.title} onCommit={(v) => store.commitNodePatch(node.id, { title: v })} />

      <div className="row-2">
        <div>
          <label className="field-label">X</label>
          <NumberCommit key={`x-${node.id}-${node.x}`} value={node.x} min={0} onCommit={(v) => store.commitNodePatch(node.id, { x: v })} />
        </div>
        <div>
          <label className="field-label">Y</label>
          <NumberCommit key={`y-${node.id}-${node.y}`} value={node.y} min={0} onCommit={(v) => store.commitNodePatch(node.id, { y: v })} />
        </div>
      </div>
      <div className="row-2">
        <div>
          <label className="field-label">宽 W（≥2）</label>
          <NumberCommit key={`w-${node.id}-${node.w}`} value={node.w} min={2} max={4000} onCommit={(v) => store.commitNodePatch(node.id, { w: v })} />
        </div>
        <div>
          <label className="field-label">高 H（≥2）</label>
          <NumberCommit key={`h-${node.id}-${node.h}`} value={node.h} min={2} max={4000} onCommit={(v) => store.commitNodePatch(node.id, { h: v })} />
        </div>
      </div>

      <SectionLabel>在边上放置端口</SectionLabel>
      <div className="edge-btn-grid">
        {EDGE_BUTTONS.map((b) => (
          <button key={b.edge} className="btn small" onClick={() => store.addPort(node.id, b.edge)} title={`在${DIRS[b.dirIndex].label}边内部整数点放置端口，朝外${DIRS[b.dirIndex].name}`}>
            {b.label}
          </button>
        ))}
      </div>
      <p className="hint">端口位置取该边中点附近首个空闲整数点；端口先沿声明方向走一格形成固定出线短段。</p>

      <SectionLabel>该节点端口（{ports.length}）</SectionLabel>
      {ports.length === 0 && <p className="hint">尚无端口。</p>}
      <ul className="port-list">
        {ports.map((p) => (
          <li key={p.id}>
            <button className="link-row" onClick={() => store.select({ kind: 'port', id: p.id })}>
              <code>{p.id}</code>
              <span>{DIRS[p.dir].name} · ({p.x},{p.y})</span>
            </button>
          </li>
        ))}
      </ul>

      <button className="btn danger block" onClick={() => store.deleteSelection()}>
        删除节点（端口与关系同笔撤销）
      </button>
    </div>
  );
}

function PortInspector({ store, portId }: { store: ProjectStore; portId: string }) {
  const port = store.doc.ports.find((p) => p.id === portId);
  if (!port) return <Missing kind="端口" id={portId} />;
  const node = store.doc.nodes.find((n) => n.id === port.nodeId);
  const dir = DIRS[port.dir];
  // 沿边可变坐标
  const along = port.dir === 0 || port.dir === 2 ? port.y : port.x;
  const alongMin = port.dir === 0 || port.dir === 2 ? node!.y + 1 : node!.x + 1;
  const alongMax = port.dir === 0 || port.dir === 2 ? node!.y + node!.h - 1 : node!.x + node!.w - 1;
  return (
    <div className="inspector-body">
      <SectionLabel>端口 <code>{port.id}</code></SectionLabel>
      <dl className="kv">
        <dt>所属节点</dt>
        <dd>
          <button className="link-inline" onClick={() => store.select({ kind: 'node', id: port.nodeId })}>
            {node ? `${node.id}「${node.title}」` : port.nodeId}
          </button>
        </dd>
        <dt>所在边 / 朝向</dt>
        <dd>{dir.label}边 · 朝外 {dir.name}（{dir.dx > 0 ? `+x` : dir.dx < 0 ? `-x` : dir.dy > 0 ? `+y` : `-y`}）</dd>
        <dt>端口整数点</dt>
        <dd className="mono">({port.x}, {port.y})</dd>
        <dt>固定短段外端 Q</dt>
        <dd className="mono">({port.x + dir.dx}, {port.y + dir.dy})</dd>
      </dl>

      <label className="field-label">沿边位置（内部整数点 {alongMin}–{alongMax}）</label>
      <NumberCommit
        key={`along-${port.id}-${along}`}
        value={along}
        min={alongMin}
        max={alongMax}
        onCommit={(v) => {
          if (port.dir === 0 || port.dir === 2) store.commitPortPosition(port.id, port.x, v);
          else store.commitPortPosition(port.id, v, port.y);
        }}
      />
      <p className="hint">也可以在画布上直接从该端口拖出连线；删除端口会同时删除引用它的关系（同一撤销步）。</p>
      <button className="btn danger block" onClick={() => store.deleteSelection()}>
        删除端口及其关系
      </button>
    </div>
  );
}

function RelationInspector({ store, relationId }: { store: ProjectStore; relationId: string }) {
  const rel = store.doc.relations.find((r) => r.id === relationId);
  if (!rel) return <Missing kind="关系" id={relationId} />;
  const source = store.doc.ports.find((p) => p.id === rel.sourcePortId);
  const target = store.doc.ports.find((p) => p.id === rel.targetPortId);
  const sourceNode = source ? store.doc.nodes.find((n) => n.id === source.nodeId) : undefined;
  const targetNode = target ? store.doc.nodes.find((n) => n.id === target.nodeId) : undefined;
  const rt = store.runtimes[rel.id];
  const path = rt?.phase === 'confirmed' ? rt.path : undefined;

  return (
    <div className="inspector-body">
      <SectionLabel>有向关系 <code>{rel.id}</code></SectionLabel>
      <dl className="kv">
        <dt>起点端口</dt>
        <dd>
          {source ? (
            <button className="link-inline" onClick={() => store.select({ kind: 'port', id: source.id })}>
              {source.id} ← {sourceNode?.title ?? source.nodeId}
            </button>
          ) : (
            <span className="err-text">缺失</span>
          )}
        </dd>
        <dt>终点端口</dt>
        <dd>
          {target ? (
            <button className="link-inline" onClick={() => store.select({ kind: 'port', id: target.id })}>
              {target.id} → {targetNode?.title ?? target.nodeId}
            </button>
          ) : (
            <span className="err-text">缺失</span>
          )}
        </dd>
        <dt>罚值 P</dt>
        <dd>{store.doc.turnPenalty}</dd>
      </dl>

      <SectionLabel>求解状态（绑定输入版本）</SectionLabel>
      {!rt || rt.phase === 'solving' ? (
        <p className="status-line warn">↻ 正在按当前版本求解…</p>
      ) : rt.phase === 'blocked' ? (
        <div className="blocked-box">
          <b>⛔ 路径无解 / 端口封闭</b>
          <p>{rt.reason}</p>
          <p className="hint">关系已保留；画布不绘制穿框兜底线。调整挡板或端口后会自动重算。</p>
        </div>
      ) : path ? (
        <div className="path-stats">
          <div><span>最优代价</span><b>{path.cost}</b></div>
          <div><span>曼哈顿长度</span><b>{path.length}</b></div>
          <div><span>转向次数</span><b>{path.turns}</b></div>
          <div><span>求解算法</span><b>{rt.metrics?.algorithm === 'visibility' ? '压缩可见图' : '整格参考'}</b></div>
          {rt.metrics && (
            <details className="metrics-details">
              <summary>搜索工作量</summary>
              <ul className="metrics-list">
                <li>图顶点 {rt.metrics.graphVertices ?? '—'} · 压缩段 {rt.metrics.graphEdges ?? '—'} · 网格点 {rt.metrics.gridCells ?? '—'}</li>
                <li>展开状态 {rt.metrics.statesExpanded} · 松弛 {rt.metrics.relaxations} · 入堆 {rt.metrics.pushes}</li>
                <li>图准备 {rt.metrics.buildMs.toFixed(2)} ms · 搜索 {rt.metrics.searchMs.toFixed(2)} ms</li>
              </ul>
            </details>
          )}
          {rt.stale && <p className="status-line warn">旧路径已落后于当前文档，正在重算（画布显示旧线+待重算）。</p>}
        </div>
      ) : (
        <p className="hint">等待求解…</p>
      )}

      <button className="btn danger block" onClick={() => store.deleteSelection()}>
        删除关系 {rel.id}
      </button>
    </div>
  );
}

function Missing({ kind, id }: { kind: string; id: string }) {
  return (
    <div className="inspector-empty">
      <p>{kind} <code>{id}</code> 已不存在（可能已被级联删除或撤销）。</p>
    </div>
  );
}
