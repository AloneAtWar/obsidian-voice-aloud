import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type VoiceAloudSettings } from '../src/core/accounts';
import {
  upgradeVoiceAloudSchema,
  type MetaStore,
  type SchemaUpgradeDb,
} from '../src/core/cache/indexeddb';
import {
  PluginPersistence,
  sanitizeSettings,
  type CorruptSnapshot,
  type PluginDataIO,
} from '../src/core/persistence';
import type { QueuePersistData } from '../src/core/pregen-queue';

function createMemoryMeta(): MetaStore & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    async get<T>(key: string): Promise<T | null> {
      return map.has(key) ? (structuredClone(map.get(key)) as T) : null;
    },
    async set<T>(key: string, value: T): Promise<void> {
      map.set(key, structuredClone(value));
    },
    async delete(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

function createMemoryDataIO(initialRaw?: string): PluginDataIO & {
  raw: string | null;
  writeCount: number;
  lastWritten: VoiceAloudSettings | null;
} {
  const state = {
    raw: initialRaw ?? null,
    writeCount: 0,
    lastWritten: null as VoiceAloudSettings | null,
    async exists(): Promise<boolean> {
      return state.raw !== null;
    },
    async readRaw(): Promise<string> {
      if (state.raw === null) throw new Error('ENOENT');
      return state.raw;
    },
    async write(data: VoiceAloudSettings): Promise<void> {
      state.writeCount++;
      state.lastWritten = structuredClone(data);
      state.raw = JSON.stringify(data, null, 2);
    },
  };
  return state;
}

const SAMPLE_SETTINGS: VoiceAloudSettings = {
  ...DEFAULT_SETTINGS,
  accounts: [
    {
      id: 'acct-45610712',
      name: 'Mimo TTS',
      providerId: 'mimo',
      baseUrl: 'api.xiaomimimo.com',
      apiKey: 'secret-key-1',
      voice: '冰糖',
      language: 'Chinese',
    },
  ],
  activeAccountId: 'acct-45610712',
  voiceByAccount: { 'acct-45610712': '冰糖' },
  rate: 1.25,
};

const SAMPLE_QUEUE: QueuePersistData = {
  version: 1,
  running: true,
  tasks: [
    {
      id: 'task-1',
      notePath: 'notes/a.md',
      noteTitle: 'a',
      accountId: 'acct-45610712',
      accountName: 'Mimo TTS',
      voice: '冰糖',
      status: 'running',
      total: 10,
      done: 4,
      failed: 0,
      failedTexts: [],
      addedAt: 1700000000000,
    },
  ],
};

describe('IndexedDB schema 升级（upgradeVoiceAloudSchema）', () => {
  function fakeDb(initialStores: string[]): {
    db: SchemaUpgradeDb;
    stores: Set<string>;
    deleted: string[];
    created: Array<{ name: string; options?: IDBObjectStoreParameters }>;
  } {
    const stores = new Set(initialStores);
    const deleted: string[] = [];
    const created: Array<{ name: string; options?: IDBObjectStoreParameters }> = [];
    const db: SchemaUpgradeDb = {
      objectStoreNames: { contains: (name) => stores.has(name) },
      deleteObjectStore: (name) => {
        deleted.push(name);
        stores.delete(name);
      },
      createObjectStore: (name, options) => {
        created.push({ name, options });
        stores.add(name);
      },
    };
    return { db, stores, deleted, created };
  }

  it('全新建库（v0 → v3）：创建 audio 与 meta 两张表', () => {
    const f = fakeDb([]);
    upgradeVoiceAloudSchema(f.db, 0);
    expect(f.deleted).toEqual([]);
    expect(f.created).toEqual([
      { name: 'audio', options: { keyPath: 'key' } },
      { name: 'meta', options: undefined },
    ]);
    expect(Array.from(f.stores).sort()).toEqual(['audio', 'meta']);
  });

  it('v1 → v3：重建无 owner 的旧 audio 表并新增 meta 表', () => {
    const f = fakeDb(['audio']);
    upgradeVoiceAloudSchema(f.db, 1);
    expect(f.deleted).toEqual(['audio']);
    expect(f.created).toEqual([
      { name: 'audio', options: { keyPath: 'key' } },
      { name: 'meta', options: undefined },
    ]);
  });

  it('v2 → v3：严格保留既有 audio 缓存表，只新增 meta 表', () => {
    const f = fakeDb(['audio']);
    upgradeVoiceAloudSchema(f.db, 2);
    expect(f.deleted).toEqual([]);
    expect(f.created).toEqual([{ name: 'meta', options: undefined }]);
    expect(Array.from(f.stores).sort()).toEqual(['audio', 'meta']);
  });
});

describe('PluginPersistence 队列分流与配置保护', () => {
  it('首次安装（data.json 不存在）：返回默认配置且不污染 DEFAULT_SETTINGS 引用', async () => {
    const io = createMemoryDataIO();
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'vault-a');

    const loaded = await p.loadAll();
    expect(loaded.status).toBe('missing');
    expect(loaded.settings.accounts).toEqual([]);
    expect(io.writeCount).toBe(0);

    // 修改返回的集合字段不应污染 DEFAULT_SETTINGS
    loaded.settings.accounts.push(SAMPLE_SETTINGS.accounts[0]);
    loaded.settings.voiceByAccount['x'] = 'y';
    expect(DEFAULT_SETTINGS.accounts).toEqual([]);
    expect(DEFAULT_SETTINGS.voiceByAccount).toEqual({});
  });

  it('正常加载 data.json 并同步影子备份，且从旧版 data.json 平滑迁移 pregenQueue', async () => {
    const legacy = { ...SAMPLE_SETTINGS, pregenQueue: SAMPLE_QUEUE };
    const io = createMemoryDataIO(JSON.stringify(legacy));
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'knowledgeBase');

    const loaded = await p.loadAll();
    expect(loaded.status).toBe('ok');
    expect(loaded.settings.accounts).toEqual(SAMPLE_SETTINGS.accounts);
    expect('pregenQueue' in loaded.settings).toBe(false);
    expect(loaded.queue).toEqual(SAMPLE_QUEUE);
    // 启动迁移不额外重写 data.json
    expect(io.writeCount).toBe(0);
    // IndexedDB 已同步影子备份与迁移后的队列
    expect(meta.map.get('settings-backup:knowledgeBase')).toEqual(SAMPLE_SETTINGS);
    expect(meta.map.get('queue:knowledgeBase')).toEqual(SAMPLE_QUEUE);
  });

  it('saveQueue 只写 IndexedDB，绝不触碰 data.json', async () => {
    const io = createMemoryDataIO(JSON.stringify(SAMPLE_SETTINGS));
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'knowledgeBase');

    await p.saveQueue(SAMPLE_QUEUE);
    expect(io.writeCount).toBe(0);
    expect(meta.map.get('queue:knowledgeBase')).toEqual(SAMPLE_QUEUE);
  });

  it('saveSettings 只写纯设置到 data.json（不含 pregenQueue），并同步更新影子备份', async () => {
    const io = createMemoryDataIO();
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'knowledgeBase');

    const dirty = {
      ...SAMPLE_SETTINGS,
      pregenQueue: SAMPLE_QUEUE,
    } as unknown as VoiceAloudSettings;
    await p.saveSettings(dirty);

    expect(io.writeCount).toBe(1);
    expect(io.lastWritten).toEqual(SAMPLE_SETTINGS);
    expect('pregenQueue' in (io.lastWritten as unknown as Record<string, unknown>)).toBe(false);
    expect(meta.map.get('settings-backup:knowledgeBase')).toEqual(SAMPLE_SETTINGS);

    // 主动删除账号后影子备份同步清空，不遗留已删 API Key
    await p.saveSettings({ ...DEFAULT_SETTINGS, accounts: [], voiceByAccount: {} });
    const backup = meta.map.get('settings-backup:knowledgeBase') as VoiceAloudSettings;
    expect(backup.accounts).toEqual([]);
  });

  it('data.json 遭遇断电填零（8336 字节全 \\0）：从 IndexedDB 影子备份自动恢复并修复文件', async () => {
    const io = createMemoryDataIO(JSON.stringify(SAMPLE_SETTINGS));
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'knowledgeBase');

    // 先正常加载/保存建立影子备份，并存入队列
    await p.loadAll();
    await p.saveQueue(SAMPLE_QUEUE);

    // 模拟 Windows NTFS 意外断电：data.json 变成 8336 字节全 0x00
    io.raw = '\0'.repeat(8336);
    io.writeCount = 0;

    const recovered = await p.loadAll();
    expect(recovered.status).toBe('recovered');
    expect(recovered.recoveredAccounts).toBe(1);
    expect(recovered.settings.accounts[0].id).toBe('acct-45610712');
    expect(recovered.settings.accounts[0].apiKey).toBe('secret-key-1');
    expect(recovered.queue).toEqual(SAMPLE_QUEUE);
    // 已自动把完好配置写回 data.json
    expect(io.writeCount).toBe(1);
    expect(JSON.parse(io.raw)).toEqual(SAMPLE_SETTINGS);
  });

  it('data.json 被截断且无备份：返回 corrupted，不覆盖原文件，并将可读残片留存到 IndexedDB', async () => {
    const truncated = '{"accounts":[{"id":"acct-1","apiKey":"sk-xxx"';
    const io = createMemoryDataIO(truncated);
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'knowledgeBase');

    const loaded = await p.loadAll();
    expect(loaded.status).toBe('corrupted');
    expect(loaded.settings.accounts).toEqual([]);
    // 绝不静默覆盖损坏原文件
    expect(io.writeCount).toBe(0);
    expect(io.raw).toBe(truncated);
    // 可读残片留存在 IndexedDB
    const snap = meta.map.get('corrupt-snapshot:knowledgeBase') as CorruptSnapshot;
    expect(snap.raw).toBe(truncated);
  });

  it('data.json 全 0 且无备份：返回 corrupted，不覆盖原文件，也不存无意义的全 0 快照', async () => {
    const zeros = '\0'.repeat(8336);
    const io = createMemoryDataIO(zeros);
    const meta = createMemoryMeta();
    const p = new PluginPersistence(io, meta, 'knowledgeBase');

    const loaded = await p.loadAll();
    expect(loaded.status).toBe('corrupted');
    expect(io.writeCount).toBe(0);
    expect(io.raw).toBe(zeros);
    expect(meta.map.has('corrupt-snapshot:knowledgeBase')).toBe(false);
  });

  it('自动恢复时写回 data.json 失败（只读磁盘），仍返回 recovered 供内存可用', async () => {
    const io = createMemoryDataIO('\0'.repeat(128));
    io.write = vi.fn().mockRejectedValue(new Error('EROFS'));
    const meta = createMemoryMeta();
    meta.map.set('settings-backup:knowledgeBase', SAMPLE_SETTINGS);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const p = new PluginPersistence(io, meta, 'knowledgeBase');
    const loaded = await p.loadAll();
    expect(loaded.status).toBe('recovered');
    expect(loaded.settings.accounts).toEqual(SAMPLE_SETTINGS.accounts);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('多仓库按 vaultKey 隔离影子备份与队列', async () => {
    const meta = createMemoryMeta();
    const pA = new PluginPersistence(createMemoryDataIO(), meta, 'vault-A');
    const pB = new PluginPersistence(createMemoryDataIO(), meta, 'vault-B');

    await pA.saveSettings(SAMPLE_SETTINGS);
    await pB.saveSettings({ ...DEFAULT_SETTINGS, rate: 2 });

    expect((meta.map.get('settings-backup:vault-A') as VoiceAloudSettings).accounts).toHaveLength(
      1,
    );
    expect((meta.map.get('settings-backup:vault-B') as VoiceAloudSettings).accounts).toHaveLength(
      0,
    );
    expect((meta.map.get('settings-backup:vault-B') as VoiceAloudSettings).rate).toBe(2);
  });

  it('IndexedDB 不可用时降级继续读写 data.json，不阻断启动和保存', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const brokenMeta: MetaStore = {
      get: vi.fn().mockRejectedValue(new Error('IDB blocked')),
      set: vi.fn().mockRejectedValue(new Error('IDB blocked')),
      delete: vi.fn().mockRejectedValue(new Error('IDB blocked')),
    };
    const io = createMemoryDataIO(JSON.stringify(SAMPLE_SETTINGS));
    const p = new PluginPersistence(io, brokenMeta, 'knowledgeBase');

    const loaded = await p.loadAll();
    expect(loaded.status).toBe('ok');
    expect(loaded.settings.accounts).toEqual(SAMPLE_SETTINGS.accounts);

    await expect(p.saveSettings({ ...SAMPLE_SETTINGS, rate: 1.5 })).resolves.toBeUndefined();
    expect(io.lastWritten?.rate).toBe(1.5);
    warnSpy.mockRestore();
  });

  it('sanitizeSettings 兼容非法类型的 accounts 与 voiceByAccount', () => {
    const cleaned = sanitizeSettings({
      accounts: 'bad',
      voiceByAccount: ['bad'],
      rate: 1.5,
    });
    expect(cleaned.accounts).toEqual([]);
    expect(cleaned.voiceByAccount).toEqual({});
    expect(cleaned.rate).toBe(1.5);
  });
});
