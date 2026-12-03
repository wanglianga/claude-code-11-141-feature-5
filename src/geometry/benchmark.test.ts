import { describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runBenchmark } from './benchmark';

/**
 * 基准对照测试：
 * 运行“双框三挡板 + 扩空白 + 拖中间挡板”场景，断言选定压缩算法与小图整格
 * 参考在各阶段及罚值扫描下最优代价一致、路径合法，并把完整指标写入
 * benchmark/report.json（README 中引用的实测报告）。
 */
describe('双框三挡板基准', () => {
  it('压缩可见图与小图整格参考最优代价一致，并写出报告', () => {
    const report = runBenchmark(3, true);

    for (const s of report.stages) {
      // eslint-disable-next-line no-console
      console.log(
        `[${s.stageId}] canvas=${s.canvas.W}x${s.canvas.H} ` +
          `ref(cost=${s.reference.cost},states=${s.reference.metrics?.statesExpanded},build=${s.reference.metrics?.buildMs?.toFixed(2)}ms) ` +
          `chosen(cost=${s.chosen.cost},len=${s.chosen.length},turns=${s.chosen.turns},` +
          `V=${s.graphPrep?.vertices},E=${s.graphPrep?.edges},states=${s.chosen.metrics?.statesExpanded},` +
          `build=${s.chosen.metrics?.buildMs?.toFixed(2)}ms,search=${s.chosen.metrics?.searchMs?.toFixed(2)}ms) ` +
          `match=${s.costMatch} legal=${s.chosen.legal}`,
      );
      if (s.expandedReference?.ok && s.expandedReference.metrics) {
        // eslint-disable-next-line no-console
        console.log(
          `  大画布整格参考: cells=${s.expandedReference.metrics.gridCells} ` +
            `states=${s.expandedReference.metrics.statesExpanded} cost=${s.expandedReference.cost}`,
        );
      }
      if (s.dragUpdate) {
        const d = s.dragUpdate;
        // eslint-disable-next-line no-console
        console.log(
          `  拖动更新: graph ${d.graphBefore.vertices}V/${d.graphBefore.edges}E -> ` +
            `${d.graphAfter.vertices}V/${d.graphAfter.edges}E (ΔV=${d.vertexDelta},ΔE=${d.edgeDelta}), ` +
            `rebuild=${d.rebuildMs.toFixed(3)}ms, reSolve states=${d.reSolve.statesExpanded}`,
        );
      }
    }
    for (const r of report.penaltySweep) {
      // eslint-disable-next-line no-console
      console.log(`[penalty P=${r.penalty}] ref=${r.referenceCost} chosen=${r.chosenCost} ` +
        `len=${r.chosenLength} turns=${r.chosenTurns} match=${r.match}`);
    }
    for (const c of report.conclusions) {
      // eslint-disable-next-line no-console
      console.log('结论:', c);
    }

    const dir = resolve(process.cwd(), 'benchmark');
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolve(dir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');

    expect(report.stages).toHaveLength(3);
    for (const s of report.stages) {
      expect(s.costMatch, `阶段 ${s.stageId} 代价对拍不一致: ${JSON.stringify({ ref: s.reference, chosen: s.chosen })}`).toBe(true);
      expect(s.chosen.legal, `阶段 ${s.stageId} 压缩路径未通过合法性复核: ${s.chosen.reason}`).toBe(true);
    }
    expect(report.stages[1].blankInvariantMatch).toBe(true);
    expect(report.penaltySweep.every((r) => r.match)).toBe(true);
    expect(report.penaltySweep.length).toBe(5);
  }, 60000);
});
