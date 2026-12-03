import { describe, expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import { idbLoadDoc, idbSaveDoc } from './persistence';
import { createSeedDoc, parseDoc } from './docUtils';

describe('IndexedDB 持久化与载入校验', () => {
  it('保存工程后可完整读回（刷新恢复的数据基础）', async () => {
    const doc = createSeedDoc();
    doc.name = '持久化往返工程';
    doc.turnPenalty = 7;
    const savedAt = await idbSaveDoc(doc);
    expect(savedAt).toBeGreaterThan(0);

    const loaded = await idbLoadDoc();
    expect(loaded).not.toBeNull();
    const parsed = parseDoc(loaded);
    expect(parsed).not.toBeNull();
    expect(parsed?.name).toBe('持久化往返工程');
    expect(parsed?.turnPenalty).toBe(7);
    expect(parsed?.nodes).toHaveLength(5);
    expect(parsed?.ports).toHaveLength(2);
    expect(parsed?.relations).toHaveLength(1);
    expect(parsed?.nodes.map((n) => n.id)).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
  });

  it('parseDoc 拒绝悬空关系、非法尺寸与越界节点', () => {
    const seed = createSeedDoc();
    expect(parseDoc(seed)?.relations).toHaveLength(1);

    const dangling = structuredClone(seed);
    dangling.relations[0].targetPortId = 'p-missing';
    expect(parseDoc(dangling)).toBeNull();

    const badSize = structuredClone(seed);
    badSize.nodes[0].w = 1;
    expect(parseDoc(badSize)).toBeNull();

    const outOfBounds = structuredClone(seed);
    outOfBounds.nodes[0].x = 9999;
    expect(parseDoc(outOfBounds)).toBeNull();

    expect(parseDoc({ hello: 'world' })).toBeNull();
    expect(parseDoc(null)).toBeNull();
  });
});
