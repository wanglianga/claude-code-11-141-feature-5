/**
 * 执行会话本地持久化：只保存执行会话（共享时钟游标、工位池、各运行冻结状态、
 * 事件轨迹）与当前执行稿配置。刷新后从绝对 endAt + clock 恢复剩余耗时，
 * 绝不按页面经过的真实秒数偷跑；恢复后一律处于暂停态。
 *
 * localStorage 不可用（如部分测试环境）时退化为内存存储。
 */
import { ExecutionDraftConfig, SessionState } from './types';

const KEY = 'flow-orchestrator-exec-session-v1';

export interface PersistedExecSession {
  savedAt: number;
  config: ExecutionDraftConfig;
  session: SessionState;
}

const memoryStore = new Map<string, string>();

function getStorage(): Storage | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* 隐私模式/沙箱：退回内存 */
  }
  return null;
}

export function saveExecSession(config: ExecutionDraftConfig, session: SessionState): void {
  try {
    const payload = JSON.stringify({ savedAt: Date.now(), config, session } satisfies PersistedExecSession);
    const ls = getStorage();
    if (ls) ls.setItem(KEY, payload);
    else memoryStore.set(KEY, payload);
  } catch {
    /* 配额或序列化失败不影响模拟本身 */
  }
}

export function loadExecSession(): PersistedExecSession | null {
  try {
    const ls = getStorage();
    const raw = ls ? ls.getItem(KEY) : memoryStore.get(KEY) ?? null;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedExecSession>;
    if (!parsed || typeof parsed !== 'object' || !parsed.session || !Array.isArray(parsed.session.runs)) {
      return null;
    }
    const session = parsed.session as SessionState;
    if (typeof session.clock !== 'number' || !Array.isArray(session.events) || !Array.isArray(session.stations)) {
      return null;
    }
    return {
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
      config: (parsed.config ?? { capacity: session.capacity, strategy: 'critical', annotations: {} }) as ExecutionDraftConfig,
      session,
    };
  } catch {
    return null;
  }
}

export function clearExecSession(): void {
  try {
    const ls = getStorage();
    if (ls) ls.removeItem(KEY);
    memoryStore.delete(KEY);
  } catch {
    /* ignore */
  }
}
