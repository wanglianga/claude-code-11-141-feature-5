import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';
import { NumberCommit, TextCommit } from './fields';

const PENALTY_PRESETS = [0, 1, 3, 8, 20];

export default function LeftPanel({ store }: { store: ProjectStore }) {
  useStore(store);
  const { doc } = store;

  return (
    <aside className="panel panel-left">
      <section className="panel-section">
        <h2 className="panel-title">工程</h2>
        <label className="field-label" htmlFor="proj-name">工程名称</label>
        <TextCommit
          key={doc.name}
          value={doc.name}
          ariaLabel="工程名称"
          onCommit={(v) => store.renameProject(v)}
        />
        <div className="row-2">
          <div>
            <label className="field-label">画布宽 W（格）</label>
            <NumberCommit
              key={`w-${doc.width}`}
              value={doc.width}
              min={20}
              max={4000}
              ariaLabel="画布宽度"
              onCommit={(v) => store.setCanvasSize(v, doc.height)}
            />
          </div>
          <div>
            <label className="field-label">画布高 H（格）</label>
            <NumberCommit
              key={`h-${doc.height}`}
              value={doc.height}
              min={20}
              max={4000}
              ariaLabel="画布高度"
              onCommit={(v) => store.setCanvasSize(doc.width, v)}
            />
          </div>
        </div>
        <p className="hint">画布是有限整数网格 [0,W]×[0,H]；缩放只改变显示，不改模型坐标与最优代价。</p>
      </section>

      <section className="panel-section">
        <h2 className="panel-title">转向罚值 P</h2>
        <div className="penalty-row">
          <NumberCommit
            key={`p-${doc.turnPenalty}`}
            value={doc.turnPenalty}
            min={0}
            max={100000}
            ariaLabel="转向罚值"
            onCommit={(v) => store.setPenalty(v)}
          />
          <span className="unit">每转向附加代价</span>
        </div>
        <div className="preset-row">
          {PENALTY_PRESETS.map((p) => (
            <button
              key={p}
              className={`chip-btn ${doc.turnPenalty === p ? 'active' : ''}`}
              onClick={() => store.setPenalty(p)}
              title={`罚值 ${p}`}
            >
              P={p}
            </button>
          ))}
        </div>
        <p className="hint">
          路径目标 = 总曼哈顿长度 + P × 转向次数（含两端固定短段处的转向）。P 越大越偏向少折点。
        </p>
      </section>

      <section className="panel-section">
        <h2 className="panel-title">元素</h2>
        <button className="btn primary block" onClick={() => store.addNode()}>
          ＋ 添加矩形节点（稳定编号 + 标题）
        </button>
        <p className="hint">
          选中节点后，在右侧「属性」页可向其四条边放置端口、编辑标题与坐标尺寸；
          从端口拖到另一端口即可建立有向关系。
        </p>
      </section>

      <section className="panel-section">
        <h2 className="panel-title">本地工程数据</h2>
        <button
          className="btn block"
          onClick={() => {
            if (window.confirm('载入“双框三挡板”示例将替换当前工程（可先导出/保存），继续？')) {
              store.loadSeed();
            }
          }}
        >
          载入双框三挡板示例
        </button>
        <button
          className="btn block"
          onClick={() => {
            if (window.confirm('新建空白工程将清空当前画布（当前内容已自动保存到 IndexedDB，可刷新恢复最近保存版本）。继续？')) {
              store.newDocument();
            }
          }}
        >
          新建空白工程
        </button>
        <button className="btn block" onClick={() => void store.saveNow()}>
          立即保存到 IndexedDB
        </button>
        <p className="hint">
          工程自动防抖保存；刷新页面后从 IndexedDB 重读节点与端口并重新求路，不依赖任何附带路径。
        </p>
      </section>

      <section className="panel-section">
        <h2 className="panel-title">验证速查</h2>
        <ul className="checklist">
          <li>紧贴障碍走线（外邻一格线）</li>
          <li>改 P 观察长度/转向权衡</li>
          <li>上/左负向出线正常绕障</li>
          <li>短段被挡 → 端口封闭、关系阻断</li>
          <li>连拖挡板后 Ctrl+Z 逐次撤销</li>
          <li>刷新页面恢复并重新求路</li>
        </ul>
      </section>
    </aside>
  );
}
