/**
 * 教学流程执行工作室：执行稿编辑（角色/耗时/匹配汇合/工位/策略）、
 * 确定性单步/事件/播放控制、多运行并发、汇合缺分支查看、任务时刻表、
 * 工位与逐刻容量、事件轨迹、导出与回放复核。
 *
 * 状态来源：ProjectStore.doc.execution（可撤销、随工程 IndexedDB 保存）
 * 与 ExecutionController.session（运行态，独立 localStorage 恢复时钟）。
 */
import { useEffect, useRef, useState } from 'react';
import type { ProjectStore } from '../../state/store';
import { useStore } from '../../state/useStore';
import { ExecutionController, useExecution } from '../../execution/ExecutionController';
import { compareReady, missingJoinBranches } from '../../execution/definition';
import type { ReplayReport } from '../../execution/replay';
import { NumberCommit } from '../fields';
import ExecGraphView, { buildRawGraphModel } from './ExecGraphView';
import { EXEC_ROLE_LABEL, EXEC_ROLES, RunState, TraceEvent, TraceEventKind } from '../../execution/types';

const TRACE_LABEL: Record<TraceEventKind, string> = {
  'run-started': '启动',
  'entry-fired': '入口闭合',
  'fork-fired': '分叉',
  'join-arrived': '汇合到达',
  'join-fired': '汇合放行',
  'exit-fired': '出口闭合',
  'task-ready': '任务就绪',
  'task-started': '任务开工',
  'task-completed': '任务完成',
  'task-canceled': '任务取消',
  'run-cancel-requested': '取消请求',
  'run-canceled': '运行取消',
  'run-succeeded': '运行成功',
  'run-deadlocked': '停滞',
};

function fmtT(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `t${v}`;
}

function statusLabel(status: string): string {
  return { pending: '未到达', ready: '等待工位', running: '占用中', done: '完成', canceled: '已取消' }[status] ?? status;
}

export default function ExecutionStudio({ store, exec }: { store: ProjectStore; exec: ExecutionController }) {
  useStore(store);
  useExecution(exec);
  const doc = store.doc;
  const cfg = exec.config;
  const draft = exec.draftResult;
  const run = exec.selectedRun;

  const viewDef = run ? run.definition : draft.ok ? draft.definition : undefined;
  const rawModel = !run && !draft.ok ? buildRawGraphModel(doc, cfg) : undefined;

  return (
    <div className="exec-studio" data-testid="exec-studio">
      {/* 左栏：执行稿配置 + 节点角色编辑 + 示例/导出 */}
      <aside className="panel panel-left exec-col">
        <section className="panel-section">
          <h2 className="panel-title">执行稿校验</h2>
          {draft.ok ? (
            <div className="exec-valid">✓ 单入口 / 单出口 DAG；任务一入一出；分叉与汇合完整嵌套匹配，可启动</div>
          ) : (
            <div className="exec-invalid">✕ 发现 {draft.issues.length} 个非法图问题，已拒绝启动（点击问题可定位节点）</div>
          )}
          {!draft.ok && (
            <ul className="exec-issue-list">
              {draft.issues.map((it, i) => (
                <li key={`${it.code}-${i}`} className="exec-issue" onClick={() => it.nodeId && exec.selectNode(it.nodeId)}>
                  <span className="exec-issue-code">{it.code}</span>
                  <span className="exec-issue-msg">{it.message}</span>
                </li>
              ))}
            </ul>
          )}
          {draft.warnings.length > 0 && (
            <ul className="exec-warning-list">
              {draft.warnings.slice(0, 4).map((w, i) => (
                <li key={`w-${i}`}>⚠ {w.message}</li>
              ))}
            </ul>
          )}
          <p className="hint">执行边直接取自编辑器中的有向关系（同一对节点的多条关系自动归并）；角色、耗时、匹配分叉都直接赋在基础节点上。</p>
        </section>

        <section className="panel-section">
          <h2 className="panel-title">工作位与排序策略</h2>
          <label className="field-label" htmlFor="exec-capacity">共享工作位总数 N（正整数；多次运行共享同一池）</label>
          <div className="penalty-row">
            <NumberCommit
              key={`cap-${cfg.capacity}`}
              value={cfg.capacity}
              min={1}
              max={9999}
              ariaLabel="工作位总数"
              disabled={exec.poolCapacityLocked}
              onCommit={(v) => exec.setCapacity(v)}
            />
            <span className="unit">
              池 {exec.session.capacity} 位 · 在用 {exec.session.stations.filter((st) => st.occupied).length}
            </span>
          </div>
          {exec.poolCapacityLocked && (
            <p className="hint exec-lock-hint">● 有运行中的流程，N 与策略对已开始运行已冻结；全部结束/取消并「重置会话」后可调整。新运行使用当前稿配置。</p>
          )}

          <label className="field-label">就绪任务选开工者（确定性，队列顺序=真实开工顺序）</label>
          <div className="preset-row">
            <button
              type="button"
              className={`chip-btn ${cfg.strategy === 'fifo' ? 'active' : ''}`}
              onClick={() => exec.setStrategy('fifo')}
              title="按就绪时刻 FIFO，同刻按冻结图稳定次序"
            >
              FIFO 先进先出
            </button>
            <button
              type="button"
              className={`chip-btn ${cfg.strategy === 'critical' ? 'active' : ''}`}
              onClick={() => exec.setStrategy('critical')}
              title="按忽略资源的剩余最长链优先"
            >
              关键链优先
            </button>
          </div>
          <p className="hint">
            {cfg.strategy === 'fifo'
              ? 'FIFO：就绪早的先排队，同刻按冻结图稳定次序（示例稳定序 B、D、A、C）。2 工位时 B、D 先开工，A 等到 t=6，C 接续，整次 t=15 结束。'
              : '关键链：按「忽略工位资源时，本任务到出口的剩余最长耗时」降序，平局按冻结稳定序。示例中 A→C 链权重 9 优先于 B/D=6，先开 A、B，整次 t=12 结束。两种策略都正确，本界面按所选策略真实分配工位。'}
          </p>
        </section>

        <NodeRoleEditor store={store} exec={exec} selectedNodeId={exec.selectedNodeId} />

        <section className="panel-section">
          <h2 className="panel-title">教学示例 · 导出 · 回放</h2>
          <button
            type="button"
            className="btn primary block"
            onClick={() => {
              if (window.confirm('载入教学示例将替换当前源工程（执行稿标注一并替换；已开始的运行仍使用各自冻结图，不受影响）。继续？')) {
                exec.loadTeachingSample(cfg.strategy);
              }
            }}
          >
            载入示例：B6 / D6 / A1→C8（2 工位）
          </button>
          <button type="button" className="btn block" onClick={() => exec.exportTrace()} disabled={exec.session.runs.length === 0}>
            ⬇ 导出可重放轨迹 JSON（冻结定义+事件+逐刻容量）
          </button>
          <button type="button" className="btn block" onClick={() => exec.verifyCurrentTrace()}>
            🔍 回放校验当前轨迹（逐刻复算）
          </button>
          <ImportReplay exec={exec} />
          <p className="hint">导出包可在任意环境用同一内核重放；复核会重新计算每刻容量、依赖推进与出口资格，并比对事件序列。</p>
        </section>
      </aside>

      {/* 中栏：控制条 + 图 + 轨迹 */}
      <section className="exec-center">
        <ControlBar exec={exec} />
        <div className="exec-graph-card">
          <div className="exec-graph-header">
            <span className="exec-graph-title">
              {run ? (
                <>
                  冻结执行图 · 运行 <b>{run.id}</b>（{RUN_STATUS_LABEL[run.status]}，策略 {run.definition.strategy === 'fifo' ? 'FIFO' : '关键链'}）
                </>
              ) : draft.ok ? (
                '当前执行稿（校验通过；启动后各运行冻结自己的图）'
              ) : (
                '源图与问题定位（红色为非法节点/关系）'
              )}
            </span>
            {run && (
              <button type="button" className="btn small ghost" onClick={() => exec.selectRun(null)}>
                查看当前编辑稿
              </button>
            )}
            <span className="exec-clock-pill">模拟时钟 t = {exec.session.clock}</span>
          </div>
          <ExecGraphView
            def={viewDef}
            raw={rawModel}
            run={run}
            clock={exec.session.clock}
            selectedNodeId={exec.selectedNodeId}
            onSelectNode={(id) => exec.selectNode(id)}
            issues={draft.ok ? [] : draft.issues}
          />
          <GraphLegend />
        </div>
        <TraceDock exec={exec} run={run} />
      </section>

      {/* 右栏：运行列表 + 汇合/时刻表/工位/容量/回放报告 */}
      <aside className="panel panel-right exec-col-right">
        <RunList exec={exec} draftOk={draft.ok} />
        {run && <RunDetail exec={exec} run={run} />}
        {exec.replayReport && <ReplayReport report={exec.replayReport} onClose={() => { exec.replayReport = null; exec.emit(); }} />}
      </aside>
    </div>
  );
}

const RUN_STATUS_LABEL: Record<RunState['status'], string> = {
  running: '进行中',
  succeeded: '已成功',
  canceled: '已取消',
  deadlocked: '停滞/死锁',
};

// ---------------- 控制条 ----------------

function ControlBar({ exec }: { exec: ExecutionController }) {
  const selectedRunning = exec.selectedRun?.status === 'running';
  return (
    <div className="exec-controlbar">
      <button type="button" className="btn primary" onClick={() => exec.startRun()} title="从当前执行稿构建冻结定义并启动一次运行">
        ▶ 启动运行
      </button>
      <button type="button" className="btn" onClick={() => exec.stepOnce()} title="推进一个模拟整数刻，严格按 完成→取消→零耗闭合→选工 四相位">
        单步 1 刻
      </button>
      <button type="button" className="btn" onClick={() => exec.nextEvent()} title="推进到下一个产生事件的整数刻（空秒也记录容量）">
        ⏭ 下一事件
      </button>
      <button type="button" className="btn" onClick={() => (exec.playing ? exec.pause() : exec.play())}>
        {exec.playing ? '⏸ 暂停' : '▶ 自动播放'}
      </button>
      <button type="button" className="btn accent" onClick={() => exec.runAll()} disabled={!exec.hasRunningRuns} title="连续推进到所有运行终态">
        ⏩ 跑完
      </button>
      <button type="button" className="btn danger exec-cancel-btn" onClick={() => exec.cancelRun()} disabled={!selectedRunning} title="取消选中运行：未完成任务与 token 终止，占用工位立即释放，其他运行继续">
        ■ 取消选中运行
      </button>
      <button
        type="button"
        className="btn ghost"
        onClick={() => {
          if (window.confirm('重置执行会话将清空全部运行、事件轨迹与模拟时钟（左侧执行稿标注保留）。继续？')) exec.resetSession();
        }}
      >
        ↺ 重置会话
      </button>
      <div className="exec-control-spacer" />
      <span className={`exec-session-pill status-${exec.session.status}`}>{SESSION_STATUS_LABEL[exec.session.status]}</span>
    </div>
  );
}

const SESSION_STATUS_LABEL: Record<string, string> = {
  idle: '会话空闲',
  running: '模拟进行中',
  settled: '全部到达出口',
  deadlocked: '存在停滞运行',
};

// ---------------- 节点角色编辑 ----------------

function NodeRoleEditor({ store, exec, selectedNodeId }: { store: ProjectStore; exec: ExecutionController; selectedNodeId: string | null }) {
  const doc = store.doc;
  const cfg = exec.config;
  const node = selectedNodeId ? doc.nodes.find((n) => n.id === selectedNodeId) ?? null : null;
  const ann = selectedNodeId ? cfg.annotations[selectedNodeId] : undefined;
  const forks = doc.nodes.filter((n) => cfg.annotations[n.id]?.role === 'fork');
  return (
    <section className="panel-section">
      <h2 className="panel-title">节点角色（直接赋给基础节点）</h2>
      {node ? (
        <div className="exec-node-editor">
          <div className="exec-selected-node">
            <code>{node.id}</code> {node.title}
          </div>
          <div className="role-seg">
            {EXEC_ROLES.map((r) => (
              <button
                key={r}
                type="button"
                className={`role-btn ${ann?.role === r ? 'active' : ''}`}
                onClick={() => store.setExecRole(node.id, r)}
              >
                {EXEC_ROLE_LABEL[r]}
              </button>
            ))}
          </div>
          {ann?.role === 'task' && (
            <>
              <label className="field-label">耗时（正整数模拟刻；非抢占独占工位）</label>
              <NumberCommit
                key={`dur-${node.id}-${ann.duration ?? 1}`}
                value={ann.duration ?? 1}
                min={1}
                max={100000}
                ariaLabel={`任务 ${node.id} 耗时`}
                onCommit={(v) => store.setExecDuration(node.id, v)}
              />
            </>
          )}
          {ann?.role === 'join' && (
            <>
              <label className="field-label">唯一匹配分叉（必须与该分叉出边一一对应）</label>
              <select
                className="field"
                value={ann.matchForkId ?? ''}
                aria-label={`汇合 ${node.id} 匹配分叉`}
                onChange={(e) => store.setExecJoinMatch(node.id, e.target.value || null)}
              >
                <option value="">— 请选择匹配分叉 —</option>
                {forks.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.id} · {f.title}
                  </option>
                ))}
              </select>
              {forks.length === 0 && <p className="hint exec-lock-hint">当前稿还没有分叉节点，请先把某个节点标为「并行分叉」。</p>}
            </>
          )}
          <p className="hint">修改只形成新执行稿；已经启动的运行继续使用启动时冻结的图。</p>
        </div>
      ) : (
        <p className="hint">
          点击中间 SVG 图中的节点进行赋值：入口/出口各一个；任务填正整数耗时；分叉一入多出；汇合选择唯一匹配分叉。
          需要新增节点、端口或连线时，切到顶栏「✎ 流程图编辑」。
        </p>
      )}
    </section>
  );
}

// ---------------- 导入回放 ----------------

function ImportReplay({ exec }: { exec: ExecutionController }) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="btn block" onClick={() => fileRef.current?.click()}>
        📂 导入轨迹包 JSON 并回放校验
      </button>
      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        style={{ display: 'none' }}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          const text = await file.text();
          exec.verifyBundleText(text);
          e.target.value = '';
        }}
      />
    </>
  );
}

// ---------------- 运行列表 ----------------

function RunList({ exec, draftOk }: { exec: ExecutionController; draftOk: boolean }) {
  const s = exec.session;
  return (
    <section className="panel-section">
      <h2 className="panel-title">运行列表（共享 {s.capacity} 工位）</h2>
      <button type="button" className="btn primary block" onClick={() => exec.startRun()} disabled={!draftOk}>
        ＋ 启动新运行（可多次并发）
      </button>
      {s.runs.length === 0 && (
        <p className="hint">
          尚无运行。载入教学示例后点「启动运行」，再点本按钮启动第二次运行：两次运行共享工位池，
          可在下方查看每个汇合各缺哪些分支。
        </p>
      )}
      <div className="run-cards">
        {s.runs.map((r) => {
          const done = r.completedTasks.length;
          const total = r.definition.nodes.filter((n) => n.role === 'task').length;
          const active = r.id === exec.selectedRunId;
          return (
            <div
              key={r.id}
              className={`run-card status-${r.status} ${active ? 'active' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => exec.selectRun(r.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') exec.selectRun(r.id);
              }}
            >
              <div className="run-card-head">
                <b>{r.id}</b>
                <span className={`run-status-pill status-${r.status}`}>{RUN_STATUS_LABEL[r.status]}</span>
              </div>
              <div className="run-card-meta">
                第 {r.seq} 次 · {r.definition.strategy === 'fifo' ? 'FIFO' : '关键链'} · 任务 {done}/{total}
              </div>
              <div className="run-card-meta">
                启动 {fmtT(r.startedAt)}
                {r.finishedAt !== null ? ` · 结束 ${fmtT(r.finishedAt)}（历时 ${r.finishedAt - r.startedAt}）` : ' · 进行中'}
              </div>
              {r.status === 'running' && (
                <button
                  type="button"
                  className="btn small danger"
                  onClick={(e) => {
                    e.stopPropagation();
                    exec.cancelRun(r.id);
                  }}
                >
                  ■ 取消该运行
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ---------------- 选中运行详情 ----------------

function RunDetail({ exec, run }: { exec: ExecutionController; run: RunState }) {
  const def = run.definition;
  const taskIds = def.nodeOrder.filter((id) => def.byId[id].role === 'task');
  const joinIds = def.nodeOrder.filter((id) => def.byId[id].role === 'join');
  return (
    <>
      <section className="panel-section">
        <h2 className="panel-title">汇合分支到达情况（{run.id}）</h2>
        {joinIds.length === 0 && <p className="hint">该定义没有汇合节点。</p>}
        {joinIds.map((jid) => {
          const forkId = def.joinMatch[jid];
          const branches = forkId ? def.branches[forkId] ?? [] : [];
          return (
            <div key={jid} className="join-block">
              <div className="join-head">
                <span>
                  汇合 <code>{jid}</code>「{def.byId[jid].title}」
                </span>
                <span className="join-match">匹配分叉 {forkId ?? '?'}</span>
              </div>
              <ul className="branch-list">
                {branches.map((b) => {
                  const arrival = run.joinArrivals[jid]?.find((a) => a.edgeId === b.terminalEdgeId);
                  const fired = run.firedZero.includes(jid);
                  return (
                    <li key={b.index} className={arrival ? 'branch arrived' : 'branch missing'}>
                      <span className="branch-mark">{arrival ? '✓' : '◷'}</span>
                      <span className="branch-label">
                        分支{b.index + 1}「{b.label}」
                      </span>
                      {fired || arrival ? (
                        <span className="branch-time">到达 {fmtT(arrival?.at)}</span>
                      ) : (
                        <span className="branch-missing-text">缺失 · 等待该分支</span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {run.status === 'deadlocked' && (
                <div className="exec-deadlock-note">该运行停滞：以下分支永远未齐，状态记为死锁而非成功。</div>
              )}
              {run.status === 'canceled' && <div className="exec-cancel-note">运行已取消，保留取消前的到达记录供查看。</div>}
            </div>
          );
        })}
        {/* 显式给出缺分支查询（与引擎/回放共用同一函数） */}
        {run.status === 'running' &&
          joinIds.map((jid) => {
            const missing = missingJoinBranches(def, run, jid);
            if (missing.length === 0) return null;
            return (
              <div key={`miss-${jid}`} className="join-missing-summary">
                {jid} 尚缺：{missing.map((b) => `分支${b.index + 1}「${b.label}」`).join('、')}
              </div>
            );
          })}
      </section>

      <section className="panel-section">
        <h2 className="panel-title">就绪队列（排序与真实选工同一比较器）</h2>
        <ReadyQueue exec={exec} run={run} />
      </section>

      <section className="panel-section">
        <h2 className="panel-title">任务实际时刻（不硬编码，全部由模拟计算）</h2>
        <div className="exec-table-wrap">
          <table className="exec-table">
            <thead>
              <tr>
                <th>任务</th>
                <th>耗</th>
                <th>就绪</th>
                <th>开工</th>
                <th>等待</th>
                <th>完成</th>
                <th>工位</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {taskIds.map((id) => {
                const n = def.byId[id];
                const t = run.timing[id];
                return (
                  <tr key={id} className={`task-row row-${t.status}`} onClick={() => exec.selectNode(id)} title={`${n.id}「${n.title}」`}>
                    <td className="task-id">{id}</td>
                    <td>{n.duration}</td>
                    <td>{fmtT(t.readyAt)}</td>
                    <td>{fmtT(t.startAt)}</td>
                    <td>{t.wait === null ? '—' : `${t.wait}`}</td>
                    <td>{fmtT(t.endAt)}</td>
                    <td>{t.stationId ?? '—'}</td>
                    <td>
                      <span className={`task-status-pill status-${t.status}`}>{statusLabel(t.status)}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="hint">等待 = 开工时刻 − 就绪时刻；工位为共享池中的稳定编号（st1、st2…），任务非抢占、独占一位。</p>
      </section>

      <section className="panel-section">
        <h2 className="panel-title">共享工作位占用（全会话）</h2>
        <div className="station-grid">
          {exec.session.stations.map((st) => (
            <div key={st.id} className={`station-cell ${st.occupied ? 'occupied' : 'free'}`}>
              <b>{st.id}</b>
              {st.occupied ? (
                <>
                  <span className="station-occ">{st.runId} · {st.nodeId}</span>
                  <span className="station-end">
                    {fmtT(st.startAt)}→{fmtT(st.endAt)}
                  </span>
                </>
              ) : (
                <span className="station-free">空闲</span>
              )}
            </div>
          ))}
        </div>
        <CapacityStrip exec={exec} />
      </section>
    </>
  );
}

/** 就绪队列：用与引擎 phase4 完全相同的 compareReady 排序，展示谁在等工位 */
function ReadyQueue({ exec, run }: { exec: ExecutionController; run: RunState }) {
  const ordered = [...run.readyQueue].sort((a, b) => compareReady(run.definition, a, b));
  const freeNow = exec.session.stations.filter((st) => !st.occupied).length;
  return (
    <>
      {ordered.length === 0 ? (
        <p className="hint">队列空：没有已就绪但未开工的任务（任务要么未就绪、要么正在占用工位）。</p>
      ) : (
        <ol className="ready-queue">
          {ordered.map((q, i) => (
            <li key={q.nodeId} className={i < freeNow ? 'rq-next' : 'rq-wait'}>
              <span className="rq-pos">{i + 1}</span>
              <code>{q.nodeId}</code>
              <span className="rq-title">{run.definition.byId[q.nodeId].title}</span>
              <span className="rq-ready">就绪 {fmtT(q.readyAt)}</span>
              <span className="rq-state">{i < freeNow ? '空闲工位可开工' : '等待工位'}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="hint">
        排序规则：{run.definition.strategy === 'fifo' ? 'FIFO（就绪时刻升序，同刻按冻结图稳定序）' : '关键链（剩余最长链降序，平局按稳定序）'}。
        每个整数刻只按当前空闲工位数放行队列前缀，其余任务真实等待——队列外观与实际开工一致。
      </p>
    </>
  );
}

/** 逐刻容量条：每个格子一个整数刻，颜色深浅表示占用比例 */
function CapacityStrip({ exec }: { exec: ExecutionController }) {
  const samples = exec.session.samples;
  const stride = samples.length > 160 ? Math.ceil(samples.length / 160) : 1;
  const shown = stride === 1 ? samples : samples.filter((_, i) => i % stride === 0);
  return (
    <div className="capacity-strip-block">
      <div className="capacity-strip-head">
        <span>每刻容量（{samples.length} 个刻采样{stride > 1 ? `，抽显` : ''}）</span>
        <span className="capacity-legend">
          <i className="cap-free" /> 空闲 <i className="cap-busy" /> 占用
        </span>
      </div>
      <div className="capacity-strip">
        {shown.map((s) => {
          const ratio = s.capacity ? s.occupied / s.capacity : 0;
          return (
            <div
              key={s.t}
              className="cap-cell"
              style={{ background: ratio === 0 ? '#e2e8f0' : ratio < 1 ? '#93c5fd' : '#2563eb' }}
              title={`t=${s.t}：占用 ${s.occupied}/${s.capacity}；${s.occupants.map((o) => `${o.stationId}=${o.runId}:${o.nodeId}`).join('，') || '无'}`}
            />
          );
        })}
        {shown.length === 0 && <span className="hint">尚未产生刻采样。</span>}
      </div>
    </div>
  );
}

// ---------------- 回放报告 ----------------

function ReplayReport({ report, onClose }: { report: ReplayReport; onClose: () => void }) {
  return (
    <section className="panel-section replay-report">
      <h2 className="panel-title">回放复核报告</h2>
      <div className={report.ok ? 'replay-ok' : 'replay-bad'}>
        {report.ok ? '✓ 独立重放与导出轨迹逐事件一致' : '✕ 重放与轨迹存在差异'}
      </div>
      <div className="replay-meta">
        原事件 {report.eventCount} 条 · 重算 {report.recomputedEventCount} 条 · 最大刻 t={report.maxTick}
      </div>
      <div className="replay-outcome">
        结局：成功 {report.outcome.successCount} · 取消 {report.outcome.canceledCount} · 死锁 {report.outcome.deadlockedCount}
      </div>
      <ul className="replay-qual">
        {report.exitQualification.map((q) => (
          <li key={q.runId} className={q.reachedExit ? 'qual-ok' : 'qual-bad'}>
            {q.runId}：{q.reachedExit ? '到达唯一出口 ✓' : `未到出口（${q.status}），不计成功`}
          </li>
        ))}
      </ul>
      {report.mismatches.length > 0 && (
        <ul className="exec-issue-list">
          {report.mismatches.slice(0, 6).map((m, i) => (
            <li key={i} className="exec-issue">
              <span className="exec-issue-code">DIFF</span>
              <span className="exec-issue-msg">{m}</span>
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="btn small ghost" onClick={onClose}>
        关闭报告
      </button>
    </section>
  );
}

// ---------------- 事件轨迹 dock ----------------

function TraceDock({ exec, run }: { exec: ExecutionController; run: RunState | null }) {
  const [onlySelected, setOnlySelected] = useState(true);
  const scrollRef = useRef<HTMLDivElement>(null);
  const events: TraceEvent[] = exec.session.events.filter((e) => !onlySelected || !run || e.runId === run.id);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [exec.tick, onlySelected, run?.id]);
  return (
    <section className="exec-trace-dock">
      <header className="exec-trace-head">
        <h2 className="panel-title">事件轨迹（独立追加状态）</h2>
        <label className="trace-filter">
          <input type="checkbox" checked={onlySelected} onChange={(e) => setOnlySelected(e.target.checked)} />
          仅看选中运行{run ? ` ${run.id}` : ''}
        </label>
        <span className="trace-count">{events.length} 条</span>
      </header>
      <div className="exec-trace-list" ref={scrollRef}>
        {events.length === 0 && <div className="hint" style={{ padding: 8 }}>暂无事件：启动运行后，这里按模拟时刻记录开工/完成/汇合到达/取消等全部轨迹。</div>}
        {events.map((e) => (
          <div key={e.seq} className={`trace-row trace-${e.kind}`}>
            <span className="trace-seq">#{e.seq}</span>
            <span className="trace-t">t={e.t}</span>
            {e.runId && <span className="trace-run">{e.runId}</span>}
            <span className={`trace-kind kind-${e.kind}`}>{TRACE_LABEL[e.kind]}</span>
            <span className="trace-msg">{e.message}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function GraphLegend() {
  return (
    <div className="exec-legend">
      <span><i className="lg-dot" style={{ background: '#ffffff', border: '1.8px solid #94a3b8' }} />任务</span>
      <span><i className="lg-dot" style={{ background: '#dbeafe', border: '1.8px solid #2563eb' }} />分叉</span>
      <span><i className="lg-dot" style={{ background: '#fef3c7', border: '1.8px solid #d97706' }} />汇合</span>
      <span><i className="lg-dot" style={{ background: '#d1fae5', border: '1.8px solid #059669' }} />入口/出口</span>
      <span><i className="lg-dot" style={{ background: '#16a34a' }} />已完成</span>
      <span><i className="lg-dot" style={{ background: '#dc2626' }} />取消/问题</span>
      <span><i className="lg-token" />token（颜色=分叉上下文）</span>
    </div>
  );
}
