/**
 * 轨迹包导出：冻结定义 + 控制命令 + 事件轨迹 + 每刻容量采样 + 结局汇总，
 * 序列化为单个 JSON，可被 replay.ts 独立重放并逐刻复算容量/依赖/出口资格。
 */
import { ExecutionBundle, ExecutionDefinition, ExecutionDraftConfig, SessionState } from './types';
import { summarizeOutcome } from './definition';

export function buildBundle(s: SessionState, draftConfig: ExecutionDraftConfig, exportedAt: string): ExecutionBundle {
  const defMap = new Map<string, ExecutionDefinition>();
  for (const r of s.runs) defMap.set(r.definition.id, r.definition);
  return {
    format: 'flow-execution-trace/v1',
    exportedAt,
    draftConfig: structuredCloneSafe(draftConfig),
    definitions: [...defMap.values()],
    commands: s.commands.map((c) => ({ ...c })),
    events: s.events.map((e) => ({ ...e, data: e.data ? structuredCloneSafe(e.data) : undefined })),
    samples: s.samples.map((x) => ({ t: x.t, capacity: x.capacity, occupied: x.occupied, free: x.free, occupants: x.occupants.map((o) => ({ ...o })) })),
    session: s,
    outcome: summarizeOutcome(s),
  };
}

function structuredCloneSafe<T>(v: T): T {
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)) as T;
}

/** 浏览器下载 JSON 轨迹包 */
export function downloadBundle(bundle: ExecutionBundle, fileName: string): void {
  const json = JSON.stringify(bundle, null, 2);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 生成安全文件名 */
export function traceFileName(docName: string, at: Date): string {
  const stamp = `${at.getFullYear()}${String(at.getMonth() + 1).padStart(2, '0')}${String(at.getDate()).padStart(2, '0')}-${String(
    at.getHours(),
  ).padStart(2, '0')}${String(at.getMinutes()).padStart(2, '0')}${String(at.getSeconds()).padStart(2, '0')}`;
  const safe = docName.replace(/[^\w一-龥-]+/g, '_').slice(0, 40) || 'flow';
  return `${safe}-执行轨迹-${stamp}.json`;
}
