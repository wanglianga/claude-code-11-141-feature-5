/**
 * 版本化批量求解协调器：
 * 每次 request 获得一个新的 epoch；批次内逐个执行 worker，每个结果提交前检查
 * epoch 是否仍为最新。若拖动等操作触发了更新的批次，旧批次即使“晚到”
 * （worker 是异步的）也会在边界处整体丢弃，绝不能回填到当前版本。
 */

export interface BatchJob<I> {
  id: string;
  /** 该作业对应的求解输入版本指纹 */
  key: string;
  input: I;
}

export class VersionedBatch<I, R> {
  private epoch = 0;

  constructor(
    private readonly worker: (job: BatchJob<I>) => Promise<R> | R,
    private readonly onResult: (job: BatchJob<I>, result: R) => void,
  ) {}

  /** 发起一批作业；返回批次 epoch（测试可据此观察） */
  request(jobs: Array<BatchJob<I>>): number {
    const epoch = ++this.epoch;
    void this.run(epoch, jobs);
    return epoch;
  }

  get currentEpoch(): number {
    return this.epoch;
  }

  private async run(epoch: number, jobs: Array<BatchJob<I>>): Promise<void> {
    for (const job of jobs) {
      let result: R;
      try {
        result = await this.worker(job);
      } catch (err) {
        // worker 异常不允许炸掉协调器；以失败结果形式交给 onResult
        result = { __workerError: err instanceof Error ? err.message : String(err) } as unknown as R;
      }
      // 关键守卫：已有更新批次发起 => 本旧批次结果一律不提交
      if (epoch !== this.epoch) return;
      this.onResult(job, result);
    }
  }
}

/** 让出一个宏任务，使拖动期间的新版本有机会取代当前批次 */
export function yieldToMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
