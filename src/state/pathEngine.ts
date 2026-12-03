/**
 * 路径求解引擎：订阅 Store 的文档修订（revision），按“求解输入版本”批量求解。
 *
 * 版本绑定与过期防护：
 * - 每次文档修订产生新的几何指纹 key；引擎以 debounce(0) 调度一批作业；
 * - 每批构建一次压缩直角可见图（按当前文档），各关系在同一图上求解；
 * - VersionedBatch 用 epoch 让被新批次取代的旧批次即使晚到也整体丢弃；
 * - 提交时再次校验 key 仍等于当前文档指纹，并对结果做独立合法性复核；
 * - 拖动期间 Store 已把旧运行时标记 stale，Canvas 继续显示旧确认线但标“待重算”；
 * - 无解关系进入 blocked 并保留关系与阻断原因，绝不产生穿框路径。
 */
import { ProjectStore, PathRuntime } from './store';
import { ProjectDoc } from '../types';
import { verifyRouteLegality } from '../geometry/grid';
import { CompressedGraph, buildGraphForDoc, solveOnGraph } from '../geometry/visibility';
import { RouteResult, SolveInput } from '../geometry/solver-types';
import { docGeometryKey } from './docUtils';
import { BatchJob, VersionedBatch, yieldToMacrotask } from './coordinator';

interface EngineJobInput extends SolveInput {
  graph: CompressedGraph;
}

type EngineJob = BatchJob<EngineJobInput>;

export class PathEngine {
  private runner: VersionedBatch<EngineJobInput, RouteResult>;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribe: () => void;
  private lastRevision = -1;
  private disposed = false;

  constructor(private readonly store: ProjectStore) {
    this.runner = new VersionedBatch<EngineJobInput, RouteResult>(
      async (job) => {
        // 让出一个宏任务：拖动产生的更新可在此期间取代本批次
        await yieldToMacrotask();
        return solveOnGraph(job.input.graph, job.input);
      },
      (job, result) => this.commit(job, result),
    );
    this.unsubscribe = store.subscribe(() => {
      // 只有文档修订才触发重解；选择/视图/路径回填等 tick 不触发，避免反馈环
      if (store.revision !== this.lastRevision) {
        this.lastRevision = store.revision;
        this.schedule();
      }
    });
  }

  start(): void {
    this.lastRevision = this.store.revision;
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runBatch();
    }, 0);
  }

  private runBatch(): void {
    if (this.disposed) return;
    const doc: ProjectDoc = this.store.doc;
    const key = docGeometryKey(doc);

    const jobs: EngineJob[] = [];
    for (const rel of doc.relations) {
      let rt: PathRuntime | undefined = this.store.runtimes[rel.id];
      if (!rt) {
        rt = { phase: 'solving', settledKey: null, currentKey: key, stale: false };
        this.store.runtimes[rel.id] = rt;
      }
      rt.currentKey = key;
      rt.stale = rt.settledKey !== key;

      // 该版本已有终态（确认或阻断）则无需重解
      if (rt.settledKey === key) continue;

      const source = doc.ports.find((p) => p.id === rel.sourcePortId);
      const target = doc.ports.find((p) => p.id === rel.targetPortId);
      if (!source || !target) {
        rt.phase = 'blocked';
        rt.reason = '关系的端点端口缺失（数据不一致）';
        rt.path = undefined;
        rt.settledKey = key;
        continue;
      }
      jobs.push({
        id: rel.id,
        key,
        input: {
          W: doc.width,
          H: doc.height,
          nodes: doc.nodes,
          ports: doc.ports,
          source,
          target,
          penalty: doc.turnPenalty,
          graph: undefined as unknown as CompressedGraph,
        },
      });
    }

    if (jobs.length === 0) return;

    // 整批共用一张当前版本压缩图（图准备工作量计入该图 metrics）
    const graph = buildGraphForDoc(doc);
    for (const job of jobs) job.input.graph = graph;

    this.runner.request(jobs);
  }

  private commit(job: EngineJob, result: RouteResult): void {
    const store = this.store;
    // 提交点二次版本守卫：文档已前进则丢弃晚到结果
    if (docGeometryKey(store.doc) !== job.key) return;

    const rt: PathRuntime = store.runtimes[job.id] ?? {
      phase: 'solving',
      settledKey: null,
      currentKey: job.key,
      stale: false,
    };
    store.runtimes[job.id] = rt;
    rt.currentKey = job.key;

    if (!result.ok) {
      rt.phase = 'blocked';
      rt.reason = result.reason;
      rt.path = undefined;
      rt.metrics = result.metrics;
      rt.settledKey = job.key;
      rt.stale = false;
      store.emit();
      return;
    }

    const check = verifyRouteLegality({
      points: result.points,
      source: job.input.source,
      target: job.input.target,
      nodes: job.input.nodes,
      W: job.input.W,
      H: job.input.H,
    });
    if (!check.ok) {
      // 求解器自称最优但复核失败：按阻断处理，绝不渲染非法路径
      rt.phase = 'blocked';
      rt.reason = `路径合法性复核失败：${check.reason}`;
      rt.path = undefined;
      rt.metrics = result.metrics;
      rt.settledKey = job.key;
      rt.stale = false;
      store.emit();
      return;
    }

    rt.phase = 'confirmed';
    rt.path = result;
    rt.reason = undefined;
    rt.metrics = result.metrics;
    rt.settledKey = job.key;
    rt.stale = false;
    store.emit();
  }
}
