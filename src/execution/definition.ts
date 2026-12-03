/**
 * 执行稿构建与图校验：把源图基础节点 + 角色标注冻结为 ExecutionDefinition。
 *
 * 接纳规则（题目硬性要求，全部为确定性结构检查，不做随机遍历）：
 * - 每次执行只接纳「单入口 + 单出口」的有向无环图；
 * - 任务一入一出且耗时为正整数；入口零入一出；出口一入零出；
 * - 分叉一入多出（≥2）；汇合一入多（≥2）一出，且指定唯一匹配分叉；
 * - 每个分叉的各分支必须完整嵌套、在其匹配汇合会合；分支不得交叉串入兄弟、
 *   不得绕过匹配汇合；汇合入边与分叉出边一一对应；
 * - 任何非法图都带 nodeId / edgeId / relationIds 定位，构建结果 ok:false 拒绝启动。
 */
import {
  BranchDef,
  BuildDefinitionInput,
  BuildResult,
  ExecAnnotation,
  ExecEdgeDef,
  ExecNodeDef,
  ExecutionDefinition,
  ExecutionDraftConfig,
  GraphIssue,
  SessionOutcome,
  SessionState,
  StrategyId,
} from './types';

export function normalizeStrategy(v: unknown): StrategyId {
  return v === 'fifo' ? 'fifo' : 'critical';
}

/** 规整/校验来自持久化或 UI 的执行配置；非法值回退默认并由构建器报错 */
export function sanitizeExecutionConfig(raw: unknown): ExecutionDraftConfig | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const capacity = typeof r.capacity === 'number' && Number.isInteger(r.capacity) ? r.capacity : NaN;
  const strategy = normalizeStrategy(r.strategy);
  const annotations: ExecutionDraftConfig['annotations'] = {};
  if (typeof r.annotations === 'object' && r.annotations !== null) {
    for (const [nodeId, annRaw] of Object.entries(r.annotations as Record<string, unknown>)) {
      if (typeof annRaw !== 'object' || annRaw === null) continue;
      const a = annRaw as Record<string, unknown>;
      if (typeof a.role !== 'string' || !['entry', 'exit', 'task', 'fork', 'join'].includes(a.role)) {
        continue;
      }
      const ann: ExecAnnotation = { role: a.role as ExecAnnotation['role'] };
      if (typeof a.duration === 'number' && Number.isFinite(a.duration)) ann.duration = a.duration;
      if (typeof a.matchForkId === 'string') ann.matchForkId = a.matchForkId;
      annotations[nodeId] = ann;
    }
  }
  return { capacity: Number.isInteger(capacity) ? capacity : 2, strategy, annotations };
}

function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

interface RegionWalk {
  members: Set<string>;
  terminalEdges: string[];
  edges: Set<string>;
}

/** 从分支首节点做受限 DFS：遇到匹配汇合 J 只收边不展开；返回区域节点/边/终端边 */
function walkBranchRegion(
  headId: string,
  joinId: string,
  def: Pick<ExecutionDefinition, 'outEdges' | 'edgeById'>,
): RegionWalk {
  const members = new Set<string>();
  const edges = new Set<string>();
  const terminalEdges: string[] = [];
  const stack = [headId];
  const seenNodes = new Set<string>();
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === joinId || seenNodes.has(cur)) continue;
    seenNodes.add(cur);
    members.add(cur);
    for (const eid of def.outEdges[cur] ?? []) {
      edges.add(eid);
      const e = def.edgeById[eid];
      if (e.to === joinId) {
        terminalEdges.push(eid);
        continue;
      }
      if (!seenNodes.has(e.to)) stack.push(e.to);
    }
  }
  return { members, terminalEdges, edges };
}

export function buildExecutionDefinition(input: BuildDefinitionInput): BuildResult {
  const issues: GraphIssue[] = [];
  const warnings: GraphIssue[] = [];
  const cfg = input.config;

  // ---- 0. 资源参数 ----
  const capacity = cfg?.capacity;
  if (!Number.isInteger(capacity) || capacity < 1) {
    issues.push({
      code: 'BAD_CAPACITY',
      message: `工作位总数必须是正整数（当前值：${String(capacity)}）`,
    });
  }
  const strategy: StrategyId = cfg?.strategy === 'fifo' || cfg?.strategy === 'critical'
    ? cfg.strategy
    : normalizeStrategy(cfg?.strategy);

  // ---- 1. 节点与标注 ----
  const execNodes: ExecNodeDef[] = [];
  const byId: Record<string, ExecNodeDef> = {};
  for (const n of input.nodes) {
    const ann = cfg.annotations?.[n.id] ?? n.annotation;
    if (!ann) {
      warnings.push({
        code: 'NODE_UNANNOTATED',
        message: `节点 ${n.id}「${n.title}」未赋执行角色，不纳入本次执行稿`,
        nodeId: n.id,
      });
      continue;
    }
    if (!['entry', 'exit', 'task', 'fork', 'join'].includes(ann.role)) {
      issues.push({
        code: 'BAD_ROLE',
        message: `节点 ${n.id}「${n.title}」的执行角色非法：${String(ann.role)}`,
        nodeId: n.id,
      });
      continue;
    }
    let duration = 0;
    if (ann.role === 'task') {
      const d = ann.duration;
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 1) {
        issues.push({
          code: 'BAD_DURATION',
          message: `任务节点 ${n.id}「${n.title}」的耗时必须是正整数（当前：${String(d)}）`,
          nodeId: n.id,
        });
      } else {
        duration = d;
      }
    }
    const node: ExecNodeDef = {
      id: n.id,
      title: n.title,
      x: n.x,
      y: n.y,
      w: n.w,
      h: n.h,
      role: ann.role,
      duration,
      matchForkId: ann.role === 'join' && typeof ann.matchForkId === 'string' ? ann.matchForkId : null,
      stableIndex: execNodes.length,
    };
    execNodes.push(node);
    byId[node.id] = node;
  }

  if (execNodes.length === 0) {
    issues.push({ code: 'EMPTY_DRAFT', message: '执行稿中没有任何已赋角色的基础节点；请先在节点上指定入口/出口/任务/分叉/汇合' });
    return { ok: false, issues, warnings };
  }

  // ---- 2. 边与邻接（仅保留两端都在执行稿内的边） ----
  const edges: ExecEdgeDef[] = [];
  const edgeById: Record<string, ExecEdgeDef> = {};
  const outEdges: Record<string, string[]> = {};
  const inEdges: Record<string, string[]> = {};
  for (const n of execNodes) {
    outEdges[n.id] = [];
    inEdges[n.id] = [];
  }
  const usedEdgeIds = new Set<string>();
  for (const raw of input.edges) {
    if (!byId[raw.from] || !byId[raw.to]) {
      warnings.push({
        code: 'EDGE_OUTSIDE_DRAFT',
        message: `关系 ${raw.relationIds?.join('、') ?? raw.id} 连接的节点未全部纳入执行稿，已忽略`,
        edgeId: raw.id,
        relationIds: raw.relationIds,
      });
      continue;
    }
    const id = usedEdgeIds.has(raw.id) ? `${raw.id}#${edges.length}` : raw.id;
    usedEdgeIds.add(raw.id);
    const edge: ExecEdgeDef = {
      id,
      from: raw.from,
      to: raw.to,
      relationIds: raw.relationIds ?? [raw.id],
      forkBranchIndex: -1,
    };
    edges.push(edge);
    edgeById[id] = edge;
    outEdges[raw.from].push(id);
    inEdges[raw.to].push(id);
  }

  const entries = execNodes.filter((n) => n.role === 'entry');
  const exits = execNodes.filter((n) => n.role === 'exit');
  const forks = execNodes.filter((n) => n.role === 'fork');
  const joins = execNodes.filter((n) => n.role === 'join');

  // ---- 3. 入口/出口唯一性 ----
  if (entries.length === 0) {
    issues.push({ code: 'NO_ENTRY', message: '执行图必须恰有一个入口节点（当前没有任何节点标为入口）' });
  }
  if (entries.length > 1) {
    for (const e of entries) {
      issues.push({ code: 'MULTIPLE_ENTRY', message: `只能有一个入口，节点 ${e.id}「${e.title}」也是入口`, nodeId: e.id });
    }
  }
  if (exits.length === 0) {
    issues.push({ code: 'NO_EXIT', message: '执行图必须恰有一个出口节点（当前没有任何节点标为出口）' });
  }
  if (exits.length > 1) {
    for (const x of exits) {
      issues.push({ code: 'MULTIPLE_EXIT', message: `只能有一个出口，节点 ${x.id}「${x.title}」也是出口`, nodeId: x.id });
    }
  }

  // ---- 4. 各角色元数（一入一出 / 一入多出 / 多入一出） ----
  const relOf = (eid: string): string[] => edgeById[eid]?.relationIds ?? [];
  for (const n of execNodes) {
    const ins = inEdges[n.id];
    const outs = outEdges[n.id];
    const locate = (eids: string[]) => ({ relationIds: eids.flatMap(relOf) });
    switch (n.role) {
      case 'entry':
        if (ins.length !== 0) {
          issues.push({ code: 'ENTRY_HAS_INPUT', message: `入口 ${n.id}「${n.title}」不能有入边（当前 ${ins.length} 条）`, nodeId: n.id, ...locate(ins) });
        }
        if (outs.length !== 1) {
          issues.push({ code: 'ENTRY_OUT_ARITY', message: `入口 ${n.id}「${n.title}」必须恰好一条出边（当前 ${outs.length} 条）`, nodeId: n.id, ...locate(outs) });
        }
        break;
      case 'exit':
        if (ins.length !== 1) {
          issues.push({ code: 'EXIT_IN_ARITY', message: `出口 ${n.id}「${n.title}」必须恰好一条入边（当前 ${ins.length} 条）`, nodeId: n.id, ...locate(ins) });
        }
        if (outs.length !== 0) {
          issues.push({ code: 'EXIT_HAS_OUTPUT', message: `出口 ${n.id}「${n.title}」不能有出边（当前 ${outs.length} 条）`, nodeId: n.id, ...locate(outs) });
        }
        break;
      case 'task':
        if (ins.length !== 1) {
          issues.push({ code: 'TASK_IN_ARITY', message: `任务 ${n.id}「${n.title}」必须一入（当前 ${ins.length} 条入边；多入请用汇合）`, nodeId: n.id, ...locate(ins) });
        }
        if (outs.length !== 1) {
          issues.push({ code: 'TASK_OUT_ARITY', message: `任务 ${n.id}「${n.title}」必须一出（当前 ${outs.length} 条出边；多出请用分叉）`, nodeId: n.id, ...locate(outs) });
        }
        break;
      case 'fork':
        if (ins.length !== 1) {
          issues.push({ code: 'FORK_IN_ARITY', message: `分叉 ${n.id}「${n.title}」必须一入（当前 ${ins.length} 条）`, nodeId: n.id, ...locate(ins) });
        }
        if (outs.length < 2) {
          issues.push({ code: 'FORK_OUT_ARITY', message: `分叉 ${n.id}「${n.title}」必须至少两条出边（当前 ${outs.length} 条）`, nodeId: n.id, ...locate(outs) });
        }
        break;
      case 'join':
        if (ins.length < 2) {
          issues.push({ code: 'JOIN_IN_ARITY', message: `汇合 ${n.id}「${n.title}」必须至少两条入边（当前 ${ins.length} 条）`, nodeId: n.id, ...locate(ins) });
        }
        if (outs.length !== 1) {
          issues.push({ code: 'JOIN_OUT_ARITY', message: `汇合 ${n.id}「${n.title}」必须恰好一条出边（当前 ${outs.length} 条）`, nodeId: n.id, ...locate(outs) });
        }
        break;
    }
  }

  // ---- 5. 汇合唯一匹配分叉 / 分叉被唯一汇合引用 ----
  const joinMatch: Record<string, string> = {};
  const forkJoin: Record<string, string> = {};
  for (const j of joins) {
    const fId = j.matchForkId;
    if (!fId) {
      issues.push({ code: 'JOIN_NO_MATCH', message: `汇合 ${j.id}「${j.title}」未指定匹配分叉（每个汇合必须唯一指定一个分叉）`, nodeId: j.id });
      continue;
    }
    const f = byId[fId];
    if (!f) {
      issues.push({ code: 'JOIN_MATCH_MISSING', message: `汇合 ${j.id}「${j.title}」指定的匹配分叉 ${fId} 不存在或未赋角色`, nodeId: j.id });
      continue;
    }
    if (f.role !== 'fork') {
      issues.push({ code: 'JOIN_MATCH_NOT_FORK', message: `汇合 ${j.id}「${j.title}」匹配的 ${fId}「${f.title}」不是分叉节点`, nodeId: j.id });
      continue;
    }
    joinMatch[j.id] = fId;
  }
  for (const f of forks) {
    const matched = joins.filter((j) => j.matchForkId === f.id);
    if (matched.length === 0) {
      issues.push({ code: 'FORK_NO_JOIN', message: `分叉 ${f.id}「${f.title}」没有任何汇合把它指定为匹配分叉`, nodeId: f.id });
    } else if (matched.length > 1) {
      for (const j of matched) {
        issues.push({ code: 'FORK_MULTIPLE_JOIN', message: `分叉 ${f.id}「${f.title}」被多个汇合匹配：${matched.map((x) => x.id).join('、')}（一个分叉只能对应唯一汇合）`, nodeId: j.id });
      }
    } else {
      forkJoin[f.id] = matched[0].id;
    }
  }
  // 分叉出边数与匹配汇合入边数必须一致（分支一一对应）
  for (const [fId, jId] of Object.entries(forkJoin)) {
    const fOut = outEdges[fId] ?? [];
    const jIn = inEdges[jId] ?? [];
    if (fOut.length !== jIn.length) {
      issues.push({
        code: 'FORK_JOIN_ARITY',
        message: `分叉 ${fId} 有 ${fOut.length} 条分支出边，但其匹配汇合 ${jId} 有 ${jIn.length} 条入边；分支必须与汇合入边一一对应`,
        nodeId: jId,
        relationIds: [...fOut.flatMap(relOf), ...jIn.flatMap(relOf)],
      });
    }
  }

  // ---- 6. 有向无环（Kahn） ----
  const indeg = new Map<string, number>(execNodes.map((n) => [n.id, inEdges[n.id].length]));
  const queue = execNodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  const kahnOrder: string[] = [];
  while (queue.length) {
    const cur = queue.shift()!;
    kahnOrder.push(cur);
    for (const eid of outEdges[cur] ?? []) {
      const e = edgeById[eid];
      const d = (indeg.get(e.to) ?? 1) - 1;
      indeg.set(e.to, d);
      if (d === 0) queue.push(e.to);
    }
  }
  if (kahnOrder.length !== execNodes.length) {
    const cycleNodes = execNodes.filter((n) => !kahnOrder.includes(n.id)).map((n) => n.id);
    issues.push({
      code: 'CYCLE',
      message: `执行图存在有向环（涉及节点 ${cycleNodes.join('、')}）；执行稿只接纳 DAG`,
      nodeId: cycleNodes[0],
      relationIds: cycleNodes.flatMap((id) => inEdges[id] ?? []).flatMap(relOf),
    });
  }

  // ---- 7. 可达性：从入口全可达、所有节点可达出口 ----
  if (entries.length === 1) {
    const seen = new Set<string>([entries[0].id]);
    const stack = [entries[0].id];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const eid of outEdges[cur] ?? []) {
        const to = edgeById[eid].to;
        if (!seen.has(to)) {
          seen.add(to);
          stack.push(to);
        }
      }
    }
    for (const n of execNodes) {
      if (!seen.has(n.id)) {
        issues.push({ code: 'UNREACHABLE_FROM_ENTRY', message: `节点 ${n.id}「${n.title}」从入口不可达，是孤立/旁路节点`, nodeId: n.id });
      }
    }
  }
  if (exits.length === 1) {
    const seen = new Set<string>([exits[0].id]);
    const stack = [exits[0].id];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const eid of inEdges[cur] ?? []) {
        const from = edgeById[eid].from;
        if (!seen.has(from)) {
          seen.add(from);
          stack.push(from);
        }
      }
    }
    for (const n of execNodes) {
      if (!seen.has(n.id)) {
        issues.push({ code: 'CANNOT_REACH_EXIT', message: `节点 ${n.id}「${n.title}」无法沿有向边到达唯一出口`, nodeId: n.id });
      }
    }
  }

  // 基础结构已明显非法时，嵌套解析仍可运行以收集更多定位，但不产出定义
  const structuralFatal = issues.some((i) =>
    ['NO_ENTRY', 'MULTIPLE_ENTRY', 'NO_EXIT', 'MULTIPLE_EXIT', 'CYCLE', 'EMPTY_DRAFT', 'BAD_CAPACITY'].includes(i.code),
  );

  // ---- 8. 分叉/汇合嵌套与分支完整性（确定性递归下降，不做随机遍历） ----
  const branches: Record<string, BranchDef[]> = {};
  const visitedStructure = new Set<string>();

  const parseSequence = (startId: string, boundaryId: string, depth: number): void => {
    let cur = startId;
    let guard = 0;
    while (true) {
      if (++guard > execNodes.length * 6 + 20) {
        issues.push({ code: 'STRUCTURE_GUARD', message: '嵌套结构解析超出保护上限，图可能存在异常交叉', nodeId: cur });
        return;
      }
      const n = byId[cur];
      if (!n) {
        issues.push({ code: 'DANGLING_NODE', message: `边指向不存在的节点 ${cur}`, nodeId: cur });
        return;
      }
      visitedStructure.add(cur);
      if (cur === boundaryId) return;
      if (n.role === 'exit') {
        issues.push({
          code: 'BRANCH_BYPASS_EXIT',
          message: `分支在匹配汇合 ${boundaryId} 会合之前就到达出口 ${cur}「${n.title}」，属于绕过汇合`,
          nodeId: cur,
          edgeId: inEdges[cur]?.[0],
          relationIds: (inEdges[cur] ?? []).flatMap((eid) => edgeById[eid]?.relationIds ?? []),
        });
        return;
      }
      if (n.role === 'join') {
        issues.push({
          code: 'JOIN_NESTING_MISMATCH',
          message: `分支行进中遇到汇合 ${cur}「${n.title}」，但该分支应在其匹配汇合 ${boundaryId} 会合；分叉/汇合嵌套不匹配或分支交叉串入`,
          nodeId: cur,
          relationIds: inEdges[cur].flatMap(relOf),
        });
        return;
      }
      if (n.role === 'fork') {
        const jId = forkJoin[cur];
        if (!jId) return; // 已在第 5 步报错
        const fOut = outEdges[cur] ?? [];
        const branchDefs: BranchDef[] = [];
        const regionMembersByBranch: Set<string>[] = [];
        const claimedTerminalEdges = new Map<string, number>(); // terminalEdgeId -> branchIndex

        for (let i = 0; i < fOut.length; i++) {
          const eid = fOut[i];
          const e = edgeById[eid];
          e.forkBranchIndex = i;
          const headId = e.to;
          // 递归解析该分支必须恰好走到匹配汇合 jId
          parseSequence(headId, jId, depth + 1);

          const region = walkBranchRegion(headId, jId, { outEdges, edgeById });
          regionMembersByBranch.push(region.members);

          if (region.terminalEdges.length !== 1) {
            issues.push({
              code: 'BRANCH_TERMINAL_COUNT',
              message: `分叉 ${cur} 的第 ${i + 1} 条分支（首节点 ${headId}）应有且仅有一条边汇入匹配汇合 ${jId}，实际找到 ${region.terminalEdges.length} 条`,
              nodeId: jId,
              edgeId: eid,
              relationIds: [eid, ...region.terminalEdges].flatMap(relOf),
            });
          }
          const termEdgeId = region.terminalEdges[0];
          if (termEdgeId) {
            const prev = claimedTerminalEdges.get(termEdgeId);
            if (prev !== undefined) {
              issues.push({
                code: 'BRANCH_CROSS_TERMINAL',
                message: `汇合 ${jId} 的入边 ${termEdgeId} 同时被分叉 ${cur} 的第 ${prev + 1} 与第 ${i + 1} 条分支使用，分支交叉串入`,
                edgeId: termEdgeId,
                relationIds: relOf(termEdgeId),
              });
            }
            claimedTerminalEdges.set(termEdgeId, i);
            const te = edgeById[termEdgeId];
            te.joinBranchIndex = i;
            const head = byId[headId];
            branchDefs.push({
              forkId: cur,
              joinId: jId,
              index: i,
              edgeId: eid,
              headNodeId: headId,
              terminalEdgeId: termEdgeId,
              terminalNodeId: te.from,
              memberNodeIds: [...region.members],
              label: head ? head.title : headId,
            });
          } else {
            branchDefs.push({
              forkId: cur,
              joinId: jId,
              index: i,
              edgeId: eid,
              headNodeId: headId,
              terminalEdgeId: '',
              terminalNodeId: '',
              memberNodeIds: [...region.members],
              label: byId[headId]?.title ?? headId,
            });
          }

          // 分支区域向外的任何边都必须是进入匹配汇合的终端边（否则交叉/绕过）
          for (const m of region.members) {
            for (const meid of outEdges[m] ?? []) {
              const me = edgeById[meid];
              if (me.to === jId) continue;
              if (region.members.has(me.to)) continue;
              issues.push({
                code: 'BRANCH_BYPASS_EDGE',
                message: `分叉 ${cur} 第 ${i + 1} 条分支中的节点 ${m} 经关系 ${me.relationIds.join('、')} 连到分支区域外的 ${me.to}（${byId[me.to]?.role ?? '?'}）；分支不得串入兄弟分支或绕过匹配汇合 ${jId}`,
                nodeId: m,
                edgeId: meid,
                relationIds: me.relationIds,
              });
            }
          }
        }

        // 分支成员两两不相交
        for (let i = 0; i < regionMembersByBranch.length; i++) {
          for (let k = i + 1; k < regionMembersByBranch.length; k++) {
            const inter = [...regionMembersByBranch[i]].filter((x) => regionMembersByBranch[k].has(x));
            if (inter.length) {
              issues.push({
                code: 'BRANCH_OVERLAP',
                message: `分叉 ${cur} 的第 ${i + 1} 与第 ${k + 1} 条分支共享节点 ${inter.join('、')}，分支必须互不交叉`,
                nodeId: inter[0],
              });
            }
          }
        }

        // 汇合的每条入边都必须被某条分支终端覆盖（一一对应）
        for (const jeid of inEdges[jId] ?? []) {
          if (!claimedTerminalEdges.has(jeid)) {
            issues.push({
              code: 'JOIN_EDGE_NOT_BRANCH',
              message: `汇合 ${jId} 的入边 ${jeid}（来自 ${edgeById[jeid].from}）不属于匹配分叉 ${cur} 的任何分支终端`,
              edgeId: jeid,
              relationIds: relOf(jeid),
            });
          }
        }
        branches[cur] = branchDefs;

        // 闭合块之后沿汇合唯一出边继续外层序列
        const jOut = outEdges[jId] ?? [];
        if (jOut.length === 1) {
          cur = edgeById[jOut[0]].to;
          continue;
        }
        return;
      }
      // entry / task：唯一后继
      const outs = outEdges[cur] ?? [];
      if (outs.length !== 1) return; // 元数问题已记录
      cur = edgeById[outs[0]].to;
    }
  };

  if (entries.length === 1 && exits.length === 1 && !structuralFatal) {
    parseSequence(entries[0].id, exits[0].id, 0);
    for (const n of execNodes) {
      if (!visitedStructure.has(n.id) && !issues.some((i) => i.nodeId === n.id)) {
        issues.push({ code: 'STRUCTURE_UNVISITED', message: `节点 ${n.id}「${n.title}」未被入口→出口的结构化嵌套序列覆盖`, nodeId: n.id });
      }
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues, warnings };
  }

  // ---- 9. 组装冻结定义 ----
  const fingerprintSource = JSON.stringify({
    nodes: execNodes.map((n) => [n.id, n.role, n.duration, n.matchForkId, n.x, n.y, n.w, n.h]),
    edges: edges.map((e) => [e.id, e.from, e.to, e.relationIds]),
  });
  const fingerprint = `fp-${fnv1a(fingerprintSource)}`;
  const definition: ExecutionDefinition = {
    id: input.defId ?? `def-${fnv1a(JSON.stringify({ ...input.config, fingerprintSource }))}`,
    name: input.name ?? '教学流程执行稿',
    strategy,
    capacity: capacity >= 1 ? capacity : 1,
    nodes: execNodes,
    edges,
    nodeOrder: execNodes.map((n) => n.id),
    byId,
    edgeById,
    outEdges,
    inEdges,
    joinMatch,
    forkJoin,
    branches,
    criticalPriority: {},
    fingerprint,
  };

  // ---- 10. 忽略资源的剩余最长链权重（critical 策略键） ----
  const memo = new Map<string, number>();
  const priorityOf = (id: string, stack: Set<string>): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return 0; // 理论上无环才到这里
    stack.add(id);
    const n = byId[id];
    const selfWeight = n.role === 'task' ? n.duration : 0;
    let tail = 0;
    for (const eid of outEdges[id] ?? []) {
      tail = Math.max(tail, priorityOf(edgeById[eid].to, stack));
    }
    stack.delete(id);
    const v = selfWeight + tail;
    memo.set(id, v);
    definition.criticalPriority[id] = v;
    return v;
  };
  for (const n of execNodes) priorityOf(n.id, new Set());

  return { ok: true, definition, issues: [], warnings };
}

/** 就绪排序比较器：返回负值表示 a 应排在 b 前（与引擎选工、UI 队列展示共用） */
export function compareReady(
  def: ExecutionDefinition,
  a: { nodeId: string; readyAt: number; enqueueSeq?: number },
  b: { nodeId: string; readyAt: number; enqueueSeq?: number },
): number {
  const na = def.byId[a.nodeId];
  const nb = def.byId[b.nodeId];
  if (def.strategy === 'fifo') {
    if (a.readyAt !== b.readyAt) return a.readyAt - b.readyAt;
  } else {
    const pa = def.criticalPriority[a.nodeId] ?? 0;
    const pb = def.criticalPriority[b.nodeId] ?? 0;
    if (pa !== pb) return pb - pa; // 剩余最长链优先（长的在前）
    if (a.readyAt !== b.readyAt) return a.readyAt - b.readyAt; // 同优先级时先就绪者
  }
  if (na.stableIndex !== nb.stableIndex) return na.stableIndex - nb.stableIndex; // 冻结图稳定次序
  return a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0;
}

/** 汇合当前还缺哪些分支（UI 与回放共用） */
export function missingJoinBranches(
  def: ExecutionDefinition,
  run: { joinArrivals: Record<string, Array<{ edgeId: string }>> },
  joinId: string,
): BranchDef[] {
  const forkId = def.joinMatch[joinId];
  const all = forkId ? def.branches[forkId] ?? [] : [];
  const arrivedEdges = new Set((run.joinArrivals[joinId] ?? []).map((a) => a.edgeId));
  return all.filter((b) => !arrivedEdges.has(b.terminalEdgeId));
}

/** 汇总一个会话中各运行的结局（死锁/取消绝不能记为成功） */
export function summarizeOutcome(session: SessionState): SessionOutcome {
  const runs: SessionOutcome['runs'] = session.runs.map((r) => ({
    runId: r.id,
    seq: r.seq,
    status: r.status,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    definitionId: r.definition.id,
  }));
  return {
    status: session.status,
    runs,
    successCount: runs.filter((r) => r.status === 'succeeded').length,
    canceledCount: runs.filter((r) => r.status === 'canceled').length,
    deadlockedCount: runs.filter((r) => r.status === 'deadlocked').length,
  };
}
