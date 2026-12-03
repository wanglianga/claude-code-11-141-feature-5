import { useEffect, useState } from 'react';
import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';
import Inspector from './Inspector';
import RelationList from './RelationList';
import BenchmarkPanel from './BenchmarkPanel';
import HelpPanel from './HelpPanel';

type Tab = 'inspect' | 'relations' | 'bench' | 'help';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'inspect', label: '属性' },
  { id: 'relations', label: '关系清单' },
  { id: 'bench', label: '算法基准' },
  { id: 'help', label: '帮助/验证' },
];

export default function RightPanel({ store }: { store: ProjectStore }) {
  useStore(store);
  const [tab, setTab] = useState<Tab>('inspect');
  const selectionKind = store.selection?.kind ?? null;

  // 在画布/清单中选中关系时自动切到关系页；选中节点/端口切到属性页
  useEffect(() => {
    if (selectionKind === 'relation') setTab('relations');
    else if (selectionKind === 'node' || selectionKind === 'port') setTab('inspect');
  }, [selectionKind]);

  const relationCount = store.doc.relations.length;

  return (
    <aside className="panel panel-right">
      <nav className="tab-bar" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={`tab-btn ${tab === t.id ? 'active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.id === 'relations' && relationCount > 0 && <span className="tab-count">{relationCount}</span>}
          </button>
        ))}
      </nav>
      <div className="tab-content">
        {tab === 'inspect' && <Inspector store={store} />}
        {tab === 'relations' && <RelationList store={store} />}
        {tab === 'bench' && <BenchmarkPanel store={store} />}
        {tab === 'help' && <HelpPanel />}
      </div>
    </aside>
  );
}
