import { useSyncExternalStore } from 'react';
import { ProjectStore } from './store';

/** 订阅 store 的 tick：任何状态变化都会触发重渲染；组件直接读取 store 字段 */
export function useStore(store: ProjectStore): ProjectStore {
  useSyncExternalStore(store.subscribe, () => store.tick);
  return store;
}
