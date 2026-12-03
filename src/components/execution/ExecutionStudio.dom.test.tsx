// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import 'fake-indexeddb/auto';
import App from '../../App';
import { ProjectStore } from '../../state/store';

/**
 * 教学执行工作室 jsdom 全链路：
 * 顶栏切到「教学执行」→ 初始非法稿提示 → 载入 B/D/A→C 示例 →
 * 关键链策略跑完得 t=12 → 第二次运行查看汇合缺分支 → 同刻取消（完成优先）→
 * 回放复核一致 → 重置后切 FIFO 跑完得 t=15。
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

describe('教学执行工作室（jsdom 端到端）', () => {
  it('示例双策略时刻、并发缺分支、同刻取消与回放复核', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as unknown as { ResizeObserver: typeof ResizeObserverStub }).ResizeObserver = ResizeObserverStub;
    vi.stubGlobal('confirm', () => true);

    const store = new ProjectStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<App store={store} />);
    });
    // 等 App 的 IndexedDB 初始化（可能回写种子）完全结束，避免与后续载入示例竞争
    await vi.waitFor(() => expect(store.loaded).toBe(true), { timeout: 8000, interval: 20 });

    const clickButton = async (label: string): Promise<HTMLButtonElement> => {
      const btn = [...container!.querySelectorAll('button')].find(
        (b) => (b.textContent ?? '').includes(label) && !b.disabled,
      ) as HTMLButtonElement | undefined;
      if (!btn) {
        const all = [...container!.querySelectorAll('button')].map((b) => `${b.textContent?.trim()}${b.disabled ? '[disabled]' : ''}`);
        throw new Error(`未找到可用按钮「${label}」；现有按钮：\n${all.join('\n')}`);
      }
      await act(async () => {
        btn.click();
      });
      return btn;
    };
    const text = () => container!.textContent ?? '';

    // 1. 切到教学执行模式；默认种子工程没有执行标注 → 非法空稿提示
    await clickButton('教学执行');
    expect(container!.querySelector('[data-testid="exec-studio"]')).not.toBeNull();
    expect(text()).toContain('执行稿校验');
    expect(text()).toContain('没有任何已赋角色的基础节点');

    // 2. 载入教学示例（默认关键链策略）
    await clickButton('载入示例');
    expect(text()).toContain('单入口 / 单出口 DAG');
    expect(text()).toContain('B6 / D6 / A1→C8');

    // 3. 启动并跑完：关键链 → 12
    await clickButton('启动运行');
    expect(text()).toContain('run-1');
    await clickButton('跑完');
    expect(text()).toContain('已成功');
    expect(text()).toContain('结束 t12');
    // 时刻表中 A 0→1、C 1→9、D 6→12
    expect(text()).toContain('t9');

    // 4. 启动第二次运行：共享工位；选中 run-2，汇合 initially 缺三分支
    await clickButton('启动新运行');
    expect(text()).toContain('run-2');
    expect(text()).toContain('尚缺');
    expect(text()).toContain('缺失 · 等待该分支');
    expect(text()).toContain('汇合缺 3 分支');

    // 5. 取消选中的 run-2（其 A 在同一刻先完成，随后取消在途 B 与排队 C）
    await clickButton('取消选中运行');
    expect(text()).toContain('run-2 已取消');
    expect(text()).toContain('已取消');
    // run-1 仍为成功，未被取消影响
    const runCards = [...container!.querySelectorAll('.run-card')];
    const card1 = runCards.find((c) => c.textContent?.includes('run-1'))!;
    const card2 = runCards.find((c) => c.textContent?.includes('run-2'))!;
    expect(card1.textContent).toContain('已成功');
    expect(card2.textContent).toContain('已取消');

    // 6. 回放复核当前轨迹（run-1 成功 + run-2 取消）→ 逐事件一致
    await clickButton('回放校验当前轨迹');
    expect(text()).toContain('独立重放与导出轨迹逐事件一致');
    expect(text()).toContain('成功 1 · 取消 1 · 死锁 0');

    // 7. 重置会话 → 切 FIFO → 再跑 → 15
    await clickButton('重置会话');
    expect(text()).not.toContain('run-1');
    const fifoBtn = [...container!.querySelectorAll('button.chip-btn')].find((b) =>
      b.textContent?.includes('FIFO'),
    ) as HTMLButtonElement | undefined;
    expect(fifoBtn).toBeTruthy();
    await act(async () => {
      fifoBtn!.click();
    });
    await clickButton('启动运行');
    await clickButton('跑完');
    expect(text()).toContain('结束 t15');
    expect(text()).toContain('已成功');
  }, 30000);
});
