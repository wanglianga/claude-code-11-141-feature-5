/**
 * 内置教学示例：题目点名的「两个工作位 + 三条并行支路」场景
 * （B 耗 6、D 耗 6、A 耗 1 后接 C 耗 8）。
 *
 * 它只是通过与用户完全相同的模型 API（节点 / 端口 / 有向关系 / 执行标注）
 * 组装出的一份普通 ProjectDoc：引擎不识别任何“示例特判”，所有时刻都由
 * 通用调度器计算，因此切换 FIFO / 关键链策略会得到题目给出的 15 / 12 两种结果。
 * 节点在 doc.nodes 中的次序即冻结图稳定次序，任务稳定序恰为 B、D、A、C。
 */
import type { ProjectDoc } from '../types';
import type { ExecutionDraftConfig } from './types';

export const TEACHING_SAMPLE_IDS = {
  entry: 'te-entry',
  fork: 'te-fork',
  B: 'te-B',
  D: 'te-D',
  A: 'te-A',
  C: 'te-C',
  join: 'te-join',
  exit: 'te-exit',
} as const;

export function createTeachingExecutionConfig(strategy: ExecutionDraftConfig['strategy'] = 'critical'): ExecutionDraftConfig {
  const ids = TEACHING_SAMPLE_IDS;
  return {
    capacity: 2,
    strategy,
    annotations: {
      [ids.entry]: { role: 'entry' },
      [ids.fork]: { role: 'fork' },
      [ids.B]: { role: 'task', duration: 6 },
      [ids.D]: { role: 'task', duration: 6 },
      [ids.A]: { role: 'task', duration: 1 },
      [ids.C]: { role: 'task', duration: 8 },
      [ids.join]: { role: 'join', matchForkId: ids.fork },
      [ids.exit]: { role: 'exit' },
    },
  };
}

export function createTeachingSampleDoc(strategy: ExecutionDraftConfig['strategy'] = 'critical'): ProjectDoc {
  const N = TEACHING_SAMPLE_IDS;
  return {
    name: '教学示例·三支路并行（B6/D6/A1→C8，2 工位）',
    width: 1040,
    height: 380,
    turnPenalty: 3,
    nodes: [
      { id: N.entry, title: '入口', x: 24, y: 150, w: 96, h: 56 },
      { id: N.fork, title: '并行分叉 F', x: 170, y: 150, w: 110, h: 56 },
      { id: N.B, title: 'B · 耗时6', x: 360, y: 24, w: 120, h: 52 },
      { id: N.D, title: 'D · 耗时6', x: 360, y: 152, w: 120, h: 52 },
      { id: N.A, title: 'A · 耗时1', x: 360, y: 280, w: 120, h: 52 },
      { id: N.C, title: 'C · 耗时8', x: 540, y: 280, w: 120, h: 52 },
      { id: N.join, title: '汇合 J', x: 720, y: 150, w: 110, h: 56 },
      { id: N.exit, title: '出口', x: 900, y: 150, w: 96, h: 56 },
    ],
    ports: [
      // 入口 → 分叉
      { id: 'tp-entry-out', nodeId: N.entry, x: 120, y: 178, dir: 0 },
      { id: 'tp-fork-in', nodeId: N.fork, x: 170, y: 178, dir: 2 },
      // 分叉 → B（上支路，走顶边端口）
      { id: 'tp-fork-top', nodeId: N.fork, x: 240, y: 150, dir: 3 },
      { id: 'tp-B-in', nodeId: N.B, x: 420, y: 76, dir: 1 },
      // 分叉 → D（中支路，走右边端口）
      { id: 'tp-fork-right', nodeId: N.fork, x: 280, y: 178, dir: 0 },
      { id: 'tp-D-in', nodeId: N.D, x: 360, y: 178, dir: 2 },
      // 分叉 → A（下支路，走底边端口）
      { id: 'tp-fork-bottom', nodeId: N.fork, x: 240, y: 206, dir: 1 },
      { id: 'tp-A-in', nodeId: N.A, x: 420, y: 280, dir: 3 },
      // A → C
      { id: 'tp-A-out', nodeId: N.A, x: 480, y: 306, dir: 0 },
      { id: 'tp-C-in', nodeId: N.C, x: 540, y: 306, dir: 2 },
      // B → 汇合（汇合顶边）
      { id: 'tp-B-out', nodeId: N.B, x: 480, y: 50, dir: 0 },
      { id: 'tp-join-B', nodeId: N.join, x: 745, y: 150, dir: 3 },
      // D → 汇合（汇合左边）
      { id: 'tp-D-out', nodeId: N.D, x: 480, y: 178, dir: 0 },
      { id: 'tp-join-D', nodeId: N.join, x: 720, y: 178, dir: 2 },
      // C → 汇合（汇合底边）
      { id: 'tp-C-out', nodeId: N.C, x: 660, y: 306, dir: 0 },
      { id: 'tp-join-C', nodeId: N.join, x: 790, y: 206, dir: 1 },
      // 汇合 → 出口
      { id: 'tp-join-out', nodeId: N.join, x: 830, y: 178, dir: 0 },
      { id: 'tp-exit-in', nodeId: N.exit, x: 900, y: 178, dir: 2 },
    ],
    relations: [
      { id: 'tr-1', sourcePortId: 'tp-entry-out', targetPortId: 'tp-fork-in' },
      { id: 'tr-2', sourcePortId: 'tp-fork-top', targetPortId: 'tp-B-in' },
      { id: 'tr-3', sourcePortId: 'tp-fork-right', targetPortId: 'tp-D-in' },
      { id: 'tr-4', sourcePortId: 'tp-fork-bottom', targetPortId: 'tp-A-in' },
      { id: 'tr-5', sourcePortId: 'tp-A-out', targetPortId: 'tp-C-in' },
      { id: 'tr-6', sourcePortId: 'tp-B-out', targetPortId: 'tp-join-B' },
      { id: 'tr-7', sourcePortId: 'tp-D-out', targetPortId: 'tp-join-D' },
      { id: 'tr-8', sourcePortId: 'tp-C-out', targetPortId: 'tp-join-C' },
      { id: 'tr-9', sourcePortId: 'tp-join-out', targetPortId: 'tp-exit-in' },
    ],
    execution: createTeachingExecutionConfig(strategy),
  };
}
