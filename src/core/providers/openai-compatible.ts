import type {
  HealthResult,
  HttpFn,
  HttpRequest,
  HttpResponse,
  SynthesizeInput,
  SynthesizeResult,
  TtsAccountConfig,
  TtsProvider,
} from './types';
import type { VoiceOption } from '../voice-catalog';
import { obsidianHttp } from './http';

/** 去掉 baseUrl 尾部斜杠。 */
export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** POST {baseUrl}/v1/audio/speech */
export function speechEndpoint(baseUrl: string): string {
  return `${trimBaseUrl(baseUrl)}/v1/audio/speech`;
}

/** 按优先级探测的音色发现路径。 */
export const OPENAI_VOICE_DISCOVERY_PATHS = ['/v1/voices', '/v1/audio/voices'] as const;

/** 构造按优先级排列的音色发现端点 URL。 */
export function voiceDiscoveryEndpoints(baseUrl: string): string[] {
  const base = trimBaseUrl(baseUrl);
  return OPENAI_VOICE_DISCOVERY_PATHS.map((p) => `${base}${p}`);
}

/** OpenAI 兼容请求体：input + voice（+ 可选 model）。 */
export function buildSpeechBody(input: SynthesizeInput, model?: string): Record<string, unknown> {
  const body: Record<string, unknown> = { input: input.text, voice: input.voice };
  if (model) body.model = model;
  return body;
}

export function bearerHeaders(account: TtsAccountConfig): Record<string, string> {
  return account.apiKey ? { Authorization: `Bearer ${account.apiKey}` } : {};
}

function mimeFromResponse(res: { headers?: Record<string, string> }, fallback: string): string {
  const ct = res.headers?.['content-type'] ?? res.headers?.['Content-Type'] ?? '';
  return ct.includes('audio/') ? ct.split(';')[0] : fallback;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function toVoiceOption(rawId: unknown, rawLabel?: unknown): VoiceOption | null {
  if (typeof rawId !== 'string') return null;
  const id = rawId.trim();
  if (!id) return null;
  const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : id;
  return { id, label };
}

/** 合并多组音色选项：按 ID 去重保序；前序仅含原始 ID 而后续提供了显示名时自动补全显示名。 */
export function mergeVoiceOptions(...lists: ReadonlyArray<readonly VoiceOption[]>): VoiceOption[] {
  const byId = new Map<string, VoiceOption>();
  const out: VoiceOption[] = [];
  for (const list of lists) {
    for (const item of list) {
      const id = item.id.trim();
      if (!id) continue;
      const label = item.label.trim() || id;
      const existing = byId.get(id);
      if (!existing) {
        const option: VoiceOption = { id, label };
        byId.set(id, option);
        out.push(option);
      } else if (existing.label === existing.id && label !== id) {
        existing.label = label;
      }
    }
  }
  return out;
}

function parseVoiceArray(items: unknown[]): VoiceOption[] {
  const out: VoiceOption[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const opt = toVoiceOption(item);
      if (opt) out.push(opt);
      continue;
    }
    if (isPlainObject(item)) {
      const id =
        item['id'] ?? item['voice_id'] ?? item['voice'] ?? item['ShortName'] ?? item['name'];
      const label = item['label'] ?? item['name'] ?? item['display_name'];
      const opt = toVoiceOption(id, label);
      if (opt) out.push(opt);
    }
  }
  return mergeVoiceOptions(out);
}

/** 顶层包含这些键时视为错误/状态包裹对象，不按「音色名映射」误解析。 */
const ERROR_ENVELOPE_KEYS = new Set(['error', 'detail', 'message']);

function parseVoiceMap(obj: Record<string, unknown>, checkEnvelope: boolean): VoiceOption[] {
  const entries = Object.entries(obj);
  if (!entries.length) return [];
  if (checkEnvelope && entries.some(([k]) => ERROR_ENVELOPE_KEYS.has(k))) return [];
  const out: VoiceOption[] = [];
  for (const [k, v] of entries) {
    if (typeof v === 'string') {
      const opt = toVoiceOption(k, v);
      if (opt) out.push(opt);
    } else if (isPlainObject(v)) {
      const label = v['label'] ?? v['name'] ?? v['display_name'];
      const opt = toVoiceOption(k, label);
      if (opt) out.push(opt);
    }
  }
  return mergeVoiceOptions(out);
}

/**
 * 解析兼容服务端点返回的音色 JSON：
 * - `{ "voices": [{ "id", "label" | "name" }] }` / `{ "voices": ["alloy", ...] }`
 * - `{ "data": [{ "id", "name" | "label" }] }` / `{ "data": ["alloy", ...] }`
 * - 纯数组 `["alloy", ...]` / `[{ "id", "name" }]`
 * - 对象键映射 `{ "Serena": {...} }` / `{ "Junhao": "标准男声" }`
 */
export function parseDiscoveredVoices(json: unknown): VoiceOption[] {
  if (Array.isArray(json)) return parseVoiceArray(json);
  if (!isPlainObject(json)) return [];
  if (Array.isArray(json['voices'])) return parseVoiceArray(json['voices']);
  if (Array.isArray(json['data'])) return parseVoiceArray(json['data']);
  if (isPlainObject(json['voices'])) return parseVoiceMap(json['voices'], false);
  if (isPlainObject(json['data'])) return parseVoiceMap(json['data'], false);
  return parseVoiceMap(json, true);
}

/**
 * 解析账号自定义音色文本（存储在 account.extra.voices）。
 * 支持换行或逗号（`,` / `，`）分隔，每项支持 `id` 或 `id: 显示名`（兼容中文冒号 `：`）。
 */
export function parseCustomVoices(raw: string | undefined): VoiceOption[] {
  if (!raw) return [];
  const out: VoiceOption[] = [];
  for (const part of raw.split(/[\r\n,，]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.search(/[:：]/);
    if (colonIdx > 0) {
      const id = trimmed.slice(0, colonIdx).trim();
      const label = trimmed.slice(colonIdx + 1).trim();
      if (id) out.push({ id, label: label || id });
    } else {
      out.push({ id: trimmed, label: trimmed });
    }
  }
  return mergeVoiceOptions(out);
}

const DISCOVERY_TIMEOUT_MS = 5_000;
/** 探测成功或端点明确不支持（如 404）的轻量内存缓存时长，避免反复切换面板打重复 404。 */
const CACHE_TTL_OK_MS = 5 * 60_000;
/** 网络异常/超时使用较短缓存，本地服务稍后启动后可较快恢复发现。 */
const CACHE_TTL_ERROR_MS = 30_000;

interface DiscoveryCacheEntry {
  voices: VoiceOption[];
  expiresAt: number;
}

const discoveryCache = new Map<string, DiscoveryCacheEntry>();

function discoveryCacheKey(account: TtsAccountConfig): string {
  return `${account.id}\u0000${trimBaseUrl(account.baseUrl?.trim() ?? '')}\u0000${account.apiKey ?? ''}`;
}

/** 清除 OpenAI 兼容端点的音色发现缓存（不传 accountId 则清空全部）。 */
export function clearOpenAiVoiceCache(accountId?: string): void {
  if (!accountId) {
    discoveryCache.clear();
    return;
  }
  const prefix = `${accountId}\u0000`;
  for (const key of Array.from(discoveryCache.keys())) {
    if (key.startsWith(prefix)) discoveryCache.delete(key);
  }
}

async function requestWithTimeout(
  http: HttpFn,
  req: HttpRequest,
  timeoutMs: number,
): Promise<HttpResponse> {
  if (timeoutMs <= 0) return http(req);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      http(req),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('voice discovery timeout')), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function readJsonPayload(res: HttpResponse): unknown {
  try {
    if (res.json !== undefined) return res.json;
  } catch {
    /* 非 JSON 响应体在 obsidianHttp 里访问 res.json 会抛 SyntaxError */
  }
  try {
    if (typeof res.text === 'string' && res.text.trim()) {
      return JSON.parse(res.text);
    }
  } catch {
    /* 忽略非 JSON 响应体 */
  }
  return null;
}

/** 按顺序探测 `/v1/voices` → `/v1/audio/voices`，失败静默返回空数组。 */
export async function discoverOpenAiVoices(
  account: TtsAccountConfig,
  http: HttpFn = obsidianHttp,
  opts: { bypassCache?: boolean; timeoutMs?: number } = {},
): Promise<VoiceOption[]> {
  const baseUrl = account.baseUrl?.trim();
  if (!baseUrl) return [];

  const cacheKey = discoveryCacheKey(account);
  const now = Date.now();
  if (!opts.bypassCache) {
    const hit = discoveryCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return hit.voices.map((v) => ({ ...v }));
    }
  }

  const headers = bearerHeaders(account);
  const timeoutMs = opts.timeoutMs ?? DISCOVERY_TIMEOUT_MS;
  let hadNetworkError = false;
  let discovered: VoiceOption[] = [];

  for (const url of voiceDiscoveryEndpoints(baseUrl)) {
    try {
      const res = await requestWithTimeout(http, { url, method: 'GET', headers }, timeoutMs);
      if (res.status !== 200) continue;
      const parsed = parseDiscoveredVoices(readJsonPayload(res));
      if (parsed.length) {
        discovered = parsed;
        break;
      }
    } catch {
      hadNetworkError = true;
    }
  }

  const ttl = discovered.length === 0 && hadNetworkError ? CACHE_TTL_ERROR_MS : CACHE_TTL_OK_MS;
  discoveryCache.set(cacheKey, { voices: discovered, expiresAt: Date.now() + ttl });
  return discovered.map((v) => ({ ...v }));
}

/**
 * OpenAI 兼容端点（任意 /v1/audio/speech 形态的自托管或云端服务）。
 * 支持自动发现音色（/v1/voices → /v1/audio/voices）与账号自定义多音色合并展示。
 */
export const openaiCompatibleProvider: TtsProvider = {
  id: 'openai-compatible',
  name: 'OpenAI 兼容端点',
  capabilities: { cacheable: true, pregeneratable: true, voiceList: true, direct: false },
  defaults: () => ({ baseUrl: 'http://127.0.0.1:8880', voice: 'alloy', language: 'Chinese' }),
  clearVoiceCache(accountId?: string) {
    clearOpenAiVoiceCache(accountId);
  },
  async listVoiceOptions(account, http = obsidianHttp): Promise<VoiceOption[]> {
    const discovered = await discoverOpenAiVoices(account, http);
    const custom = parseCustomVoices(account.extra?.['voices']);
    const fallback = account.voice?.trim()
      ? [{ id: account.voice.trim(), label: account.voice.trim() }]
      : [];
    return mergeVoiceOptions(discovered, custom, fallback);
  },
  async listVoices(account, http = obsidianHttp): Promise<string[]> {
    const options = await this.listVoiceOptions!(account, http);
    return options.map((v) => v.id);
  },
  async checkHealth(account, http = obsidianHttp): Promise<HealthResult> {
    clearOpenAiVoiceCache(account.id);
    const discovered = await discoverOpenAiVoices(account, http, { bypassCache: true });
    const custom = parseCustomVoices(account.extra?.['voices']);
    const probeVoice = account.voice?.trim() || discovered[0]?.id || custom[0]?.id || 'alloy';
    try {
      await synthesizeSpeech(
        account,
        { text: '你好', voice: probeVoice, language: account.language },
        http,
      );
      return { ok: true, discoveredVoices: discovered.length };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
  },
  async synthesize(account, input, http = obsidianHttp): Promise<SynthesizeResult> {
    return synthesizeSpeech(account, input, http);
  },
};

async function synthesizeSpeech(
  account: TtsAccountConfig,
  input: SynthesizeInput,
  http: HttpFn,
): Promise<SynthesizeResult> {
  if (!account.baseUrl) throw new Error('missing baseUrl');
  const res = await http({
    url: speechEndpoint(account.baseUrl),
    method: 'POST',
    headers: { ...bearerHeaders(account), 'Content-Type': 'application/json' },
    body: JSON.stringify(buildSpeechBody(input, account.model)),
  });
  if (res.status !== 200) {
    const detail = res.text ? `: ${res.text.slice(0, 120)}` : '';
    throw new Error(`TTS HTTP ${res.status}${detail}`);
  }
  const data = res.arrayBuffer;
  if (!data || data.byteLength === 0) throw new Error('TTS 返回空');
  return { data, mime: mimeFromResponse(res, 'audio/mpeg') };
}
