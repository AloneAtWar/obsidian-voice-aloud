// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MarkdownView, TFile, WorkspaceLeaf } from 'obsidian';
import VoiceAloudPlugin from '../src/main';
import { Player } from '../src/core/player';
import type { SynthService } from '../src/core/synth-service';
import type { TtsProvider } from '../src/core/providers/types';

beforeAll(() => {
  Element.prototype.hasClass = function (cls: string): boolean {
    return this.classList.contains(cls);
  };
  Element.prototype.addClass = function (...classes: string[]): void {
    this.classList.add(...classes);
  };
  Element.prototype.removeClass = function (...classes: string[]): void {
    this.classList.remove(...classes);
  };
});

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
    defaults: () => ({}),
    listVoices: async () => [],
    synthesize: async () => {
      throw new Error('not used');
    },
    speakDirect() {},
    cancelDirect() {},
  };
}

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('跟读与点击当前句跳转（编辑视图 & 阅读视图）', () => {
  it('编辑/实时预览模式下跟读自动滚动但不移动光标；点击当前句框则滚动并移动光标', async () => {
    const file = makeFile('lecture.md');
    const md = ['---', 'title: demo', '---', '# 标题', '', '第一句。', '第二句。'].join('\n');

    const scrollIntoView = vi.fn();
    const setCursor = vi.fn();
    const leaf = new WorkspaceLeaf();
    const view = new MarkdownView(leaf);
    view.file = file;
    view.getMode = () => 'source';
    Object.assign(view, {
      contentEl: document.createElement('div'),
      editor: {
        lineCount: () => md.split('\n').length,
        scrollIntoView,
        setCursor,
      },
    });
    document.body.appendChild((view as unknown as { contentEl: HTMLElement }).contentEl);
    leaf.view = view;

    const plugin = new (VoiceAloudPlugin as unknown as new () => VoiceAloudPlugin)();
    const provider = makeDirectProvider();
    plugin.settings.followRead = true;
    plugin.app = {
      vault: { cachedRead: vi.fn(async () => md) },
      workspace: {
        getLeavesOfType: vi.fn((type: string) => (type === 'markdown' ? [leaf] : [])),
        iterateAllLeaves: vi.fn(),
        revealLeaf: vi.fn(async () => {}),
      },
    } as unknown as VoiceAloudPlugin['app'];

    plugin.player = new Player({
      synth: {} as SynthService,
      getVoice: () => ({ provider, account: null }),
      getRate: () => 1,
      getSkipBackSeconds: () => 15,
      getNotePath: () => file.path,
      getNoteTitle: () => file.basename,
    });
    plugin.player.onCurrent(() =>
      (plugin as unknown as { highlightCurrent(): void }).highlightCurrent(),
    );

    await (plugin as unknown as { reloadActive(f: TFile): Promise<void> }).reloadActive(file);
    // 播放第 2 句（索引 2：「第二句。」，位于原始文档第 6 行）
    plugin.player.playFromIndex(2);

    expect(scrollIntoView).toHaveBeenCalledWith(
      { from: { line: 6, ch: 0 }, to: { line: 6, ch: 0 } },
      true,
    );
    expect(setCursor).not.toHaveBeenCalled();

    // 即使关闭跟读，点击当前句框仍立即定位并把光标移到该行
    plugin.settings.followRead = false;
    scrollIntoView.mockClear();
    await plugin.locateCurrentSentence();

    expect(scrollIntoView).toHaveBeenCalledWith(
      { from: { line: 6, ch: 0 }, to: { line: 6, ch: 0 } },
      true,
    );
    expect(setCursor).toHaveBeenCalledWith({ line: 6, ch: 0 });
  });

  it('笔记在后台标签页时点击当前句框会先 revealLeaf 切回该笔记，再通过 applyScroll 跳到目标行', async () => {
    const file = makeFile('long-note.md');
    const md = ['第一句。', '', '第二句。'].join('\n');

    const contentEl = document.createElement('div');
    contentEl.style.display = 'none';
    const previewContainer = document.createElement('div');
    previewContainer.className = 'markdown-preview-view';
    contentEl.appendChild(previewContainer);
    document.body.appendChild(contentEl);

    const leaf = new WorkspaceLeaf();
    const applyScroll = vi.fn();
    const view = new MarkdownView(leaf);
    view.file = file;
    view.getMode = () => 'preview';
    Object.assign(view, {
      contentEl,
      previewMode: {
        containerEl: previewContainer,
        applyScroll,
      },
    });
    leaf.view = view;
    const revealLeaf = vi.fn(async () => {
      // 模拟切回标签页后变为可见
      contentEl.style.display = '';
    });

    const plugin = new (VoiceAloudPlugin as unknown as new () => VoiceAloudPlugin)();
    const provider = makeDirectProvider();
    plugin.settings.followRead = false;
    plugin.app = {
      vault: { cachedRead: vi.fn(async () => md) },
      workspace: {
        getLeavesOfType: vi.fn((type: string) => (type === 'markdown' ? [leaf] : [])),
        iterateAllLeaves: vi.fn(),
        revealLeaf,
      },
    } as unknown as VoiceAloudPlugin['app'];

    plugin.player = new Player({
      synth: {} as SynthService,
      getVoice: () => ({ provider, account: null }),
      getRate: () => 1,
      getSkipBackSeconds: () => 15,
      getNotePath: () => file.path,
      getNoteTitle: () => file.basename,
    });

    await (plugin as unknown as { reloadActive(f: TFile): Promise<void> }).reloadActive(file);
    plugin.player.playFromIndex(1); // 「第二句。」在行 2

    await plugin.locateCurrentSentence();
    expect(revealLeaf).toHaveBeenCalledWith(leaf);
    expect(applyScroll).toHaveBeenCalledWith(2);
  });
});
