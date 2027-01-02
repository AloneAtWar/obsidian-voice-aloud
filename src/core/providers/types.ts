import type { VoiceOption } from '../voice-catalog';

/** TTS 供应商层的统一契约：所有适配器实现此接口，注册进 registry。 */

export interface SynthesizeInput {
  text: string;
  voice: string;
  language: string;
}

export interface SynthesizeResult {
  data: ArrayBuffer;
  mime: string;
}

export interface ProviderCapabilities {
  /** 合成结果可落缓存（Web Speech 为 false：拿不到音频字节） */
  cacheable: boolean;
  /** 支持整篇预生成 */
  pregeneratable: boolean;
  /** 支持从端点拉取音色列表 */
  voiceList: boolean;
  /** 直接语音合成路径（不经音频数据，如 Web Speech） */
  direct: boolean;
}

/**
 * 克隆音色元数据（目前仅 MiMo）。音频本体按内容哈希存在 IndexedDB，不进 data.json；
 * 内置的官方示例克隆音色由供应商静态定义，不在此列。
 */
export interface CloneVoiceMeta {
  id: string;
  name: string;
  /** 参考音频（处理后的 WAV）内容哈希：定位存储记录，并参与音频缓存键。 */
  hash: string;
  durationSec?: number;
  bytes?: number;
}

/** 用户添加的供应商实例（provider = 供应商类型，account = 一套配置）。 */
export interface TtsAccountConfig {
  id: string;
  name: string;
  providerId: string;
  baseUrl?: string;
  /** Azure 语音服务区域（如 eastus）；也接受完整 URL，自动提取区域名。 */
  region?: string;
  apiKey?: string;
  model?: string;
  voice: string;
  language: string;
  /** 供应商私有选项，如 MiMo 的风格指令 */
  extra?: Record<string, string>;
  /** 上传参考音频生成的克隆音色（目前仅 MiMo）。 */
  cloneVoices?: CloneVoiceMeta[];
  /** 预生成队列：该账号的最大并发合成请求数（1–8，缺省 1）。 */
  maxConcurrency?: number;
  /** 预生成队列：本地 TTS 标记；所有本地账号共享「本地 TTS 总并发」全局上限。 */
  isLocalTts?: boolean;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  json?: unknown;
  arrayBuffer?: ArrayBuffer;
  text?: string;
  headers?: Record<string, string>;
}

/** HTTP 函数可注入：生产走 obsidian requestUrl，测试注入假实现。 */
export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

export interface HealthResult {
  ok: boolean;
  message?: string;
  /** 支持音色发现的供应商在健康检查时附带发现到的音色数量。 */
  discoveredVoices?: number;
}

export interface TtsProvider {
  readonly id: string;
  readonly name: string;
  /** 请求体形态版本（如 Azure 的 SSML 语言域）：参与音频缓存键，改动请求生成逻辑后递增 → 旧缓存自动失效。 */
  readonly cacheRevision?: string;
  /** 播放面板音色显示名（voice id → 文案）。缺省时按音色 ID 格式化。 */
  readonly voiceLabels?: Readonly<Record<string, string>>;
  readonly capabilities: ProviderCapabilities;
  /** 新账号的默认字段（不含 id/name）。 */
  defaults(): Partial<TtsAccountConfig>;
  listVoices(account: TtsAccountConfig, http?: HttpFn): Promise<string[]>;
  /** 带显示名的音色列表（支持动态发现 label 的供应商实现此方法；缺省时回退 listVoices + voiceLabels）。 */
  listVoiceOptions?(account: TtsAccountConfig, http?: HttpFn): Promise<VoiceOption[]>;
  /** 清除该供应商的音色发现内存缓存（账号变更或测试连接时调用）。 */
  clearVoiceCache?(accountId?: string): void;
  /**
   * 返回参与音频缓存键的「音色参考指纹」：克隆音色为参考音频的内容哈希，
   * 替换参考音频 → 指纹变 → 该音色的旧缓存自动失效。非克隆音色返回 undefined（键值不变）。
   * 实现不应抛错：拿不到参考时返回 undefined，由 synthesize 给出明确错误。
   */
  voiceReference?(
    account: TtsAccountConfig,
    voice: string,
    http?: HttpFn,
  ): Promise<string | undefined>;
  checkHealth?(account: TtsAccountConfig, http?: HttpFn): Promise<HealthResult>;
  synthesize(
    account: TtsAccountConfig,
    input: SynthesizeInput,
    http?: HttpFn,
  ): Promise<SynthesizeResult>;
  /** direct 供应商：直接合成播放。 */
  speakDirect?(
    text: string,
    opts: { rate: number; language: string },
    onEnd: () => void,
    onError: (message: string) => void,
  ): void;
  cancelDirect?(): void;
}

export const LANGUAGES = ['Chinese', 'English', 'Japanese', 'Korean', 'Auto'] as const;
