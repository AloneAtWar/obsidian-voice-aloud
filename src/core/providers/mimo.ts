import { displayLabel, type VoiceOption } from '../voice-catalog';
import { t } from '../../i18n';
import {
  MIMO_DEFAULT_HOST,
  MIMO_MODEL,
  buildMimoMessages,
  bytesToArrayBuffer,
  extractMimoAudio,
  mimoEndpoint,
  mimoErrorMessageFrom,
  type MimoChatResponse,
} from './mimo-audio';
import {
  MIMO_BUILTIN_CLONE_VOICES,
  MIMO_CLONE_PREFIX,
  resolveMimoReference,
  resolveMimoVoiceSource,
} from './mimo-clone';
import type {
  HealthResult,
  HttpFn,
  SynthesizeResult,
  TtsAccountConfig,
  TtsProvider,
} from './types';
import { obsidianHttp } from './http';

/** 克隆模型：audio.voice 携带参考音频 DataURL（与预置模型共用 chat/completions 接口）。 */
export const MIMO_CLONE_MODEL = 'mimo-v2.5-tts-voiceclone';

export const MIMO_VOICES = [
  'mimo_default',
  '冰糖',
  '茉莉',
  '苏打',
  '白桦',
  'Mia',
  'Chloe',
  'Milo',
  'Dean',
];

/** MiMo 双认证头：api-key 键 + Bearer。 */
export function mimoAuthHeaders(apiKey: string): Record<string, string> {
  return { 'api-key': apiKey, Authorization: `Bearer ${apiKey}` };
}

/**
 * 同一账号的统一音色列表：预置 → 内置官方示例克隆 → 上传的克隆。
 * 三类混排，调用方只认 ID；走哪个模型由 ID 是否带克隆前缀决定（见 resolveMimoVoiceSource）。
 */
export function mimoVoiceOptions(account: TtsAccountConfig): VoiceOption[] {
  const preset: VoiceOption[] = MIMO_VOICES.map((id) => ({ id, label: displayLabel(id) }));
  const builtin: VoiceOption[] = MIMO_BUILTIN_CLONE_VOICES.map((v) => ({
    id: v.id,
    label: t('mimo.clone.label-builtin', { name: t(v.labelKey) }),
  }));
  const taken = new Set<string>([...MIMO_VOICES, ...MIMO_BUILTIN_CLONE_VOICES.map((v) => v.id)]);
  const user: VoiceOption[] = (account.cloneVoices ?? [])
    .filter((v) => v.id.startsWith(MIMO_CLONE_PREFIX) && !taken.has(v.id))
    .map((v) => ({ id: v.id, label: t('mimo.clone.label-user', { name: v.name.trim() || v.id }) }));
  return [...preset, ...builtin, ...user];
}

/** 统一音色列表的 ID（同步，供设置页校验面板选中的音色是否仍存在）。 */
export function mimoVoiceIds(account: TtsAccountConfig): string[] {
  return mimoVoiceOptions(account).map((v) => v.id);
}

/** MiMo 合成请求体。克隆音色时 voice 为参考音频 DataURL、model 为克隆模型。 */
export function buildMimoRequestBody(
  text: string,
  voice: string,
  style?: string,
  model: string = MIMO_MODEL,
): Record<string, unknown> {
  return {
    model,
    messages: buildMimoMessages(text, style),
    audio: { format: 'mp3', voice },
  };
}

async function synthesizeMimo(
  account: TtsAccountConfig,
  text: string,
  voice: string,
  http: HttpFn,
): Promise<ArrayBuffer> {
  const host = account.baseUrl || MIMO_DEFAULT_HOST;
  // 预置音色原样发送；克隆音色换成参考音频 DataURL 并切到 voiceclone 模型
  const source = resolveMimoVoiceSource(account, voice);
  let model = MIMO_MODEL;
  let voiceField = voice;
  if (source.kind !== 'preset') {
    const reference = await resolveMimoReference(source, http);
    model = MIMO_CLONE_MODEL;
    voiceField = reference.dataUrl;
  }
  const res = await http({
    url: mimoEndpoint(host),
    method: 'POST',
    headers: {
      ...mimoAuthHeaders(account.apiKey ?? ''),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(buildMimoRequestBody(text, voiceField, account.extra?.['style'], model)),
  });
  if (res.status === 401) throw new Error('MiMo: invalid API key (HTTP 401)');
  if (res.status === 429) throw new Error('MiMo: rate limit or quota reached (HTTP 429)');
  if (res.status >= 400) {
    const detail = mimoErrorMessageFrom((res.json ?? {}) as MimoChatResponse);
    throw new Error(`MiMo HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
  }
  const result = extractMimoAudio((res.json ?? {}) as Parameters<typeof extractMimoAudio>[0]);
  if (!result.ok) throw new Error(`MiMo: ${result.error}`);
  return bytesToArrayBuffer(result.bytes);
}

/**
 * Xiaomi MiMo TTS 适配器。账号的 baseUrl 填 host（无协议，如 api.xiaomimimo.com），
 * 风格指令配置在账号 extra.style（预置 / 克隆音色都生效）。
 */
export const mimoProvider: TtsProvider = {
  id: 'mimo',
  name: 'Xiaomi MiMo TTS',
  capabilities: { cacheable: true, pregeneratable: true, voiceList: false, direct: false },
  defaults: () => ({ baseUrl: MIMO_DEFAULT_HOST, voice: 'mimo_default', language: 'Chinese' }),
  async listVoices(account: TtsAccountConfig) {
    return mimoVoiceIds(account);
  },
  async listVoiceOptions(account: TtsAccountConfig) {
    return mimoVoiceOptions(account);
  },
  async voiceReference(
    account: TtsAccountConfig,
    voice: string,
    http: HttpFn = obsidianHttp,
  ): Promise<string | undefined> {
    const source = resolveMimoVoiceSource(account, voice);
    if (source.kind === 'preset') return undefined;
    // 顺带确保参考音频就绪（内置示例首次使用时在这里下载），缓存键始终含真实内容哈希
    try {
      return (await resolveMimoReference(source, http)).hash;
    } catch {
      // 拿不到参考音频不阻塞键计算；随后的 synthesize 会抛出明确错误
      return undefined;
    }
  },
  async checkHealth(account, http = obsidianHttp): Promise<HealthResult> {
    if (!account.apiKey) return { ok: false, message: 'missing API key' };
    try {
      await synthesizeMimo(account, '.', account.voice, http);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
  async synthesize(account, input, http = obsidianHttp): Promise<SynthesizeResult> {
    const data = await synthesizeMimo(account, input.text, input.voice, http);
    return { data, mime: 'audio/mpeg' };
  },
};
