import { DEFAULT_SETTINGS, type VoiceAloudSettings } from './accounts';
import type { MetaStore } from './cache/indexeddb';
import type { QueuePersistData } from './pregen-queue';

/**
 * 主配置文件 data.json 的最小读写接口。
 * 通过直接读原文区分「首次安装（不存在）」与「磁盘损坏（存在但 JSON 非法/全 0）」，
 * 避免 Obsidian loadData() 吞掉 SyntaxError 后静默回退空配置。
 */
export interface PluginDataIO {
  exists(): Promise<boolean>;
  readRaw(): Promise<string>;
  write(data: VoiceAloudSettings): Promise<void>;
}

export type SettingsLoadStatus = 'ok' | 'missing' | 'recovered' | 'corrupted';

export interface LoadedPluginState {
  settings: VoiceAloudSettings;
  queue: QueuePersistData | undefined;
  status: SettingsLoadStatus;
  /** status === 'recovered' 时恢复出的账号数。 */
  recoveredAccounts: number;
  /** status === 'corrupted' 时的解析/读取错误信息。 */
  error?: string;
}

export interface CorruptSnapshot {
  capturedAt: number;
  raw: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 清洗并补全默认字段，同时剔除旧版本遗留在 data.json 里的 pregenQueue。 */
export function sanitizeSettings(raw: Record<string, unknown>): VoiceAloudSettings {
  const { pregenQueue: _legacyQueue, ...rest } = raw;
  const merged = Object.assign({}, DEFAULT_SETTINGS, rest) as VoiceAloudSettings;
  // 拷贝集合字段，避免回退默认时共享 DEFAULT_SETTINGS 的可变引用
  merged.accounts = Array.isArray(rest.accounts) ? [...rest.accounts] : [];
  merged.voiceByAccount = isPlainObject(rest.voiceByAccount)
    ? { ...(rest.voiceByAccount as Record<string, string>) }
    : {};
  return merged;
}

function parseObjectJson(rawText: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(rawText);
  if (!isPlainObject(parsed)) {
    throw new Error('data.json root must be a JSON object');
  }
  return parsed;
}

function hasReadableContent(rawText: string): boolean {
  // 全 0x00（NTFS 断电填零）或纯空白无需保留快照；截断 JSON 等含可读片段时留存到 IndexedDB
  return rawText.replace(/\0/g, '').trim().length > 0;
}

/**
 * 插件持久化协调层：
 * 1. pregenQueue（高频写入）存入 IndexedDB meta 表，不再反复重写 data.json；
 * 2. data.json 只存低频静态配置（VoiceAloudSettings），写入后同步更新 IndexedDB 影子备份；
 * 3. 启动时若 data.json 存在但损坏（如断电填零），优先从 IndexedDB 影子备份自动恢复并修复文件；
 *    无备份时保留损坏现场不静默覆盖，并向上层报告 corrupted 状态。
 */
export class PluginPersistence {
  private readonly backupKey: string;
  private readonly queueKey: string;
  private readonly corruptKey: string;
  /** 串行化主配置写盘，避免快速连续点击导致乱序覆盖。 */
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly io: PluginDataIO,
    private readonly meta: MetaStore,
    vaultKey: string,
  ) {
    const scope = vaultKey.trim() || 'default';
    this.backupKey = `settings-backup:${scope}`;
    this.queueKey = `queue:${scope}`;
    this.corruptKey = `corrupt-snapshot:${scope}`;
  }

  async loadAll(): Promise<LoadedPluginState> {
    const idbQueue = await this.safeMetaGet<QueuePersistData>(this.queueKey);
    const exists = await this.io.exists();

    if (!exists) {
      return {
        settings: sanitizeSettings({}),
        queue: idbQueue ?? undefined,
        status: 'missing',
        recoveredAccounts: 0,
      };
    }

    let rawText = '';
    try {
      rawText = await this.io.readRaw();
      const parsed = parseObjectJson(rawText);
      const legacyQueue = isPlainObject(parsed.pregenQueue)
        ? (parsed.pregenQueue as unknown as QueuePersistData)
        : undefined;
      const settings = sanitizeSettings(parsed);

      // 合法配置刷新影子备份（确保账号变更/删除与备份同步）
      await this.safeMetaSet(this.backupKey, settings);

      // 平滑迁移旧版 data.json 里的 pregenQueue → IndexedDB（首次迁移一次，不主动重写 data.json）
      let queue = idbQueue ?? undefined;
      if (!queue && legacyQueue) {
        queue = legacyQueue;
        await this.safeMetaSet(this.queueKey, legacyQueue);
      }

      return {
        settings,
        queue,
        status: 'ok',
        recoveredAccounts: 0,
      };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      const backup = await this.safeMetaGet<unknown>(this.backupKey);

      if (isPlainObject(backup)) {
        const recovered = sanitizeSettings(backup);
        try {
          await this.io.write(recovered);
        } catch (writeErr) {
          console.warn('[voice-aloud] 自动修复 data.json 写盘失败（内存已恢复）：', writeErr);
        }
        return {
          settings: recovered,
          queue: idbQueue ?? undefined,
          status: 'recovered',
          recoveredAccounts: recovered.accounts.length,
          error,
        };
      }

      // 无可用备份：若有部分可读内容，先留存到 IndexedDB（不进仓库目录，避免泄漏到 Git）
      if (hasReadableContent(rawText)) {
        const snap: CorruptSnapshot = { capturedAt: Date.now(), raw: rawText };
        await this.safeMetaSet(this.corruptKey, snap);
      }

      return {
        settings: sanitizeSettings({}),
        queue: idbQueue ?? undefined,
        status: 'corrupted',
        recoveredAccounts: 0,
        error,
      };
    }
  }

  /** 写入设置到 data.json，并同步刷新 IndexedDB 影子备份。 */
  async saveSettings(settings: VoiceAloudSettings): Promise<void> {
    const clean = sanitizeSettings(settings as unknown as Record<string, unknown>);
    const run = async (): Promise<void> => {
      await this.io.write(clean);
      await this.safeMetaSet(this.backupKey, clean);
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  /** 仅持久化预生成队列到 IndexedDB，绝不触碰 data.json。 */
  async saveQueue(data: QueuePersistData): Promise<void> {
    await this.safeMetaSet(this.queueKey, data);
  }

  private async safeMetaGet<T>(key: string): Promise<T | null> {
    try {
      return await this.meta.get<T>(key);
    } catch (e) {
      console.warn(`[voice-aloud] 读取 IndexedDB meta(${key}) 失败：`, e);
      return null;
    }
  }

  private async safeMetaSet<T>(key: string, value: T): Promise<void> {
    try {
      await this.meta.set(key, value);
    } catch (e) {
      console.warn(`[voice-aloud] 写入 IndexedDB meta(${key}) 失败：`, e);
    }
  }
}
