// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WorkspaceLeaf } from 'obsidian';
import type { Player } from '../src/core/player';
import type { VoiceOption } from '../src/core/voice-catalog';
import { PlayerPanelView, type PlayerPanelHost } from '../src/ui/player-view';

beforeAll(() => {
  HTMLElement.prototype.empty = function (): void {
    this.replaceChildren();
  };
  HTMLElement.prototype.show = function (): void {
    this.hidden = false;
  };
  HTMLElement.prototype.hide = function (): void {
    this.hidden = true;
  };
  HTMLElement.prototype.createEl = function <K extends keyof HTMLElementTagNameMap>(
    this: HTMLElement,
    tag: K,
    o?: { value?: string; text?: string },
  ): HTMLElementTagNameMap[K] {
    const el = document.createElement(tag);
    if (o?.value !== undefined && 'value' in el) {
      (el as unknown as HTMLOptionElement).value = o.value;
    }
    if (o?.text !== undefined) el.textContent = o.text;
    this.appendChild(el);
    return el;
  } as HTMLElement['createEl'];
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

type OptionsPanel = {
  accountSelect: HTMLSelectElement;
  voiceSelect: HTMLSelectElement;
  voiceRowEl: HTMLElement;
  voiceLabels: Map<string, string>;
  renderOptions(): Promise<void>;
  onState(): void;
};

function makePanel(host: Partial<PlayerPanelHost>): { view: PlayerPanelView; panel: OptionsPanel } {
  const accountSelect = document.createElement('select');
  const voiceRowEl = document.createElement('div');
  const voiceSelect = document.createElement('select');
  voiceRowEl.appendChild(voiceSelect);
  document.body.append(accountSelect, voiceRowEl);

  const view = new PlayerPanelView(new WorkspaceLeaf(), {} as Player, host as PlayerPanelHost);
  const panel = view as unknown as OptionsPanel;
  Object.assign(panel, { accountSelect, voiceRowEl, voiceSelect });
  vi.spyOn(panel, 'onState').mockImplementation(() => {});
  return { view, panel };
}

describe('PlayerPanelView 音色下拉', () => {
  it('展示动态发现的中文显示名，未选默认音色时自动选中首项并同步', async () => {
    let selectedVoice = '';
    const setCurrentVoice = vi.fn(async (v: string) => {
      selectedVoice = v;
    });
    const { panel } = makePanel({
      accountOptions: () => [{ id: 'oa-1', label: '本地 MOSS' }],
      currentAccountId: () => 'oa-1',
      currentVoice: () => selectedVoice,
      setCurrentVoice,
      voicesForCurrentAccount: async (): Promise<VoiceOption[]> => [
        { id: 'Junhao', label: '标准男声' },
        { id: 'Wenjing', label: '知性女声' },
      ],
    });

    await panel.renderOptions();

    expect(panel.voiceRowEl.hidden).toBe(false);
    const options = Array.from(panel.voiceSelect.options).map((o) => ({
      value: o.value,
      text: o.textContent,
    }));
    expect(options).toEqual([
      { value: 'Junhao', text: '标准男声' },
      { value: 'Wenjing', text: '知性女声' },
    ]);
    expect(panel.voiceSelect.value).toBe('Junhao');
    expect(setCurrentVoice).toHaveBeenCalledWith('Junhao');
    expect(panel.voiceLabels.get('Junhao')).toBe('标准男声');
    expect(panel.onState).toHaveBeenCalled();
  });

  it('并发切换账号时忽略过期异步响应，保留最新账号的音色列表', async () => {
    let resolveFirst!: (v: VoiceOption[]) => void;
    let call = 0;
    const { panel } = makePanel({
      accountOptions: () => [
        { id: 'a', label: 'A' },
        { id: 'b', label: 'B' },
      ],
      currentAccountId: () => (call === 0 ? 'a' : 'b'),
      currentVoice: () => 'v-b',
      setCurrentVoice: async () => {},
      voicesForCurrentAccount: () => {
        call++;
        if (call === 1) {
          return new Promise<VoiceOption[]>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve([{ id: 'v-b', label: '账号B音色' }]);
      },
    });

    const first = panel.renderOptions();
    const second = panel.renderOptions();
    await second;
    resolveFirst([{ id: 'v-a', label: '账号A音色' }]);
    await first;

    expect(Array.from(panel.voiceSelect.options).map((o) => o.value)).toEqual(['v-b']);
    expect(panel.voiceLabels.get('v-b')).toBe('账号B音色');
    expect(panel.voiceLabels.has('v-a')).toBe(false);
  });
});
