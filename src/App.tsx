import { useEffect, useRef, useState } from 'react';
import { ProjectStore } from './state/store';
import { PathEngine } from './state/pathEngine';
import { useStore } from './state/useStore';
import { ExecutionController } from './execution/ExecutionController';
import Toolbar, { AppMode } from './components/Toolbar';
import LeftPanel from './components/LeftPanel';
import RightPanel from './components/RightPanel';
import Canvas from './components/Canvas';
import StatusBar from './components/StatusBar';
import Toast from './components/Toast';
import ExecutionStudio from './components/execution/ExecutionStudio';

export default function App({ store: injectedStore }: { store?: ProjectStore } = {}) {
  const storeRef = useRef<ProjectStore | null>(null);
  if (!storeRef.current) storeRef.current = injectedStore ?? new ProjectStore();
  const store = useStore(storeRef.current);

  const execRef = useRef<ExecutionController | null>(null);
  if (!execRef.current) execRef.current = new ExecutionController(storeRef.current);
  const exec = execRef.current;

  const [mode, setMode] = useState<AppMode>('edit');
  const engineRef = useRef<PathEngine | null>(null);

  // 初始化 IndexedDB 工程，随后启动版本化路径引擎
  useEffect(() => {
    let cancelled = false;
    let engine: PathEngine | null = null;
    void store.init().then(() => {
      if (cancelled) return;
      engine = new PathEngine(store);
      engineRef.current = engine;
      engine.start();
    });
    return () => {
      cancelled = true;
      engine?.dispose();
      engineRef.current = null;
    };
  }, [store]);

  // 卸载时释放执行控制器（定时器/持久化/监听）
  useEffect(() => {
    const controller = execRef.current;
    return () => controller?.dispose();
  }, []);

  // 文档修订后防抖自动保存（路径回填不改变 revision，不会触发保存循环）
  useEffect(() => {
    if (!store.loaded) return;
    const timer = setTimeout(() => {
      void store.saveNow();
    }, 800);
    return () => clearTimeout(timer);
  }, [store.revision, store.loaded, store]);

  // 全局快捷键
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) store.redo();
        else store.undo();
      } else if (mod && key === 'y') {
        e.preventDefault();
        store.redo();
      } else if (mod && key === 's') {
        e.preventDefault();
        void store.saveNow();
      } else if (!typing && (e.key === 'Delete' || e.key === 'Backspace')) {
        e.preventDefault();
        store.deleteSelection();
      } else if (!typing && e.key === 'Escape') {
        store.select(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [store]);

  return (
    <div className="app">
      <Toolbar store={store} mode={mode} onModeChange={setMode} />
      {mode === 'edit' ? (
        <div className="app-body">
          <LeftPanel store={store} />
          <main className="canvas-main">
            <Canvas store={store} />
            <StatusBar store={store} />
          </main>
          <RightPanel store={store} />
        </div>
      ) : (
        <ExecutionStudio store={store} exec={exec} />
      )}
      <Toast store={store} />
    </div>
  );
}
