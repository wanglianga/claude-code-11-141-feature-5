import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore } from './store';
import { PathEngine } from './pathEngine';

describe('Store：编号、增删与历史', () => {
  it('添加节点得到稳定递增编号，添加端口/关系编号连续', () => {
    const store = new ProjectStore(); // 构造时为种子工程 n1..n5/p1..p2/r1
    const node = store.addNode()!;
    expect(node.id).toBe('n6');
    expect(node.title).toContain('6');
    expect(store.selection).toEqual({ kind: 'node', id: 'n6' });

    const port = store.addPort('n6', 'E')!;
    expect(port.id).toBe('p3');
    expect(port.nodeId).toBe('n6');
    expect(port.dir).toBe(0);
    expect(port.x).toBe(node.x + node.w);

    const rel = store.addRelation('p1', 'p3')!;
    expect(rel.id).toBe('r2');
    expect(store.doc.relations).toHaveLength(2);

    // 重复有向关系返回既有而非新建
    const dup = store.addRelation('p1', 'p2');
    expect(dup?.id).toBe('r1');
    expect(store.doc.relations).toHaveLength(2);
  });

  it('连拖两次后撤销逐次恢复到各自起点', () => {
    const store = new ProjectStore();
    // 新增节点 n6 默认落在 (6,6)（14×9），左上角空地
    const node = store.addNode()!;
    expect(node.id).toBe('n6');
    expect(store.doc.nodes.find((n) => n.id === 'n6')!.x).toBe(6);

    store.beginDrag('node', 'n6');
    expect(store.dragNodeTo('n6', 8, 8)).toBe(true); // [8,22]×[8,17]，不碰 n1/n3
    store.endDrag();
    expect(store.doc.nodes.find((n) => n.id === 'n6')!.x).toBe(8);

    store.beginDrag('node', 'n6');
    expect(store.dragNodeTo('n6', 4, 4)).toBe(true); // [4,18]×[4,13]
    store.endDrag();
    const n6 = store.doc.nodes.find((n) => n.id === 'n6')!;
    expect(n6.x).toBe(4);
    expect(n6.y).toBe(4);

    store.undo();
    let n = store.doc.nodes.find((x) => x.id === 'n6')!;
    expect(n.x).toBe(8);
    expect(n.y).toBe(8);

    store.undo();
    n = store.doc.nodes.find((x) => x.id === 'n6')!;
    expect(n.x).toBe(6);
    expect(n.y).toBe(6);

    store.redo();
    n = store.doc.nodes.find((x) => x.id === 'n6')!;
    expect(n.x).toBe(8);
  });

  it('拖到越界或与其他框相交的位置被拒绝，节点停在合法位置', () => {
    const store = new ProjectStore();
    store.beginDrag('node', 'n3');
    // 越界（n3 宽 3，W=88；x=90 越界）
    expect(store.dragNodeTo('n3', 90, 4)).toBe(false);
    // 与 n4（挡板二 x=36,y=20）完全重叠
    expect(store.dragNodeTo('n3', 36, 20)).toBe(false);
    store.endDrag();
    const n3 = store.doc.nodes.find((n) => n.id === 'n3')!;
    expect(n3.x).toBe(24);
    expect(n3.y).toBe(4);
  });

  it('删除节点把其端口与关系放进同一笔撤销，单次 undo 全部恢复', () => {
    const store = new ProjectStore();
    const node = store.addNode()!; // n6
    const port = store.addPort('n6', 'S')!; // p3
    store.addRelation('p2', port.id); // r2
    expect(store.doc.ports.some((p) => p.id === port.id)).toBe(true);
    expect(store.doc.relations.some((r) => r.id === 'r2')).toBe(true);

    store.select({ kind: 'node', id: node.id });
    const pastBefore = store.past.length;
    store.deleteSelection();

    expect(store.doc.nodes.some((n) => n.id === 'n6')).toBe(false);
    expect(store.doc.ports.some((p) => p.id === 'p3')).toBe(false);
    expect(store.doc.relations.some((r) => r.id === 'r2')).toBe(false);
    expect(store.selection).toBeNull();
    expect(store.past.length).toBe(pastBefore + 1); // 仅一笔历史

    store.undo();
    expect(store.doc.nodes.some((n) => n.id === 'n6')).toBe(true);
    expect(store.doc.ports.some((p) => p.id === 'p3')).toBe(true);
    expect(store.doc.relations.some((r) => r.id === 'r2')).toBe(true);
  });

  it('删除端口级联删除引用关系，撤销一并恢复', () => {
    const store = new ProjectStore();
    // 种子 r1: p1 -> p2
    store.select({ kind: 'port', id: 'p1' });
    store.deleteSelection();
    expect(store.doc.ports.some((p) => p.id === 'p1')).toBe(false);
    expect(store.doc.relations.some((r) => r.id === 'r1')).toBe(false);
    store.undo();
    expect(store.doc.ports.some((p) => p.id === 'p1')).toBe(true);
    expect(store.doc.relations.some((r) => r.id === 'r1')).toBe(true);
  });

  it('罚值修改作为一个撤销步', () => {
    const store = new ProjectStore();
    expect(store.doc.turnPenalty).toBe(3);
    store.setPenalty(12);
    expect(store.doc.turnPenalty).toBe(12);
    store.undo();
    expect(store.doc.turnPenalty).toBe(3);
  });

  it('画布尺寸缩到容不下节点时拒绝', () => {
    const store = new ProjectStore();
    expect(store.setCanvasSize(30, 30)).toBe(false); // 种子节点最右到 66
    expect(store.doc.width).toBe(88);
    expect(store.setCanvasSize(200, 120)).toBe(true);
    expect(store.doc.width).toBe(200);
  });
});

describe('PathEngine 版本绑定与拖动更新', () => {
  let engine: PathEngine | null = null;
  afterEach(() => engine?.dispose());

  it('初始工程求解出确认路径；拖动中间挡板时旧线标待重算，新版本代价回填', async () => {
    const store = new ProjectStore();
    await store.init(async () => null); // 测试环境无 IndexedDB，使用种子工程
    engine = new PathEngine(store);
    engine.start();

    await vi.waitFor(
      () => {
        const rt = store.runtimes['r1'];
        expect(rt?.phase).toBe('confirmed');
        expect(rt?.path).toBeDefined();
      },
      { timeout: 5000, interval: 20 },
    );
    const before = store.runtimes['r1']!;
    expect(before.path!.cost).toBe(78); // 种子几何 = 基准阶段①（P=3）
    expect(before.path!.turns).toBe(8);
    expect(before.stale).toBe(false);

    // 拖动中间挡板 n4：(36,20) -> (42,12)，与基准阶段③同一平移
    store.beginDrag('node', 'n4');
    const moved = store.dragNodeTo('n4', 42, 12);
    expect(moved).toBe(true);

    // 同步观察：旧路径仍在但已标记待重算（未证实新合法前不允许导出）
    const during = store.runtimes['r1']!;
    expect(during.stale).toBe(true);
    expect(during.path?.cost).toBe(78); // 旧求解结果保留用于显示
    expect(store.exportSvg()).toBe(false); // 版本未确认 -> 导出被拦截

    store.endDrag();

    await vi.waitFor(
      () => {
        const rt = store.runtimes['r1']!;
        expect(rt.phase).toBe('confirmed');
        expect(rt.stale).toBe(false);
        expect(rt.path?.cost).toBe(70); // 基准拖动后最优代价
        expect(rt.path?.turns).toBe(4);
      },
      { timeout: 5000, interval: 20 },
    );

    // 新版本确认后路径汇总应为 1 条已确认、无待重算/阻断
    const summary = store.pathSummary();
    expect(summary.confirmed).toBe(1);
    expect(summary.stale).toBe(0);
  });
});
