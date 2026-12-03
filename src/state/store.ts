/**
 * 应用状态中心：工程文档、撤销/重做栈、选择、视图、路径运行时、保存状态、通知、基准结果。
 * 框架无关的纯 TS 类；React 通过 useSyncExternalStore 订阅 tick。
 *
 * 历史粒度：
 * - 节点/端口/关系的增删与属性提交：一次 commit = 一个撤销步；
 * - 拖动节点/端口：拖动过程中只做 live 变更（不刷历史），pointerup 时把
 *   拖动前快照压入 past，因此“连拖”每次拖动各自可撤销；
 * - 删除节点会把其端口与引用关系在同一笔 commit 中级联删除，单次撤销全部恢复。
 */
import {
  Dir,
  FlowNode,
  FlowPort,
  ProjectDoc,
  Selection,
  ViewState,
} from '../types';
import type { ExecAnnotation, ExecRole, ExecutionDraftConfig, StrategyId } from '../execution/types';
import {
  cloneDoc,
  createSeedDoc,
  docGeometryKey,
  findFreeNodeRect,
  findPortPosition,
  IdGen,
  parseDoc,
} from './docUtils';
import { RouteSolution, SolveWorkMetrics } from '../geometry/solver-types';
import { BenchmarkReport, runBenchmark } from '../geometry/benchmark';
import { idbSaveDoc, idbLoadDoc } from './persistence';
import {
  buildSvgDocument,
  downloadSvg,
  ExportBlockedError,
  safeFileName,
} from './svgExport';

export interface PathRuntime {
  /** solving = 正在求解当前版本；confirmed = 有合法确认路径；blocked = 本版本无解/非法 */
  phase: 'solving' | 'confirmed' | 'blocked';
  /** 最近一次终态结果绑定的输入版本指纹 */
  settledKey: string | null;
  /** 最近请求的版本指纹 */
  currentKey: string;
  /** 已确认路径是否已落后于当前文档版本（拖动中显示旧线 + 待重算） */
  stale: boolean;
  path?: RouteSolution;
  reason?: string;
  metrics?: SolveWorkMetrics;
}

export interface Notice {
  id: number;
  text: string;
  tone: 'info' | 'error' | 'success';
}

interface DragSession {
  kind: 'node' | 'port';
  id: string;
  before: ProjectDoc;
  moved: boolean;
}

const HISTORY_LIMIT = 80;

export class ProjectStore {
  doc: ProjectDoc = createSeedDoc();
  revision = 0;
  /** 订阅版本号：任何状态变化 +1，React 据此重渲染 */
  tick = 0;
  selection: Selection | null = null;
  view: ViewState = { zoom: 1, tx: 24, ty: 16 };
  runtimes: Record<string, PathRuntime> = {};

  past: ProjectDoc[] = [];
  future: ProjectDoc[] = [];

  saveStatus: 'idle' | 'saving' | 'saved' | 'error' = 'idle';
  lastSavedAt: number | null = null;

  notice: Notice | null = null;
  benchmark: BenchmarkReport | null = null;
  benchRunning = false;
  loaded = false;

  dragSession: DragSession | null = null;
  cursorModel: { x: number; y: number } | null = null;

  private idGen = new IdGen(this.doc);
  private listeners = new Set<() => void>();
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private noticeSeq = 0;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  emit(): void {
    this.tick += 1;
    for (const fn of this.listeners) fn();
  }

  // ---------- 初始化 / 持久化 ----------

  async init(loadFromIDB: () => Promise<ProjectDoc | null> = idbLoadDoc): Promise<void> {
    let doc: ProjectDoc | null = null;
    try {
      const raw = await loadFromIDB();
      if (raw) doc = parseDoc(raw);
    } catch {
      doc = null;
    }
    if (doc) {
      this.replaceDoc(doc);
    } else {
      this.replaceDoc(createSeedDoc());
      try {
        await idbSaveDoc(this.doc);
      } catch {
        this.setNotice('IndexedDB 不可用，工程仅保留在当前页面内存中', 'error');
      }
    }
    this.loaded = true;
    this.emit();
  }

  private replaceDoc(doc: ProjectDoc): void {
    this.doc = doc;
    this.idGen = new IdGen(doc);
    this.past = [];
    this.future = [];
    this.selection = null;
    this.runtimes = {};
    this.dragSession = null;
    this.revision += 1;
  }

  async saveNow(): Promise<boolean> {
    this.saveStatus = 'saving';
    this.emit();
    try {
      const at = await idbSaveDoc(this.doc);
      this.lastSavedAt = at;
      this.saveStatus = 'saved';
      this.emit();
      return true;
    } catch (err) {
      this.saveStatus = 'error';
      this.setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`, 'error');
      return false;
    }
  }

  newDocument(): void {
    const doc: ProjectDoc = {
      name: '未命名工程',
      width: 96,
      height: 60,
      turnPenalty: 3,
      nodes: [],
      ports: [],
      relations: [],
    };
    this.replaceDoc(doc);
    this.setNotice('已新建空白工程', 'info');
  }

  loadSeed(): void {
    this.replaceDoc(createSeedDoc());
    this.setNotice('已载入“双框三挡板”示例工程', 'success');
  }

  /** 直接载入一份完整文档（教学示例等），不进入撤销栈；与 loadSeed 同语义 */
  loadDocument(doc: ProjectDoc, noticeText?: string): void {
    this.replaceDoc(doc);
    if (noticeText) this.setNotice(noticeText, 'success');
    else this.emit();
  }

  // ---------- 教学执行稿标注（随文档持久化、可撤销） ----------

  private patchExecution(mutator: (cfg: ExecutionDraftConfig) => void): void {
    this.commit((d) => {
      if (!d.execution) {
        d.execution = { capacity: 2, strategy: 'critical', annotations: {} };
      }
      mutator(d.execution);
    });
  }

  /** 给基础节点赋执行角色；任务默认耗时 1，汇合默认等待选择匹配分叉 */
  setExecRole(nodeId: string, role: ExecRole): void {
    if (!this.doc.nodes.some((n) => n.id === nodeId)) return;
    this.patchExecution((cfg) => {
      const prev = cfg.annotations[nodeId] ?? {};
      const ann: ExecAnnotation = { role };
      if (role === 'task') {
        ann.duration = typeof prev.duration === 'number' && Number.isInteger(prev.duration) && prev.duration >= 1
          ? prev.duration
          : 1;
      }
      if (role === 'join' && typeof prev.matchForkId === 'string') {
        ann.matchForkId = prev.matchForkId;
      }
      cfg.annotations[nodeId] = ann;
    });
  }

  setExecDuration(nodeId: string, duration: number): void {
    const v = Math.max(1, Math.min(100000, Math.round(duration)));
    this.patchExecution((cfg) => {
      const ann = cfg.annotations[nodeId] ?? { role: 'task' as ExecRole };
      ann.role = 'task';
      ann.duration = v;
      cfg.annotations[nodeId] = ann;
    });
  }

  setExecJoinMatch(nodeId: string, forkId: string | null): void {
    this.patchExecution((cfg) => {
      const ann = cfg.annotations[nodeId] ?? { role: 'join' as ExecRole };
      ann.role = 'join';
      if (forkId) ann.matchForkId = forkId;
      else delete ann.matchForkId;
      cfg.annotations[nodeId] = ann;
    });
  }

  setExecCapacity(capacity: number): void {
    const v = Math.max(1, Math.min(9999, Math.round(capacity)));
    if (this.doc.execution?.capacity === v) return;
    this.patchExecution((cfg) => {
      cfg.capacity = v;
    });
  }

  setExecStrategy(strategy: StrategyId): void {
    if (this.doc.execution?.strategy === strategy) return;
    this.patchExecution((cfg) => {
      cfg.strategy = strategy;
    });
  }

  // ---------- 通知 ----------

  setNotice(text: string, tone: Notice['tone'] = 'info'): void {
    const id = ++this.noticeSeq;
    this.notice = { id, text, tone };
    this.emit();
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      if (this.notice?.id === id) {
        this.notice = null;
        this.emit();
      }
    }, 4200);
  }

  dismissNotice(): void {
    this.notice = null;
    this.emit();
  }

  // ---------- 历史 ----------

  /** 提交一个离散变更：把变更前文档压入 past（一个撤销步） */
  private commit(mutator: (doc: ProjectDoc) => void): void {
    this.past.push(cloneDoc(this.doc));
    if (this.past.length > HISTORY_LIMIT) this.past.shift();
    this.future = [];
    mutator(this.doc);
    this.afterDocMutation();
  }

  /** 拖动中的实时变更：不写历史 */
  private liveMutate(mutator: (doc: ProjectDoc) => void): void {
    mutator(this.doc);
    this.afterDocMutation();
  }

  private afterDocMutation(): void {
    this.revision += 1;
    this.markRuntimesOutOfDate();
    this.emit();
  }

  /** 文档版本变化后，把已有路径运行时标记为待重算并清理已删除关系的运行时 */
  private markRuntimesOutOfDate(): void {
    const key = docGeometryKey(this.doc);
    const relIds = new Set(this.doc.relations.map((r) => r.id));
    for (const id of Object.keys(this.runtimes)) {
      if (!relIds.has(id)) {
        delete this.runtimes[id];
        continue;
      }
      const rt = this.runtimes[id];
      rt.currentKey = key;
      rt.stale = rt.settledKey !== key;
    }
  }

  undo(): void {
    const before = this.past.pop();
    if (!before) return;
    this.future.push(cloneDoc(this.doc));
    this.doc = before;
    this.pruneSelection();
    this.afterHistoryStep();
    this.setNotice('已撤销', 'info');
  }

  redo(): void {
    const next = this.future.pop();
    if (!next) return;
    this.past.push(cloneDoc(this.doc));
    this.doc = next;
    this.pruneSelection();
    this.afterHistoryStep();
    this.setNotice('已重做', 'info');
  }

  private afterHistoryStep(): void {
    this.revision += 1;
    this.markRuntimesOutOfDate();
    this.emit();
  }

  private pruneSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    const exists =
      sel.kind === 'node'
        ? this.doc.nodes.some((n) => n.id === sel.id)
        : sel.kind === 'port'
          ? this.doc.ports.some((p) => p.id === sel.id)
          : this.doc.relations.some((r) => r.id === sel.id);
    if (!exists) this.selection = null;
  }

  // ---------- 选择 / 视图 ----------

  select(sel: Selection | null): void {
    this.selection = sel;
    this.emit();
  }

  setView(view: ViewState): void {
    this.view = view;
    this.emit();
  }

  setCursorModel(p: { x: number; y: number } | null): void {
    const cur = this.cursorModel;
    if (p && cur && p.x === cur.x && p.y === cur.y) return;
    this.cursorModel = p;
    this.emit();
  }

  // ---------- 节点 ----------

  addNode(): FlowNode | null {
    const w = 14;
    const h = 9;
    const pos = findFreeNodeRect(this.doc.nodes, this.doc.width, this.doc.height, w, h);
    if (!pos) {
      this.setNotice('画布中没有足够空位放置新节点（可先放大画布或移动其他框）', 'error');
      return null;
    }
    const id = this.idGen.nextNodeId();
    const node: FlowNode = {
      id,
      title: `节点 ${this.idGen.nodeNumber}`,
      x: pos.x,
      y: pos.y,
      w,
      h,
    };
    this.commit((d) => {
      d.nodes.push(node);
    });
    this.selection = { kind: 'node', id };
    this.emit();
    this.setNotice(`已添加矩形节点 ${id}「${node.title}」，可在右侧改标题/尺寸`, 'success');
    return node;
  }

  /** 数值面板提交节点属性（标题/坐标/尺寸），一次提交一个撤销步 */
  commitNodePatch(id: string, patch: Partial<Pick<FlowNode, 'title' | 'x' | 'y' | 'w' | 'h'>>): boolean {
    const node = this.doc.nodes.find((n) => n.id === id);
    if (!node) return false;
    const next: FlowNode = { ...node, ...patch };
    next.x = Math.round(next.x);
    next.y = Math.round(next.y);
    next.w = Math.max(2, Math.round(next.w));
    next.h = Math.max(2, Math.round(next.h));
    if (typeof next.title !== 'string') next.title = node.title;
    if (!next.title.trim()) next.title = `节点 ${this.idGen.nodeNumber}`;
    if (
      next.x < 0 ||
      next.y < 0 ||
      next.x + next.w > this.doc.width ||
      next.y + next.h > this.doc.height
    ) {
      this.setNotice(`节点 ${id} 超出画布 ${this.doc.width}×${this.doc.height}，已拒绝`, 'error');
      return false;
    }
    if (this.nodeOverlapsOthers(id, next)) {
      this.setNotice(`节点 ${id} 与其他节点闭矩形相交，已拒绝`, 'error');
      return false;
    }
    const unchanged =
      next.title === node.title &&
      next.x === node.x &&
      next.y === node.y &&
      next.w === node.w &&
      next.h === node.h;
    if (unchanged) return true;

    this.commit((d) => {
      const n = d.nodes.find((x) => x.id === id)!;
      const oldX = n.x;
      const oldY = n.y;
      Object.assign(n, next);
      // 移动节点时端口整体平移，保持相对位置
      const dx = n.x - oldX;
      const dy = n.y - oldY;
      for (const p of d.ports) {
        if (p.nodeId !== id) continue;
        p.x += dx;
        p.y += dy;
        reanchorPort(p, n); // 尺寸变化后保证端口仍在声明边内部
      }
    });
    return true;
  }

  private nodeOverlapsOthers(id: string, candidate: FlowNode): boolean {
    return this.doc.nodes.some((n) => {
      if (n.id === id) return false;
      return (
        candidate.x <= n.x + n.w &&
        n.x <= candidate.x + candidate.w &&
        candidate.y <= n.y + n.h &&
        n.y <= candidate.y + candidate.h
      );
    });
  }

  canPlaceNode(id: string, x: number, y: number, w: number, h: number): boolean {
    if (x < 0 || y < 0 || x + w > this.doc.width || y + h > this.doc.height) return false;
    const candidate: FlowNode = { id, title: '', x, y, w, h };
    return !this.nodeOverlapsOthers(id, candidate);
  }

  // ---------- 端口 ----------

  addPort(nodeId: string, edge: 'E' | 'S' | 'W' | 'N'): FlowPort | null {
    const node = this.doc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      this.setNotice('请先选中一个节点再放置端口', 'error');
      return null;
    }
    const pos = findPortPosition(node, edge, this.doc.ports);
    if (!pos) {
      this.setNotice(`节点 ${nodeId} 的${edgeName(edge)}边没有可用的内部整数点（节点尺寸过小或端口已满）`, 'error');
      return null;
    }
    const id = this.idGen.nextPortId();
    const port: FlowPort = { id, nodeId, x: pos.x, y: pos.y, dir: pos.dir as Dir };
    this.commit((d) => {
      d.ports.push(port);
    });
    this.selection = { kind: 'port', id };
    this.emit();
    this.setNotice(`已在 ${nodeId} ${edgeName(edge)}边放置端口 ${id}（朝外 ${dirName(port.dir)}）`, 'success');
    return port;
  }

  beginDrag(kind: 'node' | 'port', id: string): void {
    this.dragSession = { kind, id, before: cloneDoc(this.doc), moved: false };
  }

  /** 拖动节点：目标为左上角绝对整数坐标；非法位置（越界/相交）保持上一合法位置 */
  dragNodeTo(id: string, nx: number, ny: number): boolean {
    const node = this.doc.nodes.find((n) => n.id === id);
    if (!node) return false;
    const x = Math.round(nx);
    const y = Math.round(ny);
    if (x === node.x && y === node.y) return true;
    if (!this.canPlaceNode(id, x, y, node.w, node.h)) return false;
    const dx = x - node.x;
    const dy = y - node.y;
    this.liveMutate((d) => {
      const n = d.nodes.find((q) => q.id === id)!;
      n.x = x;
      n.y = y;
      for (const p of d.ports) {
        if (p.nodeId === id) {
          p.x += dx;
          p.y += dy;
        }
      }
    });
    if (this.dragSession?.kind === 'node' && this.dragSession.id === id) this.dragSession.moved = true;
    return true;
  }

  /** 拖动端口：约束在声明边的内部整数点上，方向不变 */
  dragPortTo(id: string, mx: number, my: number): boolean {
    const port = this.doc.ports.find((p) => p.id === id);
    if (!port) return false;
    const node = this.doc.nodes.find((n) => n.id === port.nodeId);
    if (!node) return false;
    const { x, y } = clampedPortTarget(port, node, mx, my);
    if (x === port.x && y === port.y) return true;
    if (this.doc.ports.some((q) => q.id !== id && q.x === x && q.y === y)) return false;
    this.liveMutate((d) => {
      const p = d.ports.find((q) => q.id === id)!;
      p.x = x;
      p.y = y;
    });
    if (this.dragSession?.kind === 'port' && this.dragSession.id === id) this.dragSession.moved = true;
    return true;
  }

  endDrag(): void {
    const s = this.dragSession;
    this.dragSession = null;
    if (s && s.moved) {
      this.past.push(s.before);
      if (this.past.length > HISTORY_LIMIT) this.past.shift();
      this.future = [];
      this.emit();
    }
  }

  /** 面板数值编辑端口沿边位置（一次提交一个撤销步） */
  commitPortPosition(id: string, mx: number, my: number): boolean {
    const port = this.doc.ports.find((p) => p.id === id);
    if (!port) return false;
    const node = this.doc.nodes.find((n) => n.id === port.nodeId);
    if (!node) return false;
    const target = clampedPortTarget(port, node, mx, my);
    if (target.x === port.x && target.y === port.y) return true;
    if (this.doc.ports.some((q) => q.id !== id && q.x === target.x && q.y === target.y)) {
      this.setNotice('该位置已被同边另一个端口占用', 'error');
      return false;
    }
    this.commit((d) => {
      const p = d.ports.find((q) => q.id === id)!;
      p.x = target.x;
      p.y = target.y;
    });
    return true;
  }

  /** 重命名工程（失焦/回车提交，一个撤销步） */
  renameProject(name: string): void {
    const trimmed = name.trim();
    if (!trimmed || trimmed === this.doc.name) return;
    this.commit((d) => {
      d.name = trimmed;
    });
  }

  // ---------- 关系 ----------

  addRelation(sourcePortId: string, targetPortId: string): FlowRelationLike | null {
    if (sourcePortId === targetPortId) {
      this.setNotice('不能把端口连接到它自己', 'error');
      return null;
    }
    const source = this.doc.ports.find((p) => p.id === sourcePortId);
    const target = this.doc.ports.find((p) => p.id === targetPortId);
    if (!source || !target) {
      this.setNotice('连接失败：端口不存在', 'error');
      return null;
    }
    const dup = this.doc.relations.find(
      (r) => r.sourcePortId === sourcePortId && r.targetPortId === targetPortId,
    );
    if (dup) {
      this.selection = { kind: 'relation', id: dup.id };
      this.emit();
      this.setNotice(`有向关系 ${dup.id} 已存在，已在清单中选中`, 'info');
      return dup;
    }
    const id = this.idGen.nextRelationId();
    const rel = { id, sourcePortId, targetPortId };
    this.commit((d) => {
      d.relations.push(rel);
    });
    this.selection = { kind: 'relation', id };
    this.emit();
    this.setNotice(`已建立有向关系 ${id}，求解器正在计算避让路径`, 'success');
    return rel;
  }

  /** 删除当前选择；节点/端口删除时级联清理端口与关系，全部在同一撤销步 */
  deleteSelection(): void {
    const sel = this.selection;
    if (!sel) return;
    this.commit((d) => {
      if (sel.kind === 'relation') {
        d.relations = d.relations.filter((r) => r.id !== sel.id);
        return;
      }
      if (sel.kind === 'port') {
        d.ports = d.ports.filter((p) => p.id !== sel.id);
        d.relations = d.relations.filter(
          (r) => r.sourcePortId !== sel.id && r.targetPortId !== sel.id,
        );
        return;
      }
      // node：删除节点 → 其全部端口 → 引用这些端口的全部关系
      const portIds = new Set(d.ports.filter((p) => p.nodeId === sel.id).map((p) => p.id));
      d.nodes = d.nodes.filter((n) => n.id !== sel.id);
      d.ports = d.ports.filter((p) => p.nodeId !== sel.id);
      d.relations = d.relations.filter(
        (r) => !portIds.has(r.sourcePortId) && !portIds.has(r.targetPortId),
      );
    });
    this.selection = null;
    this.emit();
    this.setNotice('已删除（关联端口与关系同笔删除，Ctrl+Z 可整体撤销）', 'info');
  }

  // ---------- 工程参数 ----------

  setPenalty(value: number): void {
    const p = Math.max(0, Math.min(100000, Math.round(value)));
    if (p === this.doc.turnPenalty) return;
    this.commit((d) => {
      d.turnPenalty = p;
    });
  }

  setCanvasSize(W: number, H: number): boolean {
    const w = Math.round(W);
    const h = Math.round(H);
    if (w < 20 || w > 4000 || h < 20 || h > 4000) {
      this.setNotice('画布尺寸需在 20–4000 的整数范围内', 'error');
      return false;
    }
    const overflow = this.doc.nodes.some((n) => n.x + n.w > w || n.y + n.h > h || n.x < 0 || n.y < 0);
    if (overflow) {
      this.setNotice('新画布小于现有节点包围范围，请先移动/缩小节点', 'error');
      return false;
    }
    if (w === this.doc.width && h === this.doc.height) return true;
    this.commit((d) => {
      d.width = w;
      d.height = h;
    });
    return true;
  }

  // ---------- 基准 / 导出 ----------

  async runBenchmarkAction(): Promise<void> {
    if (this.benchRunning) return;
    this.benchRunning = true;
    this.emit();
    // 让按钮状态先渲染
    await new Promise((r) => setTimeout(r, 30));
    try {
      this.benchmark = runBenchmark(this.doc.turnPenalty, true);
      this.setNotice('基准对照完成：两算法各阶段最优代价一致，详见“算法基准”面板', 'success');
    } catch (err) {
      this.setNotice(`基准运行失败：${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      this.benchRunning = false;
      this.emit();
    }
  }

  /** 导出当前版本全部已确认路径的 SVG；存在待重算/无解/旧版本时拒绝 */
  exportSvg(): boolean {
    const key = docGeometryKey(this.doc);
    const entries: Array<{ relationId: string; path: RouteSolution }> = [];
    const notReady: string[] = [];
    for (const rel of this.doc.relations) {
      const rt = this.runtimes[rel.id];
      if (rt && rt.phase === 'confirmed' && rt.path && rt.settledKey === key && !rt.stale) {
        entries.push({ relationId: rel.id, path: rt.path });
      } else {
        notReady.push(rel.id);
      }
    }
    if (notReady.length > 0) {
      this.setNotice(
        `关系 ${notReady.join('、')} 尚未取得当前版本的合法确认路径（求解中/待重算/阻断），未证实合法前不能导出 SVG`,
        'error',
      );
      return false;
    }
    try {
      const svg = buildSvgDocument(this.doc, entries);
      downloadSvg(`${safeFileName(this.doc.name)}.svg`, svg);
      this.setNotice(`已导出 SVG（${entries.length} 条当前版本确认路径，含箭头）`, 'success');
      return true;
    } catch (err) {
      const msg = err instanceof ExportBlockedError ? err.message : err instanceof Error ? err.message : String(err);
      this.setNotice(`SVG 导出被拦截：${msg}`, 'error');
      return false;
    }
  }

  /** 供 UI 查询的路径状态汇总 */
  pathSummary(): { total: number; confirmed: number; stale: number; solving: number; blocked: number } {
    const s = { total: this.doc.relations.length, confirmed: 0, stale: 0, solving: 0, blocked: 0 };
    const key = docGeometryKey(this.doc);
    for (const rel of this.doc.relations) {
      const rt = this.runtimes[rel.id];
      if (!rt || rt.phase === 'solving' || rt.settledKey !== key) s.solving += 1;
      else if (rt.phase === 'blocked') s.blocked += 1;
      else if (rt.stale || rt.settledKey !== key) s.stale += 1;
      else s.confirmed += 1;
    }
    return s;
  }
}

type FlowRelationLike = ProjectDoc['relations'][number];

function clamp(v: number, lo: number, hi: number): number {
  if (lo > hi) return lo;
  return Math.max(lo, Math.min(hi, v));
}

/** 把任意指针坐标吸附到端口声明边的内部整数点 */
function clampedPortTarget(port: FlowPort, node: FlowNode, mx: number, my: number): { x: number; y: number } {
  const rx = Math.round(mx);
  const ry = Math.round(my);
  switch (port.dir) {
    case 0: // E（右边，沿 y）
      return { x: node.x + node.w, y: clamp(ry, node.y + 1, node.y + node.h - 1) };
    case 2: // W（左边，沿 y）
      return { x: node.x, y: clamp(ry, node.y + 1, node.y + node.h - 1) };
    case 1: // S（下边，沿 x）
      return { y: node.y + node.h, x: clamp(rx, node.x + 1, node.x + node.w - 1) } as { x: number; y: number };
    case 3: // N（上边，沿 x）
      return { y: node.y, x: clamp(rx, node.x + 1, node.x + node.w - 1) } as { x: number; y: number };
    default:
      return { x: port.x, y: port.y };
  }
}

function edgeName(e: 'E' | 'S' | 'W' | 'N'): string {
  return { E: '右', S: '下', W: '左', N: '上' }[e];
}

function dirName(d: Dir): string {
  return ['右(E)', '下(S)', '左(W)', '上(N)'][d];
}

/** 节点几何（尤其尺寸）变化后，把端口重新锚定到其声明边的内部整数点 */
function reanchorPort(p: FlowPort, n: FlowNode): void {
  switch (p.dir) {
    case 0:
      p.x = n.x + n.w;
      p.y = clamp(p.y, n.y + 1, n.y + n.h - 1);
      break;
    case 1:
      p.y = n.y + n.h;
      p.x = clamp(p.x, n.x + 1, n.x + n.w - 1);
      break;
    case 2:
      p.x = n.x;
      p.y = clamp(p.y, n.y + 1, n.y + n.h - 1);
      break;
    case 3:
      p.y = n.y;
      p.x = clamp(p.x, n.x + 1, n.x + n.w - 1);
      break;
  }
}

// 供引擎在不经过 React 的情况下读取当前指纹
export { docGeometryKey };
