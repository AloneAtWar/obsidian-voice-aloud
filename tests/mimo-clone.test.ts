import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MetaStore } from '../src/core/cache/indexeddb';
import { SynthService } from '../src/core/synth-service';
import { audioCacheKey } from '../src/core/cache/key';
import type { AudioStorage } from '../src/core/cache/storage';
import {
  MIMO_BUILTIN_CLONE_VOICES,
  MIMO_CLONE_PREFIX,
  MIMO_SAMPLE_CDN,
  configureMimoReferenceStore,
  deleteMimoReference,
  importMimoReference,
  pruneMimoReferences,
  resolveMimoVoiceSource,
  webAudioDecoder,
  type AudioDecoder,
  type ReferenceRecord,
} from '../src/core/providers/mimo-clone';
import {
  MIMO_CLONE_MODEL,
  mimoProvider,
  mimoVoiceIds,
  MIMO_VOICES,
} from '../src/core/providers/mimo';
import { MIMO_MODEL } from '../src/core/providers/mimo-audio';
import type { HttpFn, TtsAccountConfig } from '../src/core/providers/types';

/** 内存版 meta 表（结构兼容 IndexedDbMetaStore）。 */
class FakeStore implements MetaStore {
  map = new Map<string, unknown>();
  async get<T>(key: string): Promise<T | null> {
    return (this.map.get(key) as T | undefined) ?? null;
  }
  async set<T>(key: string, value: T): Promise<void> {
    this.map.set(key, value);
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }
}

/**
 * 假解码器：文件开头写一段 ASCII 参数（RATE=…;SEC=…;AMP=…;），据此生成纯音，
 * 模拟 Web Audio 解码出的 PCM。不认识的内容一律视为损坏文件。
 */
function fakeAudioBytes(opts: {
  rate: number;
  sec: number;
  amp?: number;
  silent?: boolean;
}): ArrayBuffer {
  const header = `RATE=${opts.rate};SEC=${opts.sec};AMP=${opts.amp ?? 0.5};SILENT=${opts.silent ? 1 : 0};`;
  const bytes = new Uint8Array(1024 + 16);
  bytes.set(new TextEncoder().encode(header));
  return bytes.buffer;
}

const fakeDecoder: AudioDecoder = async (data) => {
  const text = new TextDecoder().decode(new Uint8Array(data, 0, Math.min(200, data.byteLength)));
  const num = (key: string): number => {
    const m = new RegExp(`${key}=(\\d+(?:\\.\\d+)?)`).exec(text);
    return m ? Number(m[1]) : NaN;
  };
  const rate = num('RATE');
  if (!rate) throw new Error('corrupt file');
  const sec = num('SEC');
  const amp = num('AMP');
  const silent = num('SILENT') === 1;
  const samples = new Float32Array(Math.round(sec * rate));
  if (!silent) {
    for (let i = 0; i < samples.length; i++)
      samples[i] = amp * Math.sin((2 * Math.PI * 440 * i) / rate);
  }
  return { sampleRate: rate, channels: [samples] };
};

const USER_KEY = (hash: string): string => `mimo-ref:${hash}`;
const BUILTIN_KEY = (id: string): string => `mimo-ref:builtin:${id}`;

function recordOf(hash: string, dataUrl = `data:audio/wav;base64,${hash}`): ReferenceRecord {
  return { hash, dataUrl, durationSec: 9.5, bytes: 456000, createdAt: 1 };
}

const mimoAccount = (patch: Partial<TtsAccountConfig> = {}): TtsAccountConfig => ({
  id: 'mimo-1',
  name: 'MiMo',
  providerId: 'mimo',
  apiKey: 'sk-test',
  voice: 'mimo_default',
  language: 'Chinese',
  ...patch,
});

/** 记录 POST 请求体并返回一段假音频的 http。 */
function ttsHttp(seen: Array<Record<string, unknown>> = []): HttpFn {
  return async (req) => {
    if (req.method === 'GET') return { status: 404 };
    seen.push(JSON.parse(req.body ?? '{}'));
    return { status: 200, json: { choices: [{ message: { audio: { data: btoa('mp3') } } }] } };
  };
}

function decodeDataUrl(url: string): Uint8Array {
  return new Uint8Array(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
}

let store: FakeStore;

beforeEach(() => {
  store = new FakeStore();
  configureMimoReferenceStore(store, fakeDecoder);
});

afterEach(() => {
  configureMimoReferenceStore(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('mimo-clone / 内置官方示例定义', () => {
  it('共 4 个，ID 唯一且带克隆前缀，文件名与 CDN 目录来自 issue 核实的事实', () => {
    expect(MIMO_BUILTIN_CLONE_VOICES).toHaveLength(4);
    const ids = MIMO_BUILTIN_CLONE_VOICES.map((v) => v.id);
    expect(new Set(ids).size).toBe(4);
    for (const v of MIMO_BUILTIN_CLONE_VOICES) {
      expect(v.id.startsWith(MIMO_CLONE_PREFIX)).toBe(true);
      expect(MIMO_SAMPLE_CDN + v.file).toMatch(
        /^https:\/\/aistudio-cdn\.xiaomimimo\.com\/xiaomimimo-static\/blog\/tts-2-5\/voice-design-\d-[a-z-]+\.wav$/,
      );
    }
    expect(MIMO_BUILTIN_CLONE_VOICES.map((v) => v.file)).toEqual([
      'voice-design-3-documentary.wav',
      'voice-design-4-elderly.wav',
      'voice-design-1-heavy-russian-accent.wav',
      'voice-design-2-young-female-extreme-closeup.wav',
    ]);
  });
});

describe('mimo-clone / 统一音色列表', () => {
  it('预置 → 内置官方示例 → 上传的克隆，同一账号混排', async () => {
    const acc = mimoAccount({
      cloneVoices: [
        { id: 'clone-aaaa1111', name: '我的配音', hash: 'h1' },
        { id: 'clone-bbbb2222', name: '  ', hash: 'h2' },
      ],
    });
    const options = await mimoProvider.listVoiceOptions!(acc);
    expect(options.slice(0, MIMO_VOICES.length).map((o) => o.id)).toEqual(MIMO_VOICES);
    expect(options.slice(MIMO_VOICES.length, MIMO_VOICES.length + 4).map((o) => o.label)).toEqual([
      '克隆 · 官方示例 · 纪录片旁白（中文）',
      '克隆 · 官方示例 · 年迈老先生（中文）',
      '克隆 · 官方示例 · 浓重俄式口音（英文）',
      '克隆 · 官方示例 · ASMR 近距离女声（英文）',
    ]);
    expect(options.slice(-2)).toEqual([
      { id: 'clone-aaaa1111', label: '克隆 · 我的配音' },
      // 名字为空时回退显示 ID
      { id: 'clone-bbbb2222', label: '克隆 · clone-bbbb2222' },
    ]);
    expect(await mimoProvider.listVoices(acc)).toEqual(mimoVoiceIds(acc));
    expect(mimoVoiceIds(acc)).toEqual(options.map((o) => o.id));
  });

  it('没有上传克隆的账号只多出 4 个官方示例', async () => {
    const ids = mimoVoiceIds(mimoAccount());
    expect(ids).toHaveLength(MIMO_VOICES.length + 4);
  });

  it('与预置 / 内置 ID 冲突或前缀不对的上传音色不会进入列表', () => {
    const ids = mimoVoiceIds(
      mimoAccount({
        cloneVoices: [
          { id: '茉莉', name: '冒充预置', hash: 'x' },
          { id: MIMO_BUILTIN_CLONE_VOICES[0].id, name: '冒充内置', hash: 'y' },
          { id: 'clone-ok000000', name: '正常', hash: 'z' },
        ],
      }),
    );
    expect(ids.filter((id) => id.startsWith('clone-')).slice(0, 5)).toEqual([
      ...MIMO_BUILTIN_CLONE_VOICES.map((v) => v.id),
      'clone-ok000000',
    ]);
  });
});

describe('mimo-clone / resolveMimoVoiceSource', () => {
  it('预置 / 内置 / 上传 / 已删除 四种来源', () => {
    const acc = mimoAccount({ cloneVoices: [{ id: 'clone-user0001', name: 'u', hash: 'h' }] });
    expect(resolveMimoVoiceSource(acc, '茉莉')).toEqual({ kind: 'preset' });
    expect(resolveMimoVoiceSource(acc, 'v')).toEqual({ kind: 'preset' });
    expect(resolveMimoVoiceSource(acc, MIMO_BUILTIN_CLONE_VOICES[1].id)).toEqual({
      kind: 'builtin',
      voice: MIMO_BUILTIN_CLONE_VOICES[1],
    });
    expect(resolveMimoVoiceSource(acc, 'clone-user0001')).toEqual({
      kind: 'user',
      meta: { id: 'clone-user0001', name: 'u', hash: 'h' },
    });
    expect(resolveMimoVoiceSource(acc, 'clone-gone00000')).toEqual({
      kind: 'missing',
      voice: 'clone-gone00000',
    });
  });
});

describe('mimo-clone / synthesize 按音色分流模型', () => {
  it('预置音色：仍走 mimo-v2.5-tts，voice 原样，不读参考音频', async () => {
    const getSpy = vi.spyOn(store, 'get');
    const bodies: Array<Record<string, unknown>> = [];
    const r = await mimoProvider.synthesize(
      mimoAccount({ extra: { style: '温柔' } }),
      { text: '你好', voice: '茉莉', language: 'Chinese' },
      ttsHttp(bodies),
    );
    expect(r.mime).toBe('audio/mpeg');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({
      model: MIMO_MODEL,
      messages: [
        { role: 'user', content: '温柔' },
        { role: 'assistant', content: '你好' },
      ],
      audio: { format: 'mp3', voice: '茉莉' },
    });
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('上传的克隆音色：走 voiceclone，audio.voice 换成参考音频 DataURL，风格指令仍生效', async () => {
    store.map.set(USER_KEY('h-user'), recordOf('h-user', 'data:audio/wav;base64,UkVG'));
    const bodies: Array<Record<string, unknown>> = [];
    const r = await mimoProvider.synthesize(
      mimoAccount({
        extra: { style: '东北话' },
        cloneVoices: [{ id: 'clone-user0001', name: '我', hash: 'h-user' }],
      }),
      { text: '你好', voice: 'clone-user0001', language: 'Chinese' },
      ttsHttp(bodies),
    );
    expect(r.mime).toBe('audio/mpeg');
    expect(bodies[0]).toEqual({
      model: MIMO_CLONE_MODEL,
      messages: [
        { role: 'user', content: '东北话' },
        { role: 'assistant', content: '你好' },
      ],
      audio: { format: 'mp3', voice: 'data:audio/wav;base64,UkVG' },
    });
  });

  it('已删除的克隆音色 / 参考音频丢失：给出可操作的错误，不发请求', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const http = ttsHttp(bodies);
    const acc = mimoAccount({ cloneVoices: [{ id: 'clone-user0001', name: '我', hash: 'lost' }] });
    await expect(
      mimoProvider.synthesize(
        acc,
        { text: 'x', voice: 'clone-deadbeef', language: 'Chinese' },
        http,
      ),
    ).rejects.toThrow('克隆音色已删除');
    await expect(
      mimoProvider.synthesize(
        acc,
        { text: 'x', voice: 'clone-user0001', language: 'Chinese' },
        http,
      ),
    ).rejects.toThrow('参考音频已丢失');
    expect(bodies).toHaveLength(0);
  });

  it('参考音频只在首次读取时访问存储，之后命中内存缓存', async () => {
    store.map.set(USER_KEY('h-mem'), recordOf('h-mem'));
    const getSpy = vi.spyOn(store, 'get');
    const acc = mimoAccount({ cloneVoices: [{ id: 'clone-user0001', name: '我', hash: 'h-mem' }] });
    for (let i = 0; i < 3; i++) {
      await mimoProvider.synthesize(
        acc,
        { text: `句${i}`, voice: 'clone-user0001', language: 'Chinese' },
        ttsHttp(),
      );
    }
    expect(getSpy).toHaveBeenCalledTimes(1);
  });
});

describe('mimo-clone / 内置官方示例：首次使用时下载', () => {
  const documentary = MIMO_BUILTIN_CLONE_VOICES[0];

  function cdnHttp(log: { gets: string[]; status?: number }): HttpFn {
    return async (req) => {
      if (req.method === 'GET') {
        log.gets.push(req.url);
        if (log.status && log.status !== 200) return { status: log.status };
        return { status: 200, arrayBuffer: fakeAudioBytes({ rate: 44100, sec: 24 }) };
      }
      return { status: 200, json: { choices: [{ message: { audio: { data: btoa('mp3') } } }] } };
    };
  }

  it('首次合成：GET CDN → 处理成 24k 单声道 WAV → 存 IndexedDB；之后再合成不再下载', async () => {
    const log = { gets: [] as string[] };
    const http = cdnHttp(log);
    const input = { text: '你好', voice: documentary.id, language: 'Chinese' };
    await mimoProvider.synthesize(mimoAccount(), input, http);
    await mimoProvider.synthesize(mimoAccount(), input, http);

    expect(log.gets).toEqual([`${MIMO_SAMPLE_CDN}${documentary.file}`]);
    const record = store.map.get(BUILTIN_KEY(documentary.id)) as ReferenceRecord;
    expect(record.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(record.dataUrl.startsWith('data:audio/wav;base64,')).toBe(true);
    // 与 issue 的目标规格对齐：单声道 24 kHz PCM16，约 10 秒 → 约 480 KB
    expect(record.durationSec).toBeLessThanOrEqual(10);
    expect(record.durationSec).toBeGreaterThan(8);
    expect(record.bytes).toBe(44 + Math.round(record.durationSec * 24000) * 2);
    const wav = decodeDataUrl(record.dataUrl);
    expect(record.hash).toBe(createHash('sha256').update(wav).digest('hex'));
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(new DataView(wav.buffer, wav.byteOffset).getUint32(24, true)).toBe(24000);
    expect(new DataView(wav.buffer, wav.byteOffset).getUint16(22, true)).toBe(1);
  });

  it('并发首用只下载一次', async () => {
    const log = { gets: [] as string[] };
    const http = cdnHttp(log);
    const acc = mimoAccount();
    await Promise.all(
      [1, 2, 3].map((i) =>
        mimoProvider.synthesize(
          acc,
          { text: `句${i}`, voice: documentary.id, language: 'Chinese' },
          http,
        ),
      ),
    );
    expect(log.gets).toHaveLength(1);
  });

  it('下载失败：HTTP 错误 / 网络异常 / 文件损坏 都给出明确错误，且不留下半成品缓存', async () => {
    await expect(
      mimoProvider.synthesize(
        mimoAccount(),
        { text: 'x', voice: documentary.id, language: 'Chinese' },
        cdnHttp({ gets: [], status: 404 }),
      ),
    ).rejects.toThrow('HTTP 404');
    const offline: HttpFn = async () => {
      throw new Error('net::ERR_INTERNET_DISCONNECTED');
    };
    await expect(
      mimoProvider.synthesize(
        mimoAccount(),
        { text: 'x', voice: documentary.id, language: 'Chinese' },
        offline,
      ),
    ).rejects.toThrow('ERR_INTERNET_DISCONNECTED');
    const corrupt: HttpFn = async (req) =>
      req.method === 'GET'
        ? { status: 200, arrayBuffer: new TextEncoder().encode('<html>').buffer }
        : { status: 200 };
    await expect(
      mimoProvider.synthesize(
        mimoAccount(),
        { text: 'x', voice: documentary.id, language: 'Chinese' },
        corrupt,
      ),
    ).rejects.toThrow('corrupt file');
    expect(store.map.has(BUILTIN_KEY(documentary.id))).toBe(false);

    // 网络恢复后可以重试成功
    await mimoProvider.synthesize(
      mimoAccount(),
      { text: 'x', voice: documentary.id, language: 'Chinese' },
      cdnHttp({ gets: [] }),
    );
    expect(store.map.has(BUILTIN_KEY(documentary.id))).toBe(true);
  });

  it('测试连接（checkHealth）同样会触发首用下载', async () => {
    const log = { gets: [] as string[] };
    const r = await mimoProvider.checkHealth!(mimoAccount({ voice: documentary.id }), cdnHttp(log));
    expect(r).toEqual({ ok: true });
    expect(log.gets).toHaveLength(1);
  });
});

describe('mimo-clone / voiceReference：参考音频哈希进缓存键', () => {
  it('预置音色为 undefined；克隆音色返回内容哈希', async () => {
    store.map.set(USER_KEY('h-ref'), recordOf('h-ref'));
    const acc = mimoAccount({ cloneVoices: [{ id: 'clone-user0001', name: '我', hash: 'h-ref' }] });
    expect(await mimoProvider.voiceReference!(acc, '茉莉', ttsHttp())).toBeUndefined();
    expect(await mimoProvider.voiceReference!(acc, 'clone-user0001', ttsHttp())).toBe('h-ref');
  });

  it('拿不到参考音频时不抛错（返回 undefined）', async () => {
    const acc = mimoAccount({ cloneVoices: [{ id: 'clone-user0001', name: '我', hash: 'lost' }] });
    expect(await mimoProvider.voiceReference!(acc, 'clone-user0001', ttsHttp())).toBeUndefined();
    expect(await mimoProvider.voiceReference!(acc, 'clone-deadbeef', ttsHttp())).toBeUndefined();
  });

  it('SynthService.keyFor：替换参考音频 → 键变；预置音色的键与旧版逐字节一致', async () => {
    const synth = new SynthService({} as AudioStorage);
    store.map.set(USER_KEY('h-v1'), recordOf('h-v1'));
    store.map.set(USER_KEY('h-v2'), recordOf('h-v2'));
    const mk = (hash: string): TtsAccountConfig =>
      mimoAccount({
        extra: { style: '温柔' },
        cloneVoices: [{ id: 'clone-user0001', name: '我', hash }],
      });
    const k1 = await synth.keyFor(mk('h-v1'), 'clone-user0001', '你好');
    const k2 = await synth.keyFor(mk('h-v2'), 'clone-user0001', '你好');
    const k1Again = await synth.keyFor(mk('h-v1'), 'clone-user0001', '你好');
    expect(k1).not.toBe(k2);
    expect(k1).toBe(k1Again);

    // 预置音色：没有 ref= 字段，键与不接触本功能的计算完全一致（升级后旧缓存继续命中）
    const presetAcc = mimoAccount({ extra: { style: '温柔' } });
    expect(await synth.keyFor(presetAcc, '茉莉', '你好')).toBe(
      await audioCacheKey({
        accountId: 'mimo-1',
        providerId: 'mimo',
        model: undefined,
        voice: '茉莉',
        language: 'Chinese',
        extra: 'style=温柔',
        text: '你好',
      }),
    );
    // 给账号增删克隆音色 / 替换别的音色的参考音频，都不影响预置音色的键
    expect(
      await synth.keyFor(
        { ...presetAcc, cloneVoices: [{ id: 'clone-user0001', name: '我', hash: 'whatever' }] },
        '茉莉',
        '你好',
      ),
    ).toBe(await synth.keyFor(presetAcc, '茉莉', '你好'));
    // 克隆音色的键 ≠ 同 ID 不带参考哈希的键
    expect(k1).not.toBe(
      await audioCacheKey({
        accountId: 'mimo-1',
        providerId: 'mimo',
        model: undefined,
        voice: 'clone-user0001',
        language: 'Chinese',
        extra: 'style=温柔',
        text: '你好',
      }),
    );
  });
});

describe('mimo-clone / importMimoReference', () => {
  it('导入：校验后处理并存入 IndexedDB（按内容哈希寻址）', async () => {
    const r = await importMimoReference({
      name: '我的声音.MP3',
      bytes: fakeAudioBytes({ rate: 44100, sec: 41.6 }),
    });
    expect(r.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.durationSec).toBeLessThanOrEqual(10);
    expect(r.durationSec).toBeGreaterThan(8);
    const stored = store.map.get(USER_KEY(r.hash)) as ReferenceRecord;
    expect(stored).toEqual(r);
    expect(stored.dataUrl.startsWith('data:audio/wav;base64,')).toBe(true);
    // DataURL 解回的字节就是哈希对应的 WAV
    expect(createHash('sha256').update(decodeDataUrl(stored.dataUrl)).digest('hex')).toBe(r.hash);
  });

  it('相同音频重复导入得到同一哈希（内容寻址，不会存两份）', async () => {
    const a = await importMimoReference({
      name: 'a.wav',
      bytes: fakeAudioBytes({ rate: 24000, sec: 8 }),
    });
    const b = await importMimoReference({
      name: 'b.mp3',
      bytes: fakeAudioBytes({ rate: 24000, sec: 8 }),
    });
    expect(b.hash).toBe(a.hash);
    expect(
      [...store.map.keys()].filter((k) => k.startsWith('mimo-ref:') && !k.includes('builtin')),
    ).toEqual([USER_KEY(a.hash)]);
  });

  it('格式 / 大小 / 时长校验给出对应错误', async () => {
    await expect(
      importMimoReference({ name: 'clip.flac', bytes: fakeAudioBytes({ rate: 24000, sec: 8 }) }),
    ).rejects.toThrow('仅支持 mp3 / wav');
    await expect(
      importMimoReference({ name: 'big.wav', bytes: new ArrayBuffer(51 * 1024 * 1024) }),
    ).rejects.toThrow('文件过大');
    await expect(
      importMimoReference({ name: 'short.wav', bytes: fakeAudioBytes({ rate: 24000, sec: 0.5 }) }),
    ).rejects.toThrow('太短');
    await expect(
      importMimoReference({
        name: 'silent.wav',
        bytes: fakeAudioBytes({ rate: 24000, sec: 8, silent: true }),
      }),
    ).rejects.toThrow('静音');
    // 解码器自己负责报错原因（生产环境是 webAudioDecoder 的「无法解码」）
    await expect(
      importMimoReference({ name: 'broken.mp3', bytes: new TextEncoder().encode('ID3???').buffer }),
    ).rejects.toThrow('corrupt file');
    expect(store.map.size).toBe(0);
  });
});

describe('mimo-clone / 删除与回收', () => {
  it('deleteMimoReference 删记录并清掉内存缓存；再次使用需重新导入', async () => {
    const r = await importMimoReference({
      name: 'a.wav',
      bytes: fakeAudioBytes({ rate: 24000, sec: 8 }),
    });
    const acc = mimoAccount({ cloneVoices: [{ id: 'clone-user0001', name: '我', hash: r.hash }] });
    await mimoProvider.synthesize(
      acc,
      { text: 'x', voice: 'clone-user0001', language: 'Chinese' },
      ttsHttp(),
    );
    await deleteMimoReference(r.hash);
    expect(store.map.has(USER_KEY(r.hash))).toBe(false);
    await expect(
      mimoProvider.synthesize(
        acc,
        { text: 'x', voice: 'clone-user0001', language: 'Chinese' },
        ttsHttp(),
      ),
    ).rejects.toThrow('参考音频已丢失');
  });

  it('pruneMimoReferences 只删没有账号引用的候选；内置示例缓存不受影响', async () => {
    const a = await importMimoReference({
      name: 'a.wav',
      bytes: fakeAudioBytes({ rate: 24000, sec: 8 }),
    });
    const b = await importMimoReference({
      name: 'b.wav',
      bytes: fakeAudioBytes({ rate: 16000, sec: 8 }),
    });
    store.map.set(BUILTIN_KEY('clone-builtin-x'), recordOf('builtin-x'));
    const keep = { cloneVoices: [{ id: 'clone-keep00001', name: 'k', hash: a.hash }] };

    // 取消编辑：a 被别的账号引用 → 保留；b 无人引用 → 回收
    await pruneMimoReferences([a.hash, b.hash, 'never-existed'], [keep], store);
    expect(store.map.has(USER_KEY(a.hash))).toBe(true);
    expect(store.map.has(USER_KEY(b.hash))).toBe(false);
    expect(store.map.has(BUILTIN_KEY('clone-builtin-x'))).toBe(true);
    expect([...store.map.keys()].filter((k) => k === USER_KEY(a.hash))).toHaveLength(1);
  });
});

describe('mimo-clone / webAudioDecoder（Web Audio 适配）', () => {
  const fakeBuffer = (rate: number) => ({
    sampleRate: rate,
    numberOfChannels: 1,
    getChannelData: () => new Float32Array(24000),
  });

  it('用 24 kHz OfflineAudioContext 解码，且不接管调用方的缓冲区', async () => {
    const input = new ArrayBuffer(64);
    const seen: Array<{ isInput: boolean; bytes: number; contextRate: number }> = [];
    class FakeOfflineContext {
      constructor(
        _channels: number,
        _length: number,
        public sampleRate: number,
      ) {}
      decodeAudioData(data: ArrayBuffer, ok: (b: unknown) => void): void {
        seen.push({
          isInput: data === input,
          bytes: data.byteLength,
          contextRate: this.sampleRate,
        });
        // 真实实现会 detach 传入的缓冲区：用 transfer 如实模拟
        structuredClone(data, { transfer: [data] });
        ok(fakeBuffer(24000));
      }
    }
    vi.stubGlobal('window', { OfflineAudioContext: FakeOfflineContext });

    const r = await webAudioDecoder(input);

    expect(r.sampleRate).toBe(24000);
    expect(r.channels[0].length).toBe(24000);
    // 交给 decodeAudioData 的是拷贝，上下文按 24 kHz 创建
    expect(seen).toEqual([{ isInput: false, bytes: 64, contextRate: 24000 }]);
    // 调用方的缓冲区解码后仍然可用
    expect(input.byteLength).toBe(64);
  });

  it('没有 OfflineAudioContext 时回落 AudioContext，解码后关闭', async () => {
    const close = vi.fn(async () => {});
    class FakeAudioContext {
      close = close;
      decodeAudioData(_data: ArrayBuffer, ok: (b: unknown) => void): void {
        ok(fakeBuffer(48000));
      }
    }
    vi.stubGlobal('window', { AudioContext: FakeAudioContext });

    const r = await webAudioDecoder(new ArrayBuffer(8));

    expect(r.sampleRate).toBe(48000);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('解码失败 / 环境不支持 → 对应文案', async () => {
    vi.stubGlobal('window', {
      OfflineAudioContext: class {
        decodeAudioData(
          _data: ArrayBuffer,
          _ok: (b: unknown) => void,
          fail: (e: unknown) => void,
        ): void {
          fail(new Error('bad audio'));
        }
      },
    });
    await expect(webAudioDecoder(new ArrayBuffer(8))).rejects.toThrow('无法解码');

    vi.stubGlobal('window', {});
    await expect(webAudioDecoder(new ArrayBuffer(8))).rejects.toThrow('不支持音频解码');
  });
});
