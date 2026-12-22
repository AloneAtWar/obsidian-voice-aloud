import {
  sameOwner,
  type AudioStorage,
  type CacheOwner,
  type CacheStats,
  type CachedAudio,
  type NoteCacheInfo,
} from './storage';

/**
 * IndexedDB 音频缓存与运行时元数据（桌面/移动一致）。
 * v2：audio 记录自带 notePath + 归属（账号/音色），按笔记×配置统计/清理/改名都是游标遍历。
 *     从 v1 升级时旧记录缺归属字段，清空重建（缓存可再生）。
 * v3：新增 meta 表存放预生成队列与账号配置影子备份（事务型 WAL，与 data.json 解耦，
 *     防高频写盘或异常断电导致 data.json 损坏丢账号）；v2 → v3 升级保留既有 audio 缓存。
 */

const DB_NAME = 'voice-aloud';
const DB_VERSION = 3;
const STORE = 'audio';
const META_STORE = 'meta';

/** 供 schema 升级单测复用的最小 IDBDatabase 契约。 */
export interface SchemaUpgradeDb {
  objectStoreNames: { contains(name: string): boolean };
  deleteObjectStore(name: string): void;
  createObjectStore(name: string, options?: IDBObjectStoreParameters): unknown;
}

/** IndexedDB 升级逻辑（纯函数，便于单测验证 v2→v3 不清空 audio 缓存）。 */
export function upgradeVoiceAloudSchema(db: SchemaUpgradeDb, oldVersion: number): void {
  // v1 记录没有 owner 字段，无法归类 → 清空重建；v2+ 必须保留既有音频缓存
  if (oldVersion < 2) {
    if (db.objectStoreNames.contains(STORE)) {
      db.deleteObjectStore(STORE);
    }
    db.createObjectStore(STORE, { keyPath: 'key' });
  } else if (!db.objectStoreNames.contains(STORE)) {
    db.createObjectStore(STORE, { keyPath: 'key' });
  }
  if (!db.objectStoreNames.contains(META_STORE)) {
    db.createObjectStore(META_STORE);
  }
}

/** 运行时元数据键值存储抽象（预生成队列、设置影子备份等）。 */
export interface MetaStore {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

interface AudioRecord {
  key: string;
  blob: Blob;
  mime: string;
  createdAt: number;
  bytes: number;
  notePath: string;
  owner: CacheOwner;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      upgradeVoiceAloudSchema(req.result, ev.oldVersion);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'));
  });
}

function wrap<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexedDB request failed'));
  });
}

async function withStoreName<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => Promise<T> | T,
): Promise<T> {
  const db = await openDb();
  try {
    const tx = db.transaction(storeName, mode);
    const result = await fn(tx.objectStore(storeName));
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('indexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'));
    });
    return result;
  } finally {
    db.close();
  }
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => Promise<T> | T,
): Promise<T> {
  return withStoreName(STORE, mode, fn);
}

export class IndexedDbMetaStore implements MetaStore {
  async get<T>(key: string): Promise<T | null> {
    const value = await withStoreName(META_STORE, 'readonly', (store) =>
      wrap(store.get(key) as IDBRequest<T | undefined>),
    );
    return value === undefined ? null : value;
  }

  async set<T>(key: string, value: T): Promise<void> {
    await withStoreName(META_STORE, 'readwrite', (store) => wrap(store.put(value, key)));
  }

  async delete(key: string): Promise<void> {
    await withStoreName(META_STORE, 'readwrite', (store) => wrap(store.delete(key)));
  }
}

async function cursorWalk(
  onEach: (rec: AudioRecord, store: IDBObjectStore) => void,
): Promise<void> {
  await withStore('readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        onEach(cursor.value as AudioRecord, store);
        cursor.continue();
      };
      req.onerror = () => reject(req.error ?? new Error('indexedDB cursor failed'));
    });
  });
}

export class IndexedDbAudioStorage implements AudioStorage {
  async get(key: string): Promise<CachedAudio | null> {
    const rec = await withStore('readonly', (store) =>
      wrap(store.get(key) as IDBRequest<AudioRecord | undefined>),
    );
    if (!rec) return null;
    return { blob: rec.blob, mime: rec.mime };
  }

  async hasMany(keys: string[]): Promise<Set<string>> {
    if (!keys.length) return new Set();
    const wanted = new Set(keys);
    const found = new Set<string>();
    await cursorWalk((rec) => {
      if (rec && wanted.has(rec.key)) found.add(rec.key);
    });
    return found;
  }

  async put(
    key: string,
    blob: Blob,
    mime: string,
    notePath: string,
    owner: CacheOwner,
  ): Promise<void> {
    const rec: AudioRecord = {
      key,
      blob,
      mime,
      createdAt: Date.now(),
      bytes: blob.size,
      notePath,
      owner,
    };
    await withStore('readwrite', (store) => wrap(store.put(rec)));
  }

  async clearAll(): Promise<void> {
    await withStore('readwrite', (store) => wrap(store.clear()));
  }

  async stats(): Promise<CacheStats> {
    let entries = 0;
    let bytes = 0;
    await cursorWalk((rec) => {
      if (rec && typeof rec === 'object') {
        entries++;
        bytes += rec.bytes ?? rec.blob?.size ?? 0;
      }
    });
    return { entries, bytes };
  }

  async listByNote(owner?: CacheOwner): Promise<NoteCacheInfo[]> {
    const byKey = new Map<string, NoteCacheInfo>();
    await cursorWalk((rec) => {
      if (!rec || typeof rec !== 'object') return;
      const recOwner = rec.owner ?? { accountId: '?', accountName: '?', voice: '?' };
      if (owner && !sameOwner(owner, recOwner)) return;
      const path = rec.notePath ?? '(未知笔记)';
      const mapKey = `${path}\u0000${recOwner.accountId}\u0000${recOwner.voice}`;
      const cur = byKey.get(mapKey) ?? {
        notePath: path,
        owner: recOwner,
        entries: 0,
        bytes: 0,
        updatedAt: 0,
      };
      cur.entries++;
      cur.bytes += rec.bytes ?? rec.blob?.size ?? 0;
      cur.updatedAt = Math.max(cur.updatedAt, rec.createdAt ?? 0);
      byKey.set(mapKey, cur);
    });
    return Array.from(byKey.values()).sort((a, b) => b.bytes - a.bytes);
  }

  async listByNotePath(notePath: string): Promise<NoteCacheInfo[]> {
    const byKey = new Map<string, NoteCacheInfo>();
    await cursorWalk((rec) => {
      // 先比路径：非本笔记的记录直接跳过，不做任何对象分配
      if (!rec || typeof rec !== 'object' || rec.notePath !== notePath) return;
      const recOwner = rec.owner ?? { accountId: '?', accountName: '?', voice: '?' };
      const mapKey = `${recOwner.accountId}\u0000${recOwner.voice}`;
      const cur = byKey.get(mapKey) ?? {
        notePath,
        owner: recOwner,
        entries: 0,
        bytes: 0,
        updatedAt: 0,
      };
      cur.entries++;
      cur.bytes += rec.bytes ?? rec.blob?.size ?? 0;
      cur.updatedAt = Math.max(cur.updatedAt, rec.createdAt ?? 0);
      byKey.set(mapKey, cur);
    });
    return Array.from(byKey.values()).sort((a, b) => b.bytes - a.bytes);
  }

  async removeNote(notePath: string, owner?: CacheOwner): Promise<number> {
    let removed = 0;
    await cursorWalk((rec, store) => {
      if (!rec || rec.notePath !== notePath) return;
      const recOwner = rec.owner;
      if (owner && !sameOwner(owner, recOwner)) return;
      store.delete(rec.key);
      removed++;
    });
    return removed;
  }

  async renameNote(oldPath: string, newPath: string): Promise<void> {
    await cursorWalk((rec, store) => {
      if (rec && rec.notePath === oldPath) {
        store.put({ ...rec, notePath: newPath });
      }
    });
  }

  close(): void {
    /* 每次操作独立开关连接，无需显式关闭 */
  }
}
