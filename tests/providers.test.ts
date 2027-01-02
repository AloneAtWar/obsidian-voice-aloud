import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearOpenAiVoiceCache,
  discoverOpenAiVoices,
  mergeVoiceOptions,
  openaiCompatibleProvider,
  parseCustomVoices,
  parseDiscoveredVoices,
  speechEndpoint,
  voiceDiscoveryEndpoints,
} from '../src/core/providers/openai-compatible';
import {
  buildQwen3Body,
  parseVoicesResponse,
  qwen3Provider,
  voicesEndpoint,
} from '../src/core/providers/qwen3';
import { webspeechProvider } from '../src/core/providers/webspeech';
import { PROVIDERS, getProvider } from '../src/core/providers/registry';
import { resolveActive, DEFAULT_SETTINGS, newAccount } from '../src/core/accounts';
import type { HttpFn, TtsAccountConfig } from '../src/core/providers/types';

const account = (patch: Partial<TtsAccountConfig>): TtsAccountConfig => ({
  id: 'a1',
  name: 'test',
  providerId: 'qwen3-tts',
  voice: 'Serena',
  language: 'Chinese',
  ...patch,
});

describe('openai-compatible', () => {
  beforeEach(() => {
    clearOpenAiVoiceCache();
  });

  it('能力声明开启 voiceList', () => {
    expect(openaiCompatibleProvider.capabilities.voiceList).toBe(true);
  });

  it('speechEndpoint 与 voiceDiscoveryEndpoints 拼接与去斜杠', () => {
    expect(speechEndpoint('http://h:1//')).toBe('http://h:1/v1/audio/speech');
    expect(voiceDiscoveryEndpoints('http://h:1//')).toEqual([
      'http://h:1/v1/voices',
      'http://h:1/v1/audio/voices',
    ]);
  });

  it('parseDiscoveredVoices 兼容多种 JSON 响应形态', () => {
    expect(
      parseDiscoveredVoices({
        voices: [
          { id: 'Junhao', label: '标准男声' },
          { id: 'Wenjing', name: '知性女声' },
        ],
      }),
    ).toEqual([
      { id: 'Junhao', label: '标准男声' },
      { id: 'Wenjing', label: '知性女声' },
    ]);

    expect(parseDiscoveredVoices({ voices: ['alloy', 'echo'] })).toEqual([
      { id: 'alloy', label: 'alloy' },
      { id: 'echo', label: 'echo' },
    ]);

    expect(
      parseDiscoveredVoices({
        object: 'list',
        data: [{ id: 'af_bella', name: 'Bella' }, { id: 'af_heart' }],
      }),
    ).toEqual([
      { id: 'af_bella', label: 'Bella' },
      { id: 'af_heart', label: 'af_heart' },
    ]);

    expect(parseDiscoveredVoices(['alloy', 'nova'])).toEqual([
      { id: 'alloy', label: 'alloy' },
      { id: 'nova', label: 'nova' },
    ]);

    expect(
      parseDiscoveredVoices({
        Serena: { lang: 'zh' },
        Junhao: { label: '标准男声' },
        Vivian: '温柔女声',
        version: 1,
      }),
    ).toEqual([
      { id: 'Serena', label: 'Serena' },
      { id: 'Junhao', label: '标准男声' },
      { id: 'Vivian', label: '温柔女声' },
    ]);

    expect(parseDiscoveredVoices({ error: { message: 'not found' } })).toEqual([]);
    expect(parseDiscoveredVoices({ detail: 'Not Found' })).toEqual([]);
    expect(parseDiscoveredVoices({ voices: [] })).toEqual([]);
    expect(parseDiscoveredVoices(null)).toEqual([]);
  });

  it('parseCustomVoices 支持换行/逗号分隔与 id:显示名', () => {
    expect(parseCustomVoices('alloy, echo，nova')).toEqual([
      { id: 'alloy', label: 'alloy' },
      { id: 'echo', label: 'echo' },
      { id: 'nova', label: 'nova' },
    ]);

    expect(
      parseCustomVoices('Junhao: 标准男声\nSerena：温柔女声\n\nalloy,\nJunhao: 重复忽略'),
    ).toEqual([
      { id: 'Junhao', label: '标准男声' },
      { id: 'Serena', label: '温柔女声' },
      { id: 'alloy', label: 'alloy' },
    ]);

    expect(parseCustomVoices('')).toEqual([]);
    expect(parseCustomVoices(undefined)).toEqual([]);
  });

  it('mergeVoiceOptions 按 ID 去重并保留/补全显示名', () => {
    expect(
      mergeVoiceOptions(
        [
          { id: 'Junhao', label: '标准男声' },
          { id: 'alloy', label: 'alloy' },
        ],
        [
          { id: 'Junhao', label: '自定义名不覆盖已有显示名' },
          { id: 'alloy', label: '中性默认' },
          { id: 'clone-1', label: '克隆音色' },
        ],
        [{ id: 'alloy', label: 'alloy' }],
      ),
    ).toEqual([
      { id: 'Junhao', label: '标准男声' },
      { id: 'alloy', label: '中性默认' },
      { id: 'clone-1', label: '克隆音色' },
    ]);
  });

  it('listVoiceOptions 优先探测 /v1/voices（带 Bearer）并与自定义音色及默认音色合并', async () => {
    const seen: Array<{ url: string; headers?: Record<string, string> }> = [];
    const http: HttpFn = async (req) => {
      seen.push({ url: req.url, headers: req.headers });
      return {
        status: 200,
        json: {
          voices: [
            { id: 'Junhao', label: '标准男声' },
            { id: 'Wenjing', label: '知性女声' },
          ],
        },
      };
    };
    const acc = account({
      id: 'oa-1',
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8880/',
      apiKey: 'secret',
      voice: 'alloy',
      extra: { voices: 'Junhao: 自定义\nclone-1: 克隆音色' },
    });

    const opts = await openaiCompatibleProvider.listVoiceOptions!(acc, http);
    expect(opts).toEqual([
      { id: 'Junhao', label: '标准男声' },
      { id: 'Wenjing', label: '知性女声' },
      { id: 'clone-1', label: '克隆音色' },
      { id: 'alloy', label: 'alloy' },
    ]);
    expect(seen).toEqual([
      { url: 'http://127.0.0.1:8880/v1/voices', headers: { Authorization: 'Bearer secret' } },
    ]);

    // 命中内存缓存，不重复发请求
    const ids = await openaiCompatibleProvider.listVoices(acc, http);
    expect(ids).toEqual(['Junhao', 'Wenjing', 'clone-1', 'alloy']);
    expect(seen).toHaveLength(1);
  });

  it('/v1/voices 返回 404 时回退探测 /v1/audio/voices', async () => {
    const urls: string[] = [];
    const http: HttpFn = async (req) => {
      urls.push(req.url);
      if (req.url.endsWith('/v1/voices')) return { status: 404, text: 'Not Found' };
      return { status: 200, json: { voices: ['af_bella', 'af_heart'] } };
    };
    const acc = account({
      id: 'oa-2',
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8880',
      voice: '',
    });

    const opts = await openaiCompatibleProvider.listVoiceOptions!(acc, http);
    expect(urls).toEqual([
      'http://127.0.0.1:8880/v1/voices',
      'http://127.0.0.1:8880/v1/audio/voices',
    ]);
    expect(opts).toEqual([
      { id: 'af_bella', label: 'af_bella' },
      { id: 'af_heart', label: 'af_heart' },
    ]);
  });

  it('发现端点均 404 或异常时静默回退，缓存避免重复 404，清除缓存后重新探测', async () => {
    let calls = 0;
    const http404: HttpFn = async () => {
      calls++;
      return { status: 404 };
    };
    const acc = account({
      id: 'oa-404',
      providerId: 'openai-compatible',
      baseUrl: 'https://api.openai.com',
      voice: 'alloy',
      extra: { voices: 'nova: 女声, onyx' },
    });

    const first = await openaiCompatibleProvider.listVoiceOptions!(acc, http404);
    expect(first).toEqual([
      { id: 'nova', label: '女声' },
      { id: 'onyx', label: 'onyx' },
      { id: 'alloy', label: 'alloy' },
    ]);
    expect(calls).toBe(2);

    // 再次读取命中缓存，不再打 404
    await openaiCompatibleProvider.listVoiceOptions!(acc, http404);
    expect(calls).toBe(2);

    // 清除缓存后重新探测
    openaiCompatibleProvider.clearVoiceCache?.('oa-404');
    await openaiCompatibleProvider.listVoiceOptions!(acc, http404);
    expect(calls).toBe(4);
  });

  it('发现超时或非 JSON 响应静默回退', async () => {
    const slowHttp: HttpFn = () => new Promise(() => {});
    const acc = account({
      id: 'oa-timeout',
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8880',
      voice: 'alloy',
    });
    const r = await discoverOpenAiVoices(acc, slowHttp, { timeoutMs: 20 });
    expect(r).toEqual([]);

    const htmlHttp: HttpFn = async () => ({
      status: 200,
      get json() {
        throw new SyntaxError('Unexpected token <');
      },
      text: '<html>ok</html>',
    });
    const r2 = await discoverOpenAiVoices(acc, htmlHttp, { bypassCache: true });
    expect(r2).toEqual([]);
  });

  it('checkHealth 刷新发现缓存并返回发现数量，留空默认音色时自动用首项试合成', async () => {
    const bodies: unknown[] = [];
    const http: HttpFn = async (req) => {
      if (req.method === 'GET' && req.url.endsWith('/v1/voices')) {
        return {
          status: 200,
          json: {
            voices: [
              { id: 'Junhao', label: '标准男声' },
              { id: 'Wenjing', label: '知性女声' },
            ],
          },
        };
      }
      if (req.method === 'POST') {
        bodies.push(JSON.parse(req.body ?? '{}'));
        return { status: 200, arrayBuffer: new ArrayBuffer(4) };
      }
      return { status: 404 };
    };
    const acc = account({
      id: 'oa-health',
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8880',
      voice: '',
    });

    const res = await openaiCompatibleProvider.checkHealth!(acc, http);
    expect(res).toEqual({ ok: true, discoveredVoices: 2 });
    expect(bodies).toEqual([{ input: '你好', voice: 'Junhao' }]);
  });

  it('synthesize 构造请求并返回音频', async () => {
    const seen: unknown[] = [];
    const http: HttpFn = async (req) => {
      seen.push(req);
      return {
        status: 200,
        arrayBuffer: new TextEncoder().encode('mp3').buffer,
        headers: { 'content-type': 'audio/mpeg' },
      };
    };
    const acc = account({
      providerId: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:8880',
      apiKey: 'k',
      model: 'tts-1',
    });
    const r = await openaiCompatibleProvider.synthesize(
      acc,
      { text: '你好', voice: 'alloy', language: 'Chinese' },
      http,
    );
    expect(r.mime).toBe('audio/mpeg');
    const req = seen[0] as { url: string; headers: Record<string, string>; body: string };
    expect(req.url).toBe('http://127.0.0.1:8880/v1/audio/speech');
    expect(req.headers.Authorization).toBe('Bearer k');
    expect(JSON.parse(req.body)).toEqual({ input: '你好', voice: 'alloy', model: 'tts-1' });
  });

  it('无 apiKey 时不带 Authorization', async () => {
    const seen: unknown[] = [];
    const http: HttpFn = async (req) => {
      seen.push(req);
      return { status: 200, arrayBuffer: new ArrayBuffer(2) };
    };
    const acc = account({ providerId: 'openai-compatible', baseUrl: 'http://x' });
    await openaiCompatibleProvider.synthesize(
      acc,
      { text: 't', voice: 'v', language: 'Chinese' },
      http,
    );
    expect(
      (seen[0] as { headers?: Record<string, string> }).headers?.Authorization,
    ).toBeUndefined();
  });

  it('非 200 / 空响应抛错', async () => {
    const http500: HttpFn = async () => ({ status: 500, text: 'boom' });
    await expect(
      openaiCompatibleProvider.synthesize(
        account({ providerId: 'openai-compatible', baseUrl: 'http://x' }),
        { text: 't', voice: 'v', language: 'Chinese' },
        http500,
      ),
    ).rejects.toThrow('500');
    const httpEmpty: HttpFn = async () => ({ status: 200 });
    await expect(
      openaiCompatibleProvider.synthesize(
        account({ providerId: 'openai-compatible', baseUrl: 'http://x' }),
        { text: 't', voice: 'v', language: 'Chinese' },
        httpEmpty,
      ),
    ).rejects.toThrow('空');
  });
});

describe('qwen3', () => {
  it('请求体带 language，可选 model', () => {
    expect(buildQwen3Body({ text: 't', voice: 'v', language: 'Chinese' })).toEqual({
      input: 't',
      voice: 'v',
      language: 'Chinese',
    });
    expect(
      buildQwen3Body({ text: 't', voice: 'v', language: 'English' }, 'qwen3-tts'),
    ).toMatchObject({
      model: 'qwen3-tts',
    });
  });

  it('音色列表解析（对象键）', () => {
    expect(parseVoicesResponse({ Serena: {}, Vivian: {} })).toEqual(['Serena', 'Vivian']);
    expect(parseVoicesResponse([])).toEqual([]);
    expect(parseVoicesResponse(null)).toEqual([]);
  });

  it('listVoices 走 /api/voices，失败回退内置列表', async () => {
    const http: HttpFn = async (req) => {
      expect(req.url).toBe(voicesEndpoint('http://127.0.0.1:8765'));
      return { status: 200, json: { Serena: {}, Eric: {} } };
    };
    expect(
      await qwen3Provider.listVoices(account({ baseUrl: 'http://127.0.0.1:8765' }), http),
    ).toEqual(['Serena', 'Eric']);

    const httpDead: HttpFn = async () => {
      throw new Error('offline');
    };
    const fallback = await qwen3Provider.listVoices(account({ baseUrl: 'http://x' }), httpDead);
    expect(fallback.length).toBeGreaterThan(3);
  });

  it('checkHealth 读 /health 的 ready 字段', async () => {
    const ok: HttpFn = async () => ({ status: 200, json: { ready: true } });
    expect((await qwen3Provider.checkHealth!(account({ baseUrl: 'http://x' }), ok)).ok).toBe(true);
    const notReady: HttpFn = async () => ({ status: 200, json: { ready: false } });
    expect((await qwen3Provider.checkHealth!(account({ baseUrl: 'http://x' }), notReady)).ok).toBe(
      false,
    );
  });

  it('synthesize 返回 WAV mime', async () => {
    const http: HttpFn = async () => ({ status: 200, arrayBuffer: new ArrayBuffer(4) });
    const r = await qwen3Provider.synthesize(
      account({ baseUrl: 'http://x' }),
      { text: 't', voice: 'v', language: 'Chinese' },
      http,
    );
    expect(r.mime).toBe('audio/wav');
  });
});

describe('webspeech', () => {
  it('能力声明：不可缓存/不可预生成/direct', () => {
    expect(webspeechProvider.capabilities).toEqual({
      cacheable: false,
      pregeneratable: false,
      voiceList: false,
      direct: true,
    });
  });

  it('synthesize 明确抛错', async () => {
    await expect(
      webspeechProvider.synthesize(account({ providerId: 'webspeech' }), {
        text: 't',
        voice: '',
        language: 'Chinese',
      }),
    ).rejects.toThrow();
  });
});

describe('registry & accounts', () => {
  it('所有 provider 都已注册', () => {
    for (const id of ['qwen3-tts', 'openai-compatible', 'mimo', 'deepseek-tts', 'webspeech']) {
      expect(getProvider(id)?.id).toBe(id);
    }
    expect(PROVIDERS['nope']).toBeUndefined();
  });

  it('默认设置回退系统语音', () => {
    expect(resolveActive(DEFAULT_SETTINGS).provider.id).toBe('webspeech');
  });

  it('activeAccountId 无效时回退系统语音', () => {
    const s = { ...DEFAULT_SETTINGS, activeAccountId: 'ghost', accounts: [account({ id: 'a1' })] };
    expect(resolveActive(s).provider.id).toBe('webspeech');
  });

  it('解析当前账号', () => {
    const acc = account({ id: 'a1', providerId: 'mimo' });
    const s = { ...DEFAULT_SETTINGS, activeAccountId: 'a1', accounts: [acc] };
    const r = resolveActive(s);
    expect(r.provider.id).toBe('mimo');
    expect(r.account?.id).toBe('a1');
  });

  it('面板选择的音色覆盖账号默认音色', () => {
    const acc = account({ id: 'a1', providerId: 'qwen3-tts', voice: 'Serena' });
    const s = {
      ...DEFAULT_SETTINGS,
      activeAccountId: 'a1',
      accounts: [acc],
      voiceByAccount: { a1: 'Vivian' },
    };
    expect(resolveActive(s).account?.voice).toBe('Vivian');
    const s2 = { ...DEFAULT_SETTINGS, activeAccountId: 'a1', accounts: [acc] };
    expect(resolveActive(s2).account?.voice).toBe('Serena');
  });

  it('openai-compatible 默认音色留空时回退到自定义音色列表第一项', () => {
    const acc = account({
      id: 'oa-custom',
      providerId: 'openai-compatible',
      voice: '',
      extra: { voices: 'Junhao: 标准男声\nWenjing: 知性女声' },
    });
    const s = { ...DEFAULT_SETTINGS, activeAccountId: 'oa-custom', accounts: [acc] };
    expect(resolveActive(s).account?.voice).toBe('Junhao');
    const sOverride = { ...s, voiceByAccount: { 'oa-custom': 'Wenjing' } };
    expect(resolveActive(sOverride).account?.voice).toBe('Wenjing');
  });

  it('newAccount 应用供应商默认值', () => {
    const acc = newAccount('qwen3-tts', { name: '本地' });
    expect(acc.baseUrl).toBe('http://127.0.0.1:8765');
    expect(acc.voice).toBe('Serena');
    expect(acc.name).toBe('本地');
    expect(acc.id).toMatch(/^acct-/);
  });
});
