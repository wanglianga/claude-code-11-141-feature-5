// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import 'fake-indexeddb/auto';
import App from './App';
import { ProjectStore } from './state/store';
import { docGeometryKey } from './state/docUtils';

/**
 * jsdom 全链路冒烟：真实 React 挂载 App → IndexedDB 初始化种子 → PathEngine
 * 求解 → SVG 中出现确认折线与箭头；点击“添加节点”后等新版本重算确认；
 * 再点击“导出 SVG”走通构建 + 下载桩。
 */

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  const mountedRoot = root;
  if (mountedRoot && container) {
    await act(async () => {
      mountedRoot.unmount();
    });
  }
  container?.remove();
  root = null;
  container = null;
  vi.restoreAllMocks();
});

describe('App 浏览器挂载冒烟（jsdom）', () => {
  it('挂载、求解渲染、添加节点重算与导出闭环', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const globalWithRO = globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub };
    globalWithRO.ResizeObserver = ResizeObserverStub;
    URL.createObjectURL = vi.fn(() => 'blob:mock-url');
    URL.revokeObjectURL = vi.fn();
    HTMLAnchorElement.prototype.click = vi.fn() as unknown as () => void;

    const store = new ProjectStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<App store={store} />);
    });

    expect(container.textContent).toContain('流程图编排台');

    // 等待引擎把种子关系求解并渲染出折线
    await vi.waitFor(
      () => {
        const polylines = container!.querySelectorAll('.edge-layer polyline');
        expect(polylines.length).toBeGreaterThanOrEqual(1);
        expect(store.runtimes['r1']?.phase).toBe('confirmed');
      },
      { timeout: 8000, interval: 50 },
    );
    expect(container.querySelector('#fo-arrow-blue')).not.toBeNull();
    expect(container.textContent).toContain('已确认');

    // 添加节点（会改变几何版本，引擎需重算）
    const nodeGroupsBefore = container.querySelectorAll('.node-shape').length;
    expect(nodeGroupsBefore).toBe(5);
    const addBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('矩形节点'),
    )!;
    await act(async () => {
      addBtn.click();
    });
    expect(container.querySelectorAll('.node-shape').length).toBe(6);

    // 等待新版本路径重新确认（导出闸门要求 settledKey === 当前指纹）
    await vi.waitFor(
      () => {
        const rt = store.runtimes['r1'];
        expect(rt?.phase).toBe('confirmed');
        expect(rt?.stale).toBe(false);
        expect(rt?.settledKey).toBe(docGeometryKey(store.doc));
      },
      { timeout: 8000, interval: 50 },
    );

    // 导出 SVG：当前版本已全部确认 → 构建并触发下载
    const exportBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('导出 SVG'),
    )!;
    await act(async () => {
      exportBtn.click();
    });
    await vi.waitFor(
      () => {
        expect(URL.createObjectURL).toHaveBeenCalled();
      },
      { timeout: 3000 },
    );
    expect(container.textContent).toContain('已导出 SVG');
    expect(container.textContent).toContain('1 条当前版本确认路径');
  }, 25000);
});
