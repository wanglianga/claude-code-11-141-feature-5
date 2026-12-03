/**
 * ExecutionController：教学执行工作室的应用状态中心（框架无关 TS 类 + React 订阅）。
 *
 * 持有四类独立状态的组合根：
 * - 当前执行稿配置来自 ProjectStore.doc.execution（编辑源图只形成新稿，可撤销/自动保存）；
 * - session：共享时钟、共享工位池、多个 RunState（各自冻结定义/token/队列/到达记录）、
 *   只追加事件轨迹与容量采样；
 * - 播放定时器只按“下一事件”推进模拟整数刻，绝不使用页面真实秒数驱动模拟；
 * - 会话防抖持久化到 localStorage，刷新后恢复时钟与绝对完成时刻（剩余耗时随之恢复）。
 */
import { useSyncExternalStore } from 'react';
import type { ProjectStore } from '../state/store';
import { buildExecutionDefinition } from './definition';
import { docToBuildInput, getDraftConfig } from './draftAdapter';
import {
  advanceToNextEvent,
  allRunsTerminal,
  createSession,
  requestCancel,
  resizeCapacity,
  runToCompletion,
  startRun,
  tickOnce,
} from './engine';
import { buildBundle, downloadBundle, traceFileName } from './trace';
import { clearExecSession, loadExecSession, saveExecSession } from './sessionStore';
import { replayBundle, ReplayReport } from './replay';
import { createTeachingSampleDoc } from './teachingSample';
import { ExecutionDraftConfig, RunState, SessionState } from './types';

const PLAY_INTERVAL_MS = 750;
const PERSIST_DEBOUNCE_MS = 250;

export class ExecutionController {
  tick = 0;
  session: SessionState;
  selectedRunId: string | null = null;
  selectedNodeId: string | null = null;
  playing = false;
  replayReport: ReplayReport | null = null;

  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private beforeUnloadHandler: (() => void) | null = null;

  constructor(private store: ProjectStore) {
    const persisted = loadExecSession();
    if (persisted && Array.isArray(persisted.session.runs) && persisted.session.runs.length > 0) {
      this.session = persisted.session;
      const running = this.session.runs.find((r) => r.status === 'running');
      this.selectedRunId = (running ?? this.session.runs[this.session.runs.length - 1])?.id ?? null;
    } else {
      this.session = createSession(getDraftConfig(store.doc).capacity);
    }
    if (typeof window !== 'undefined') {
      this.beforeUnloadHandler = () => this.flushPersist();
      window.addEventListener('beforeunload', this.beforeUnloadHandler);
    }
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  emit(): void {
    this.tick += 1;
    for (const fn of this.listeners) fn();
    this.schedulePersist();
  }

  dispose(): void {
    this.disposed = true;
    this.pause();
    this.flushPersist();
    if (this.beforeUnloadHandler && typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this.beforeUnloadHandler);
    }
    this.listeners.clear();
  }

  // ---------- 执行稿（来自源文档） ----------

  get config(): ExecutionDraftConfig {
    return getDraftConfig(this.store.doc);
  }

  get draftResult() {
    return buildExecutionDefinition(docToBuildInput(this.store.doc));
  }

  /** 当前要在图上叠加状态的运行：优先选中运行的冻结图，否则返回 null（看当前稿） */
  get selectedRun(): RunState | null {
    if (!this.selectedRunId) return null;
    return this.session.runs.find((r) => r.id === this.selectedRunId) ?? null;
  }

  get hasRunningRuns(): boolean {
    return this.session.runs.some((r) => r.status === 'running');
  }

  get poolCapacityLocked(): boolean {
    return this.hasRunningRuns;
  }

  // ---------- 选择 / 视图 ----------

  selectRun(id: string | null): void {
    this.selectedRunId = id;
    this.emit();
  }

  selectNode(id: string | null): void {
    this.selectedNodeId = id;
    this.emit();
  }

  // ---------- 配置变更（写回源文档，随工程保存/撤销） ----------

  setCapacity(v: number): void {
    // 有运行中的运行时容量锁定：共享池容量是已开始运行的调度前提，改动只允许在无运行时进行
    if (this.hasRunningRuns) {
      this.store.setNotice('有运行中的流程，工作位总数已锁定；请取消运行或「重置会话」后再调整', 'info');
      this.emit();
      return;
    }
    this.store.setExecCapacity(v);
    if (this.session.capacity !== this.config.capacity) {
      resizeCapacity(this.session, this.config.capacity);
    }
    this.emit();
  }

  setStrategy(s: ExecutionDraftConfig['strategy']): void {
    this.store.setExecStrategy(s);
    this.emit();
  }

  loadTeachingSample(strategy: ExecutionDraftConfig['strategy'] = 'critical'): void {
    // 动态引入避免循环依赖风险（teachingSample 仅依赖类型，这里直接静态引入亦可）
    const doc = createTeachingSampleDoc(strategy);
    this.store.loadDocument(doc, '已载入教学示例：入口→分叉（B6/D6/A1→C8）→汇合→出口，2 工位');
    this.emit();
  }

  // ---------- 运行控制 ----------

  /** 从当前执行稿冻结定义并启动一次运行；非法图定位问题并拒绝启动 */
  startRun(): boolean {
    const result = this.draftResult;
    if (!result.ok) {
      const first = result.issues[0];
      this.store.setNotice(
        `执行稿校验未通过，已拒绝启动：${first?.message ?? '图不合法'}（共 ${result.issues.length} 个问题，见左侧「校验问题」）`,
        'error',
      );
      this.emit();
      return false;
    }
    const def = result.definition;
    if (!this.hasRunningRuns && this.session.capacity !== def.capacity) {
      resizeCapacity(this.session, def.capacity);
    }
    const run = startRun(this.session, def, { recordCommand: true });
    this.selectedRunId = run.id;
    this.replayReport = null;
    // 立即处理启动刻 t=clock 的闭合与开工，作者当场看到 t=0 的分配
    tickOnce(this.session);
    this.emit();
    return true;
  }

  /** 单步一个整数刻 */
  stepOnce(): void {
    this.pause();
    tickOnce(this.session);
    this.emit();
  }

  /** 推进到下一个产生事件的整数刻（跳过空秒，空刻仍有容量采样） */
  nextEvent(): void {
    this.pause();
    advanceToNextEvent(this.session);
    if (allRunsTerminal(this.session)) this.pause();
    this.emit();
  }

  play(): void {
    if (this.playing) return;
    if (!this.hasRunningRuns) {
      this.store.setNotice('当前没有进行中的运行：请先点「启动运行」（可多次启动以观察并发共享工位）', 'info');
      return;
    }
    this.playing = true;
    // 立即推进一个事件边界，再按固定节奏推进，方便教学逐事件观察
    advanceToNextEvent(this.session);
    this.emit();
    this.timer = setInterval(() => {
      if (this.disposedFlag()) return;
      advanceToNextEvent(this.session);
      this.emit();
      if (allRunsTerminal(this.session)) this.pause();
    }, PLAY_INTERVAL_MS);
  }

  pause(): void {
    this.playing = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 一直推进到所有运行终态（教学快速验证/测试用） */
  runAll(): void {
    this.pause();
    runToCompletion(this.session);
    this.emit();
  }

  /** 取消指定运行（默认选中运行）；同刻次序由引擎保证：先完成释放，再取消 */
  cancelRun(runId?: string): void {
    const id = runId ?? this.selectedRunId;
    if (!id) return;
    const run = this.session.runs.find((r) => r.id === id);
    if (!run || run.status !== 'running') return;
    requestCancel(this.session, id);
    // 立即处理当前刻：相位 1 先处理本刻到时任务，相位 2 才执行取消
    tickOnce(this.session);
    this.emit();
  }

  /** 清空整个执行会话（运行/轨迹/时钟/工位），执行稿标注保留在源文档中 */
  resetSession(): void {
    this.pause();
    clearExecSession();
    this.session = createSession(this.config.capacity);
    this.selectedRunId = null;
    this.selectedNodeId = null;
    this.replayReport = null;
    this.emit();
  }

  // ---------- 导出 / 回放 ----------

  exportTrace(): void {
    const bundle = buildBundle(this.session, this.config, new Date().toISOString());
    downloadBundle(bundle, traceFileName(this.store.doc.name, new Date()));
    this.store.setNotice(
      `已导出可重放轨迹 JSON：${this.session.runs.length} 次运行、${this.session.events.length} 条事件、${this.session.samples.length} 刻容量采样（含冻结定义与控制命令）`,
      'success',
    );
  }

  /** 对当前会话打包并独立重放复核，返回报告供界面展示 */
  verifyCurrentTrace(): ReplayReport {
    const bundle = buildBundle(this.session, this.config, new Date().toISOString());
    const report = replayBundle(bundle);
    this.replayReport = report;
    this.emit();
    return report;
  }

  verifyBundleText(text: string): ReplayReport {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      this.replayReport = {
        ok: false,
        eventsMatch: false,
        eventCount: 0,
        recomputedEventCount: 0,
        mismatches: [`JSON 解析失败：${err instanceof Error ? err.message : String(err)}`],
        capacityByTick: [],
        outcome: { status: 'idle', runs: [], successCount: 0, canceledCount: 0, deadlockedCount: 0 },
        exitQualification: [],
        maxTick: 0,
      };
      this.emit();
      return this.replayReport;
    }
    const report = replayBundle(raw);
    this.replayReport = report;
    this.emit();
    return report;
  }

  // ---------- 持久化 ----------

  private disposed = false;
  private disposedFlag(): boolean {
    return this.disposed;
  }

  private schedulePersist(): void {
    if (typeof window === 'undefined') return;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => this.flushPersist(), PERSIST_DEBOUNCE_MS);
  }

  private flushPersist = (): void => {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    saveExecSession(this.config, this.session);
  };
}

/** React 订阅钩子（与 useStore 同模式） */
export function useExecution(exec: ExecutionController): ExecutionController {
  useSyncExternalStore(exec.subscribe, () => exec.tick);
  return exec;
}
