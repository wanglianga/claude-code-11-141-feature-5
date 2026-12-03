import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';

/** 关系清单：与画布/导出共享同一份文档与路径运行时版本 */
export default function RelationList({ store }: { store: ProjectStore }) {
  useStore(store);
  const { doc } = store;

  if (doc.relations.length === 0) {
    return (
      <div className="panel-body">
        <p className="hint">
          还没有关系。在画布上从一个端口按住拖到另一个端口，即可建立有向关系；
          也可先选中节点，在「属性」页添加端口。
        </p>
      </div>
    );
  }

  return (
    <div className="panel-body relation-list">
      <p className="hint">共 {doc.relations.length} 条有向关系，按稳定编号排序。点击行在画布中选中并高亮；同一位置多条折线可在画布上反复点击轮选。</p>
      <ul>
        {doc.relations.map((rel) => {
          const source = doc.ports.find((p) => p.id === rel.sourcePortId);
          const target = doc.ports.find((p) => p.id === rel.targetPortId);
          const sourceNode = source ? doc.nodes.find((n) => n.id === source.nodeId) : undefined;
          const targetNode = target ? doc.nodes.find((n) => n.id === target.nodeId) : undefined;
          const rt = store.runtimes[rel.id];
          const selected = store.selection?.kind === 'relation' && store.selection.id === rel.id;
          const path = rt?.phase === 'confirmed' ? rt.path : undefined;
          return (
            <li key={rel.id} className={`relation-row ${selected ? 'selected' : ''}`}>
              <button
                className="relation-main"
                onClick={() => store.select({ kind: 'relation', id: rel.id })}
                title={rt?.phase === 'blocked' ? rt.reason : `关系 ${rel.id}`}
              >
                <span className="rel-id">{rel.id}</span>
                <span className="rel-flow">
                  <span className="rel-end">{sourceNode?.title ?? source?.id ?? '?'}</span>
                  <span className="rel-arrow">→</span>
                  <span className="rel-end">{targetNode?.title ?? target?.id ?? '?'}</span>
                </span>
                <span className="rel-status">
                  {rt?.phase === 'blocked' ? (
                    <span className="badge err" title={rt.reason}>阻断</span>
                  ) : path ? (
                    rt.stale ? (
                      <span className="badge warn">待重算</span>
                    ) : (
                      <span className="badge ok" title={`长度 ${path.length}，转向 ${path.turns}，罚值 ${doc.turnPenalty}`}>
                        {path.cost} 代价
                      </span>
                    )
                  ) : (
                    <span className="badge muted">求解中</span>
                  )}
                </span>
              </button>
              <button
                className="relation-delete"
                title={`删除关系 ${rel.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  store.select({ kind: 'relation', id: rel.id });
                  store.deleteSelection();
                }}
              >
                🗑
              </button>
              {rt?.phase === 'blocked' && (
                <div className="relation-reason">{rt.reason}</div>
              )}
              {path && !rt?.stale && (
                <div className="relation-meta">
                  长 {path.length} · 转 {path.turns} · {rt.metrics?.algorithm === 'visibility' ? '压缩图' : '整格'}
                  {rt.metrics ? ` · 展开 ${rt.metrics.statesExpanded} 状态` : ''}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <p className="hint">删除节点/端口会在同一笔撤销中移除其端口与关系，不会留下悬空关系。</p>
    </div>
  );
}
