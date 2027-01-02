/**
 * Xiaomi MiMo 克隆音色：参考音频的来源与存取。
 *
 * MiMo 的音色复用 = 每次请求都携带参考音频 DataURL（voiceclone 没有可复用的音色 ID）。
 * 两类克隆音色：
 *   - 内置官方示例：小米发布的 4 段音色设计样例。只内置 CDN 地址，首次使用时下载、
 *     按官方规格处理（单声道 24 kHz PCM16、约 10 秒）后缓存到 IndexedDB；不打包进插件。
 *   - 用户上传：mp3/wav 在导入时解码、处理，按内容哈希存入 IndexedDB；账号配置里只留元数据。
 *
 * 存储走现有的 IndexedDB meta 表（与音频缓存同库，不进 data.json）。
 * 参考音频不可变（按内容哈希寻址），内存缓存永不过期，只需限制条数。
 */

import type { MetaStore } from '../cache/indexeddb';
import { t } from '../../i18n';
import { sha256HexBytes } from '../../util/hash';
import {
  REFERENCE_MIN_SEC,
  REFERENCE_SAMPLE_RATE,
  encodeWavPcm16,
  prepareReference,
  referenceDataUrl,
  type DecodedAudio,
} from './mimo-reference';
import type { CloneVoiceMeta, HttpFn, HttpResponse, TtsAccountConfig } from './types';

/** 官方音色设计样例所在 CDN 目录。音频没有明确的再分发许可：只内置地址，按需下载。 */
export const MIMO_SAMPLE_CDN =
  'https://aistudio-cdn.xiaomimimo.com/xiaomimimo-static/blog/tts-2-5/';

export interface MimoBuiltinCloneVoice {
  id: string;
  file: string;
  /** 播放面板里的音色名（i18n key）。 */
  labelKey: string;
}

/** 内置官方示例克隆音色（顺序即下拉顺序）。 */
export const MIMO_BUILTIN_CLONE_VOICES: readonly MimoBuiltinCloneVoice[] = [
  {
    id: 'clone-builtin-documentary',
    file: 'voice-design-3-documentary.wav',
    labelKey: 'mimo.clone.builtin-documentary',
  },
  {
    id: 'clone-builtin-elderly',
    file: 'voice-design-4-elderly.wav',
    labelKey: 'mimo.clone.builtin-elderly',
  },
  {
    id: 'clone-builtin-russian-accent',
    file: 'voice-design-1-heavy-russian-accent.wav',
    labelKey: 'mimo.clone.builtin-russian-accent',
  },
  {
    id: 'clone-builtin-closeup',
    file: 'voice-design-2-young-female-extreme-closeup.wav',
    labelKey: 'mimo.clone.builtin-closeup',
  },
];

/** 克隆音色 ID 前缀：供应商据此把请求分流到 voiceclone 模型。 */
export const MIMO_CLONE_PREFIX = 'clone-';

/** 上传文件的大小上限（只影响解码耗时；发给接口的是处理后的约 480 KB）。 */
export const MIMO_REFERENCE_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

const STORE_PREFIX = 'mimo-ref:';
const builtinKey = (id: string): string => `${STORE_PREFIX}builtin:${id}`;
const userKey = (hash: string): string => `${STORE_PREFIX}${hash}`;

const DOWNLOAD_TIMEOUT_MS = 30_000;
/** 整段 RMS 低于该值（约 −60 dBFS）视为静音样本。 */
const SILENT_RMS = 0.001;

/** 存在 IndexedDB 里的一条参考音频。 */
export interface ReferenceRecord {
  /** 处理后 WAV 的 SHA-256：参与音频缓存键。 */
  hash: string;
  /** 请求体 audio.voice 原样使用的 DataURL。 */
  dataUrl: string;
  durationSec: number;
  bytes: number;
  createdAt: number;
}

/** 解码器：文件字节 → Float32 PCM。生产环境用 Web Audio，测试注入假实现。 */
export type AudioDecoder = (data: ArrayBuffer) => Promise<DecodedAudio>;

export interface ReferenceDeps {
  decode?: AudioDecoder;
  store?: MetaStore;
}

let store: MetaStore | null = null;
let decoder: AudioDecoder | undefined;

/** 注入参考音频存储（插件启动时传入 IndexedDB meta 表，传 null 卸载）；解码器可选，测试用。 */
export function configureMimoReferenceStore(next: MetaStore | null, decode?: AudioDecoder): void {
  store = next;
  decoder = decode;
  referenceMemory.clear();
}

function requireStore(override?: MetaStore): MetaStore {
  const s = override ?? store;
  if (!s) throw new Error('MiMo reference store is not configured');
  return s;
}

/** 参考音频内存缓存（键 = 存储键）：每句合成都要带 DataURL，避免逐句读 IndexedDB。 */
const referenceMemory = new Map<string, ReferenceRecord>();
const MEMORY_LIMIT = 8;

function remember(key: string, record: ReferenceRecord): ReferenceRecord {
  referenceMemory.delete(key);
  referenceMemory.set(key, record);
  while (referenceMemory.size > MEMORY_LIMIT) {
    const oldest = referenceMemory.keys().next().value;
    if (oldest === undefined) break;
    referenceMemory.delete(oldest);
  }
  return record;
}

/** 一个音色 ID 对应哪类来源。 */
export type MimoVoiceSource =
  | { kind: 'preset' }
  | { kind: 'builtin'; voice: MimoBuiltinCloneVoice }
  | { kind: 'user'; meta: CloneVoiceMeta }
  /** 带克隆前缀但定义已不存在（音色被删除后面板/队列仍引用旧 ID）。 */
  | { kind: 'missing'; voice: string };

export function resolveMimoVoiceSource(account: TtsAccountConfig, voice: string): MimoVoiceSource {
  if (!voice.startsWith(MIMO_CLONE_PREFIX)) return { kind: 'preset' };
  const builtin = MIMO_BUILTIN_CLONE_VOICES.find((v) => v.id === voice);
  if (builtin) return { kind: 'builtin', voice: builtin };
  const meta = account.cloneVoices?.find((v) => v.id === voice);
  return meta ? { kind: 'user', meta } : { kind: 'missing', voice };
}

/** 取克隆音色的参考音频：内存 → IndexedDB → （仅内置示例）下载。 */
export async function resolveMimoReference(
  source: MimoVoiceSource,
  http: HttpFn,
  deps: ReferenceDeps = {},
): Promise<ReferenceRecord> {
  const s = requireStore(deps.store);
  switch (source.kind) {
    case 'preset':
      throw new Error('resolveMimoReference: not a clone voice');
    case 'missing':
      throw new Error(t('mimo.clone.voice-missing'));
    case 'user': {
      const key = userKey(source.meta.hash);
      const hit = referenceMemory.get(key);
      if (hit) return hit;
      const record = await s.get<ReferenceRecord>(key);
      if (!record) throw new Error(t('mimo.clone.reference-missing'));
      return remember(key, record);
    }
    case 'builtin':
      return ensureBuiltin(source.voice, http, s, deps.decode);
  }
}

/** 下载中的内置示例（键 = 存储键）：并发首用只下载一次。 */
const inflightBuiltin = new Map<string, Promise<ReferenceRecord>>();

async function ensureBuiltin(
  def: MimoBuiltinCloneVoice,
  http: HttpFn,
  s: MetaStore,
  decode?: AudioDecoder,
): Promise<ReferenceRecord> {
  const key = builtinKey(def.id);
  const hit = referenceMemory.get(key);
  if (hit) return hit;
  const stored = await s.get<ReferenceRecord>(key);
  if (stored) return remember(key, stored);
  let pending = inflightBuiltin.get(key);
  if (!pending) {
    pending = downloadBuiltin(def, key, http, s, decode).finally(() => inflightBuiltin.delete(key));
    inflightBuiltin.set(key, pending);
  }
  return pending;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timeout: true })), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function downloadBuiltin(
  def: MimoBuiltinCloneVoice,
  key: string,
  http: HttpFn,
  s: MetaStore,
  decode?: AudioDecoder,
): Promise<ReferenceRecord> {
  let res: HttpResponse;
  try {
    res = await withTimeout(
      http({ url: MIMO_SAMPLE_CDN + def.file, method: 'GET' }),
      DOWNLOAD_TIMEOUT_MS,
    );
  } catch (e) {
    // 网络异常附上底层原因（离线 / DNS / 超时），用户才知道该检查什么
    const reason =
      e instanceof Error && !(e as { timeout?: boolean }).timeout ? `：${e.message}` : '';
    throw new Error(t('mimo.clone.download-failed') + reason);
  }
  if (res.status !== 200) {
    throw new Error(t('mimo.clone.download-http', { status: res.status }));
  }
  const bytes = res.arrayBuffer;
  if (!bytes || bytes.byteLength === 0) throw new Error(t('mimo.clone.download-failed'));
  const record = await buildRecord(bytes, decode);
  await s.set(key, record);
  return record;
}

/** 文件字节 → 处理后的参考音频记录（解码 → 裁剪/重采样 → WAV → 哈希 + DataURL）。 */
async function buildRecord(data: ArrayBuffer, decode?: AudioDecoder): Promise<ReferenceRecord> {
  // 解码失败的原因由解码器负责给出（见 webAudioDecoder）；优先级：调用方注入 > 模块配置 > Web Audio
  const prepared = prepareReference(await (decode ?? decoder ?? webAudioDecoder)(data));
  if (prepared.durationSec < REFERENCE_MIN_SEC) {
    throw new Error(t('mimo.clone.too-short', { min: REFERENCE_MIN_SEC }));
  }
  // 整段几乎无声的样本克隆不出任何音色（多半选错了文件）
  let energy = 0;
  for (let i = 0; i < prepared.pcm16.length; i++) energy += prepared.pcm16[i] ** 2;
  if (Math.sqrt(energy / prepared.pcm16.length) / 32768 < SILENT_RMS) {
    throw new Error(t('mimo.clone.silent'));
  }
  const wav = encodeWavPcm16(prepared.pcm16, prepared.sampleRate);
  const hash = await sha256HexBytes(wav);
  return {
    hash,
    dataUrl: referenceDataUrl(wav),
    durationSec: prepared.durationSec,
    bytes: wav.byteLength,
    createdAt: Date.now(),
  };
}

/**
 * 导入用户上传的参考音频：校验 → 处理 → 按内容哈希写入 IndexedDB。
 * 相同音频重复导入只会存一份（内容寻址），返回的 hash 写入账号的 cloneVoices 元数据。
 */
export async function importMimoReference(
  file: { name: string; bytes: ArrayBuffer },
  deps: ReferenceDeps = {},
): Promise<ReferenceRecord> {
  if (!/\.(mp3|wav)$/i.test(file.name.trim())) {
    throw new Error(t('mimo.clone.unsupported-file'));
  }
  if (file.bytes.byteLength > MIMO_REFERENCE_MAX_UPLOAD_BYTES) {
    throw new Error(
      t('mimo.clone.file-too-large', { mb: MIMO_REFERENCE_MAX_UPLOAD_BYTES / 1024 / 1024 }),
    );
  }
  const record = await buildRecord(file.bytes, deps.decode);
  const key = userKey(record.hash);
  await requireStore(deps.store).set(key, record);
  return remember(key, record);
}

/**
 * 删除一条用户上传的参考音频（内置示例的缓存不在此列）。
 * 调用方多为 fire-and-forget（弹窗关闭、删除账号），存储未配置时静默返回。
 */
export async function deleteMimoReference(hash: string, s?: MetaStore): Promise<void> {
  const target = s ?? store;
  const key = userKey(hash);
  referenceMemory.delete(key);
  if (!target) return;
  await target.delete(key);
}

/**
 * 回收不再被任何账号引用的参考音频。
 * 调用时机：账号编辑弹窗关闭（保存/取消）、删除账号。候选 = 本次编辑新建或不再引用的哈希，
 * 是否保留按传入的全量账号判断——同一份音频被别的账号引用时不能删。
 */
export async function pruneMimoReferences(
  candidates: Iterable<string>,
  accounts: ReadonlyArray<Pick<TtsAccountConfig, 'cloneVoices'>>,
  s?: MetaStore,
): Promise<void> {
  const used = new Set<string>();
  for (const account of accounts) {
    for (const voice of account.cloneVoices ?? []) used.add(voice.hash);
  }
  for (const hash of new Set(candidates)) {
    if (!used.has(hash)) await deleteMimoReference(hash, s);
  }
}

/**
 * 生产解码器：Web Audio decodeAudioData（mp3/wav 通吃，桌面/移动端一致）。
 * 用 24 kHz 的 OfflineAudioContext 解码：Chromium 会把解码结果重采样到上下文采样率，
 * 这样官方 24 kHz 样例不会被升到 48 kHz 后再降回来（少一次重采样）。
 */
export const webAudioDecoder: AudioDecoder = async (data) => {
  const w = window as unknown as {
    OfflineAudioContext?: typeof OfflineAudioContext;
    webkitOfflineAudioContext?: typeof OfflineAudioContext;
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  let ctx: BaseAudioContext;
  let closable: AudioContext | null = null;
  const OfflineCtor = w.OfflineAudioContext ?? w.webkitOfflineAudioContext;
  if (OfflineCtor) {
    ctx = new OfflineCtor(1, 1, REFERENCE_SAMPLE_RATE);
  } else {
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) throw new Error(t('mimo.clone.decode-unsupported'));
    closable = new Ctor();
    ctx = closable;
  }
  try {
    // decodeAudioData 会把传入的缓冲区置为 detached（之后调用方再碰它会抛错）：
    // 交出一份拷贝，不让这个副作用泄漏给调用方
    const buffer = await new Promise<AudioBuffer>((resolve, reject) =>
      ctx.decodeAudioData(data.slice(0), resolve, reject),
    );
    if (!buffer) throw new Error('decodeAudioData returned no buffer');
    const channels: Float32Array[] = [];
    for (let i = 0; i < buffer.numberOfChannels; i++) channels.push(buffer.getChannelData(i));
    return { sampleRate: buffer.sampleRate, channels };
  } catch {
    throw new Error(t('mimo.clone.decode-failed'));
  } finally {
    if (closable) void closable.close().catch(() => {});
  }
};
