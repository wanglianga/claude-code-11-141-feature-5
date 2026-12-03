import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';

export type AppMode = 'edit' | 'execute';

export default function Toolbar({
  store,
  mode,
  onModeChange,
}: {
  store: ProjectStore;
  mode: AppMode;
  onModeChange: (mode: AppMode) => void;
}) {
  useStore(store);
  const canUndo = store.past.length > 0;
  const canRedo = store.future.length > 0;

  return (
    <header className="toolbar">
      <div className="brand">
        <span className="brand-mark">◆</span>
        <span className="brand-text">流程图编排台</span>
        <span className="brand-sub">TypeScript 几何内核 · React 面板 · SVG · IndexedDB</span>
      </div>

      <div className="mode-switch" role="tablist" aria-label="工作模式">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'edit'}
          className={`mode-tab ${mode === 'edit' ? 'active' : ''}`}
          onClick={() => onModeChange('edit')}
          title="绘制节点、端口与有向关系，求解避让路径"
        >
          ✎ 流程图编辑
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'execute'}
          className={`mode-tab ${mode === 'execute' ? 'active' : ''}`}
          onClick={() => onModeChange('execute')}
          title="给基础节点赋入口/出口/任务耗时/分叉汇合，按真实依赖单步执行"
        >
          ▶ 教学执行
        </button>
      </div>

      {mode === 'edit' && (
        <>
          <div className="toolbar-group" role="group" aria-label="历史">
            <button className="btn ghost" onClick={() => store.undo()} disabled={!canUndo} title="撤销（Ctrl+Z）">
              ↶ 撤销
            </button>
            <button className="btn ghost" onClick={() => store.redo()} disabled={!canRedo} title="重做（Ctrl+Shift+Z）">
              ↷ 重做
            </button>
          </div>

          <div className="toolbar-group" role="group" aria-label="工程操作">
            <button className="btn primary" onClick={() => store.addNode()} title="添加带稳定编号与标题的矩形节点">
              ＋ 矩形节点
            </button>
            <button className="btn" onClick={() => void store.saveNow()} title="保存工程到浏览器 IndexedDB（Ctrl+S）">
              💾 保存工程
            </button>
            <button className="btn accent" onClick={() => store.exportSvg()} title="仅导出当前版本全部已确认路径与箭头的 SVG">
              ⬇ 导出 SVG
            </button>
          </div>
        </>
      )}

      <div className="toolbar-spacer" />
      <SaveState store={store} />
    </header>
  );
}

function SaveState({ store }: { store: ProjectStore }) {
  const { saveStatus, lastSavedAt } = store;
  let text = '自动保存已开启';
  let cls = 'save-state';
  if (saveStatus === 'saving') {
    text = '保存中…';
    cls += ' saving';
  } else if (saveStatus === 'saved' && lastSavedAt) {
    const d = new Date(lastSavedAt);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    text = `已保存 ${hh}:${mm}:${ss}`;
    cls += ' saved';
  } else if (saveStatus === 'error') {
    text = '保存失败';
    cls += ' error';
  }
  return <span className={cls}>{text}</span>;
}
