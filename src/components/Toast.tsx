import { ProjectStore } from '../state/store';
import { useStore } from '../state/useStore';

export default function Toast({ store }: { store: ProjectStore }) {
  useStore(store);
  const notice = store.notice;
  if (!notice) return null;
  return (
    <div className={`toast toast-${notice.tone}`} role="status" onClick={() => store.dismissNotice()}>
      <span>{notice.text}</span>
      <button className="toast-close" aria-label="关闭通知">×</button>
    </div>
  );
}
