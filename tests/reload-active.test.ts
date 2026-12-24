// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TFile } from 'obsidian';
import VoiceAloudPlugin from '../src/main';
import { Player } from '../src/core/player';
import type { SynthService } from '../src/core/synth-service';
import type { TtsProvider } from '../src/core/providers/types';

function makeFile(path: string): TFile {
  const f = new TFile();
  f.path = path;
  f.name = path.split('/').pop() ?? path;
  f.basename = f.name.replace(/\.md$/, '');
  f.extension = 'md';
  return f;
}

function makeDirectProvider(): TtsProvider {
  return {
    id: 'webspeech',
    name: 'System',
    capabilities: { direct: true, cacheable: false, pregeneratable: false, voiceList: false },
    defaults() {
      return {};
    },
    async listVoices() {
      return [];
    },
    async synthesize() {
      throw new Error('not used');
    },
    speakDirect() {
      // 保持播放中状态，不自动结束
    },
    cancelDirect() {},
  };
}

function createHarness(contents: Map<string, string>) {
  const plugin = new (VoiceAloudPlugin as unknown as new () => VoiceAloudPlugin)();
  const provider = makeDirectProvider();
  const speakSpy = vi.spyOn(provider, 'speakDirect');

  plugin.app = {
    vault: {
      cachedRead: vi.fn(async (file: TFile) => contents.get(file.path) ?? ''),
    },
    workspace: {
      getLeavesOfType: vi.fn(() => []),
      iterateAllLeaves: vi.fn(),
    },
  } as unknown as VoiceAloudPlugin['app'];

  let currentFile: TFile | null = null;
  plugin.player = new Player({
    synth: {} as SynthService,
    getVoice: () => ({ provider, account: null }),
    getRate: () => 1,
    getSkipBackSeconds: () => 15,
    getNotePath: () => currentFile?.path ?? null,
    getNoteTitle: () => currentFile?.basename ?? '',
  });

  const reloadActive = (file: TFile | null, opts?: { resumePlayback?: boolean }) =>
    (
      plugin as unknown as {
        reloadActive(file: TFile | null, opts?: { resumePlayback?: boolean }): Promise<void>;
      }
    ).reloadActive(file, opts);

  const setCurrentFile = (f: TFile | null) => {
    currentFile = f;
  };

  return { plugin, reloadActive, speakSpy, setCurrentFile };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('reloadActive 自动播放防护', () => {
  it('暂停状态下修改当前文档，不会自动开始播放', async () => {
    const file = makeFile('note.md');
    const contents = new Map([[file.path, '第一句话。\n\n第二句话。']]);
    const { plugin, reloadActive, speakSpy, setCurrentFile } = createHarness(contents);
    setCurrentFile(file);

    await reloadActive(file);
    plugin.player.play();
    expect(plugin.player.isPlaying()).toBe(true);
    expect(speakSpy).toHaveBeenCalledTimes(1);

    plugin.player.pause();
    expect(plugin.player.isPlaying()).toBe(false);
    expect(plugin.player.getState().playing).toBe(true);
    expect(plugin.player.getState().paused).toBe(true);

    // 模拟用户编辑当前文档后触发 metadataCache changed → reloadActive(file)
    contents.set(file.path, '第一句话。\n\n第二句话，补充了一点内容。');
    await reloadActive(file);

    expect(plugin.player.isPlaying()).toBe(false);
    expect(plugin.player.getState().playing).toBe(false);
    expect(speakSpy).toHaveBeenCalledTimes(1);
  });

  it('正在播放时修改当前文档，停止播放且不会自动重播', async () => {
    const file = makeFile('note.md');
    const contents = new Map([[file.path, '第一句话。\n\n第二句话。']]);
    const { plugin, reloadActive, speakSpy, setCurrentFile } = createHarness(contents);
    setCurrentFile(file);

    await reloadActive(file);
    plugin.player.play();
    expect(plugin.player.isPlaying()).toBe(true);
    expect(speakSpy).toHaveBeenCalledTimes(1);

    contents.set(file.path, '第一句话。\n\n第三句话。');
    await reloadActive(file);

    expect(plugin.player.isPlaying()).toBe(false);
    expect(plugin.player.getState().playing).toBe(false);
    expect(speakSpy).toHaveBeenCalledTimes(1);
  });

  it('切换到包含相同句子的另一篇文档时，不会自动播放新文档', async () => {
    const fileA = makeFile('a.md');
    const fileB = makeFile('b.md');
    const contents = new Map([
      [fileA.path, '# 总结\n\n文档 A 的内容。'],
      [fileB.path, '# 总结\n\n文档 B 的内容。'],
    ]);
    const { plugin, reloadActive, speakSpy, setCurrentFile } = createHarness(contents);
    setCurrentFile(fileA);

    await reloadActive(fileA);
    plugin.player.play();
    expect(plugin.player.isPlaying()).toBe(true);
    expect(speakSpy).toHaveBeenCalledTimes(1);

    // 即使传入 resumePlayback: true，跨文档也绝不续播
    setCurrentFile(fileB);
    await reloadActive(fileB, { resumePlayback: true });

    expect(plugin.player.isPlaying()).toBe(false);
    expect(plugin.player.getState().playing).toBe(false);
    expect(speakSpy).toHaveBeenCalledTimes(1);
  });

  it('切换阅读代码/表格开关（resumePlayback: true）：播放中续播，暂停中不自动播放', async () => {
    const file = makeFile('note.md');
    const contents = new Map([[file.path, '第一句话。\n\n```ts\nconst x = 1;\n```\n\n第二句话。']]);
    const { plugin, reloadActive, speakSpy, setCurrentFile } = createHarness(contents);
    setCurrentFile(file);

    await reloadActive(file);
    plugin.player.playFromIndex(1); // 「第二句话。」
    expect(plugin.player.isPlaying()).toBe(true);
    expect(plugin.player.currentUnit()?.text).toBe('第二句话。');
    expect(speakSpy).toHaveBeenCalledTimes(1);

    // 播放中开启阅读代码 → 应续播「第二句话。」
    plugin.settings.readCodeBlocks = true;
    await reloadActive(file, { resumePlayback: true });
    expect(plugin.player.isPlaying()).toBe(true);
    expect(plugin.player.currentUnit()?.text).toBe('第二句话。');
    expect(speakSpy).toHaveBeenCalledTimes(2);

    // 暂停后关闭阅读代码 → 不应自动播放
    plugin.player.pause();
    expect(plugin.player.isPlaying()).toBe(false);
    plugin.settings.readCodeBlocks = false;
    await reloadActive(file, { resumePlayback: true });
    expect(plugin.player.isPlaying()).toBe(false);
    expect(speakSpy).toHaveBeenCalledTimes(2);
  });

  it('并发重载时丢弃过期的异步结果，避免旧重载触发续播或覆盖新文档', async () => {
    const fileA = makeFile('a.md');
    const fileB = makeFile('b.md');
    const contents = new Map([
      [fileA.path, '第一句话。\n\n第二句话。'],
      [fileB.path, '全新文档内容。'],
    ]);
    const { plugin, reloadActive, speakSpy, setCurrentFile } = createHarness(contents);
    setCurrentFile(fileA);

    await reloadActive(fileA);
    plugin.player.play();
    expect(speakSpy).toHaveBeenCalledTimes(1);

    let releaseSlowRead!: (text: string) => void;
    const slowRead = new Promise<string>((resolve) => {
      releaseSlowRead = resolve;
    });
    vi.spyOn(plugin.app.vault, 'cachedRead').mockImplementation(async (f: TFile) => {
      if (f === fileA) return slowRead;
      return contents.get(f.path) ?? '';
    });

    const slowReload = reloadActive(fileA, { resumePlayback: true });
    setCurrentFile(fileB);
    await reloadActive(fileB);
    releaseSlowRead(contents.get(fileA.path) ?? '');
    await slowReload;

    expect(plugin.player.isPlaying()).toBe(false);
    expect(plugin.player.getUnits().map((u) => u.text)).toEqual(['全新文档内容。']);
    expect(speakSpy).toHaveBeenCalledTimes(1);
  });
});
