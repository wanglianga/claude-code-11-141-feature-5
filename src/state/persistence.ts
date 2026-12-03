/**
 * IndexedDB 本地持久化：只保存工程文档（节点/端口/关系/参数），
 * 不保存任何求解路径 —— 工程重读时一律从节点端口重新求路，不信任附带路径。
 */
import { ProjectDoc } from '../types';

const DB_NAME = 'flow-orchestrator-db';
const DB_VERSION = 1;
const STORE_NAME = 'projects';
const CURRENT_KEY = 'current-doc';

interface StoredRecord {
  key: string;
  doc: ProjectDoc;
  savedAt: number;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB 打开失败'));
  });
}

export async function idbSaveDoc(doc: ProjectDoc): Promise<number> {
  const db = await openDB();
  const savedAt = Date.now();
  const record: StoredRecord = { key: CURRENT_KEY, doc, savedAt };
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 写入失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
  });
  db.close();
  return savedAt;
}

export async function idbLoadDoc(): Promise<ProjectDoc | null> {
  const db = await openDB();
  try {
    const record = await new Promise<StoredRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(CURRENT_KEY);
      req.onsuccess = () => resolve(req.result as StoredRecord | undefined);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 读取失败'));
    });
    return record?.doc ?? null;
  } finally {
    db.close();
  }
}

export async function idbClearDoc(): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(CURRENT_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 删除失败'));
  });
  db.close();
}
