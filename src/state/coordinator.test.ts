import { describe, expect, it, vi } from 'vitest';
import { BatchJob, VersionedBatch } from './coordinator';

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('VersionedBatch 版本守卫', () => {
  it('旧批次晚到的结果不得回填，只有最新批次提交', async () => {
    const commits: string[] = [];
    const slow = deferred<string>();
    const fast = deferred<string>();

    const worker = vi.fn((job: BatchJob<number>) => {
      if (job.input === 1) return slow.promise;
      return fast.promise;
    });
    const batch = new VersionedBatch<number, string>(worker, (job, result) => {
      commits.push(`${job.id}:${result}`);
    });

    // 批次 A（旧，慢）
    const epochA = batch.request([{ id: 'r1', key: 'k1', input: 1 }]);
    // 批次 B（新，快）—— 模拟拖动触发的新版本
    const epochB = batch.request([{ id: 'r1', key: 'k2', input: 2 }]);
    expect(epochB).toBeGreaterThan(epochA);

    fast.resolve('B-result');
    await vi.waitFor(() => expect(commits).toEqual(['r1:B-result']));

    // 旧批次此刻才晚到
    slow.resolve('A-stale-result');
    await new Promise((r) => setTimeout(r, 20));

    expect(commits).toEqual(['r1:B-result']);
  });

  it('同一批次内多个作业按顺序提交，被取代时整体停止', async () => {
    const commits: string[] = [];
    const gate = deferred<void>();
    const batch = new VersionedBatch<number, number>(
      async (job) => {
        if (job.input === 1) await gate.promise;
        return job.input * 10;
      },
      (job, result) => commits.push(`${job.id}=${result}`),
    );

    batch.request([
      { id: 'a', key: 'k', input: 1 },
      { id: 'b', key: 'k', input: 2 },
    ]);
    // 立刻发起新批次取代
    batch.request([{ id: 'c', key: 'k2', input: 3 }]);
    gate.resolve();
    await new Promise((r) => setTimeout(r, 30));
    // 旧批次在第一个作业 await 后发现 epoch 过期，不提交任何旧结果；新批次提交 c=30
    expect(commits).toEqual(['c=30']);
  });
});
