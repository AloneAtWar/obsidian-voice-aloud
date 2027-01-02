import { ItemView, Notice, setIcon, type WorkspaceLeaf } from 'obsidian';
import type { Player, PlayerState } from '../core/player';
import type { VoiceOption } from '../core/voice-catalog';
import type { CacheOwner, NoteCacheInfo } from '../core/cache/storage';
import { sortCacheRows } from './cache-rows';
import { formatBytes } from '../util/format';
import { t } from '../i18n';

export const VIEW_TYPE_VOICE_ALOUD = 'voice-aloud-view';

/** 面板对宿主插件的最小依赖（避免与 main.ts 循环引用）。 */
export interface PlayerPanelHost {
  settings: { rate: number; skipBackSeconds: number };
  isPointReadActive(): boolean;
  togglePointRead(): Promise<void>;
  isFollowReadActive(): boolean;
  toggleFollowRead(): Promise<void>;
  /** 点击当前句展示框：在正文中定位并滚动到该句所在位置。 */
  locateCurrentSentence(): Promise<void>;
  /** 阅读代码：开启后朗读围栏代码块（一行一单元），关闭时跳过。 */
  isReadCodeActive(): boolean;
  toggleReadCode(): Promise<void>;
  /** 阅读表格：开启后逐格朗读表格内容，关闭时跳过。 */
  isReadTablesActive(): boolean;
  toggleReadTables(): Promise<void>;
  /** 账号/音色选择（不做全局绑定，面板上每次可选，类似 obsidian-voice）。 */
  accountOptions(): { id: string; label: string }[];
  currentAccountId(): string | null;
  setCurrentAccount(id: string | null): Promise<void>;
  currentVoice(): string;
  setCurrentVoice(voice: string): Promise<void>;
  voicesForCurrentAccount(): Promise<VoiceOption[]>;
  /** 当前文件的音频缓存（按 账号·音色 分组）。 */
  noteCacheInfo(): Promise<NoteCacheInfo[]>;
  /** 清理当前文件的缓存，返回删除条数；不传 owner 则清全部音色。 */
  clearNoteCache(owner?: CacheOwner): Promise<number>;
  saveSettings(): Promise<void>;
  /** 把当前笔记加入预生成队列并启动（面板「预生成」按钮）。 */
  enqueueCurrentNote(): Promise<void>;
  /** 打开预生成队列视图。 */
  openQueueView(): void;
  /** 当前笔记在预生成队列中的进行中任务（等待/生成中）；null = 未入队列。 */
  notePregenProgress(): { status: 'waiting' | 'running'; done: number; total: number } | null;
}

const RATES = [0.75, 0.8, 0.9, 1, 1.1, 1.2, 1.25, 1.5, 2, 2.5, 3];
const COMPACT_HEIGHT_PX = 340;
const TIGHT_HEIGHT_PX = 270;

function formatTime(sec: number): string {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * 有声书风格播放面板（视觉参考 obsidian-voice）：
 * 当前句展示 → 句内进度条 → 传输控制（大播放键）→ 次级控制（点读/预生成/语速）。
 * 按 250ms 轮询同步进度（与音频引擎解耦，引擎切换无需重接线）。
 * 按钮使用真 <button>：面板未聚焦时单击依然生效（div 的首次点击会被面板激活吃掉）。
 */
export class PlayerPanelView extends ItemView {
  private headerTitleEl!: HTMLElement;
  private headerSubtitleEl!: HTMLElement;
  private nowBoxEl!: HTMLButtonElement;
  private nowPlayingEl!: HTMLElement;
  private nowLocateIconEl!: HTMLElement;
  private nowPlayingTextEl!: HTMLElement;
  private currentTimeEl!: HTMLElement;
  private durationEl!: HTMLElement;
  private scrubberEl!: HTMLInputElement;
  private playBtn!: HTMLButtonElement;
  private rewindBtn!: HTMLButtonElement;
  private forwardBtn!: HTMLButtonElement;
  private pointReadBtn!: HTMLButtonElement;
  private followReadBtn!: HTMLButtonElement;
  private readCodeBtn!: HTMLButtonElement;
  private readTablesBtn!: HTMLButtonElement;
  private pregenBtn!: HTMLButtonElement;
  private pregenPctEl: HTMLElement | null = null;
  private speedDownBtn!: HTMLButtonElement;
  private speedUpBtn!: HTMLButtonElement;
  private speedValueEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private accountSelect!: HTMLSelectElement;
  private voiceSelect!: HTMLSelectElement;
  private voiceRowEl!: HTMLElement;
  /** 音色 ID → 显示名（来自 azure-voices.json）；副标题等处复用。 */
  private voiceLabels = new Map<string, string>();
  private cacheSectionEl!: HTMLDetailsElement;
  private cacheMetaEl!: HTMLElement;
  private cacheListEl!: HTMLElement;
  private cacheClearBtn!: HTMLButtonElement;
  private cacheSelectAllEl!: HTMLInputElement;
  /** 勾选的缓存行（cacheRowKey）；只清理这些，其余保留。 */
  private cacheSelection = new Set<string>();
  private cacheRows: NoteCacheInfo[] = [];
  private cacheAutoCloseTimer: number | null = null;
  /** 上次渲染的内容指纹；null 表示失效，空字符串是空缓存的有效指纹。 */
  private lastCacheSig: string | null = null;

  private isScrubbing = false;
  private optionsGen = 0;
  private unsubState: (() => void) | null = null;
  private unsubCurrent: (() => void) | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private player: Player,
    private host: PlayerPanelHost,
  ) {
    super(leaf);
  }

  override getViewType(): string {
    return VIEW_TYPE_VOICE_ALOUD;
  }

  override getDisplayText(): string {
    return t('player.display-name');
  }

  override getIcon(): string {
    return 'headphones';
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass('va-view', 'va-player-view');
    this.buildDom();
    this.unsubState = this.player.onState(() => this.onState());
    this.unsubCurrent = this.player.onCurrent(() => this.onState());
    // 250ms 轮询进度条（拖动中让位给用户）与预生成按钮进度
    this.registerInterval(
      window.setInterval(() => {
        if (!this.isScrubbing) this.updateSeek();
        this.updatePregen();
      }, 250),
    );
    this.onState();
  }

  override async onClose(): Promise<void> {
    this.cancelCacheAutoClose();
    this.unsubState?.();
    this.unsubCurrent?.();
    this.unsubState = null;
    this.unsubCurrent = null;
  }

  private buildDom(): void {
    const root = this.contentEl.createDiv('va-player');

    // Header：笔记名 + 副标题（句数 · 音色）
    const header = root.createDiv('va-player-header');
    this.headerTitleEl = header.createDiv('va-player-title');
    this.headerTitleEl.setText(t('player.display-name'));
    this.headerSubtitleEl = header.createDiv('va-player-subtitle');

    // 当前句展示（真 <button>：面板未聚焦时单击即跳转到正文对应句，不被焦点激活吃掉）
    this.nowBoxEl = root.createEl('button', 'va-player-now');
    this.nowBoxEl.type = 'button';
    const nowHead = this.nowBoxEl.createDiv('va-player-now-head');
    this.nowPlayingEl = nowHead.createSpan('va-player-now-label');
    this.nowLocateIconEl = nowHead.createSpan('va-player-now-locate');
    setIcon(this.nowLocateIconEl, 'locate-fixed');
    this.nowPlayingTextEl = this.nowBoxEl.createDiv('va-player-now-text');
    this.nowBoxEl.addEventListener('click', () => {
      if (!this.player.currentUnit()) return;
      void this.host.locateCurrentSentence();
    });

    // 句内进度条
    const seek = root.createDiv('va-player-seek');
    this.currentTimeEl = seek.createSpan('va-player-time');
    this.currentTimeEl.setText('0:00');
    this.scrubberEl = seek.createEl('input', 'va-player-scrubber');
    this.scrubberEl.type = 'range';
    this.scrubberEl.min = '0';
    this.scrubberEl.max = '0';
    this.scrubberEl.value = '0';
    this.scrubberEl.step = '0.1';
    this.registerDomEvent(this.scrubberEl, 'input', () => {
      this.isScrubbing = true;
      this.currentTimeEl.setText(formatTime(Number(this.scrubberEl.value)));
    });
    this.registerDomEvent(this.scrubberEl, 'change', () => {
      this.player.seekTo(Number(this.scrubberEl.value));
      this.isScrubbing = false;
    });
    this.durationEl = seek.createSpan('va-player-time');
    this.durationEl.setText('0:00');

    // 传输控制：上一句 | 回退N | 播放/暂停 | 快进N | 下一句
    const transport = root.createDiv('va-player-transport');

    this.transportBtn(
      transport,
      'skip-back',
      t('player.prev'),
      () => this.player.prev(),
      'va-player-track',
    );

    this.rewindBtn = this.transportBtn(
      transport,
      'rewind',
      t('player.seek-back', { n: this.host.settings.skipBackSeconds }),
      () => this.player.seekBack(),
      'va-player-skip',
    );
    this.rewindBtn
      .createSpan('va-player-skip-label')
      .setText(String(this.host.settings.skipBackSeconds));

    this.playBtn = this.transportBtn(
      transport,
      'play',
      t('player.play-pause'),
      () => {
        if (this.player.isPlaying()) this.player.pause();
        else this.player.play();
      },
      'va-player-play',
    );

    this.forwardBtn = this.transportBtn(
      transport,
      'fast-forward',
      t('player.seek-forward', { n: this.host.settings.skipBackSeconds }),
      () => this.player.seekForward(),
      'va-player-skip',
    );
    this.forwardBtn
      .createSpan('va-player-skip-label')
      .setText(String(this.host.settings.skipBackSeconds));

    this.transportBtn(
      transport,
      'skip-forward',
      t('player.next'),
      () => this.player.next(),
      'va-player-track',
    );

    // 次级控制：点读 | 跟读 | 阅读代码 | 阅读表格 | 预生成（入队并开始；已入队时按钮显示进度，点击查看队列）| 语速 -/+
    const secondary = root.createDiv('va-player-secondary');

    this.pointReadBtn = secondary.createEl('button', 'va-player-toggle');
    setIcon(this.pointReadBtn, 'mouse-pointer-click');
    this.pointReadBtn.ariaLabel = t('player.point-read');
    this.pointReadBtn.addEventListener('click', async () => {
      await this.host.togglePointRead();
      this.onState();
    });

    this.followReadBtn = secondary.createEl('button', 'va-player-toggle');
    setIcon(this.followReadBtn, 'book-open-text');
    this.followReadBtn.ariaLabel = t('player.follow-read');
    this.followReadBtn.addEventListener('click', async () => {
      await this.host.toggleFollowRead();
      this.onState();
    });

    this.readCodeBtn = secondary.createEl('button', 'va-player-toggle');
    setIcon(this.readCodeBtn, 'code');
    this.readCodeBtn.ariaLabel = t('player.read-code');
    this.readCodeBtn.addEventListener('click', async () => {
      await this.host.toggleReadCode();
      this.onState();
    });

    this.readTablesBtn = secondary.createEl('button', 'va-player-toggle');
    setIcon(this.readTablesBtn, 'table');
    this.readTablesBtn.ariaLabel = t('player.read-tables');
    this.readTablesBtn.addEventListener('click', async () => {
      await this.host.toggleReadTables();
      this.onState();
    });

    this.pregenBtn = secondary.createEl('button', 'va-player-pregen');
    setIcon(this.pregenBtn, 'audio-waveform');
    this.pregenBtn.ariaLabel = t('player.pregen');
    this.pregenBtn.addEventListener('click', () => {
      if (this.host.notePregenProgress()) this.host.openQueueView();
      else void this.host.enqueueCurrentNote();
    });

    const speedGroup = secondary.createDiv('va-player-speed');
    this.speedDownBtn = speedGroup.createEl('button', 'va-player-speed-btn');
    setIcon(this.speedDownBtn, 'minus');
    this.speedDownBtn.ariaLabel = t('player.speed-down');
    this.speedDownBtn.addEventListener('click', () => this.stepRate(-1));
    this.speedValueEl = speedGroup.createSpan('va-player-speed-value');
    this.speedUpBtn = speedGroup.createEl('button', 'va-player-speed-btn');
    setIcon(this.speedUpBtn, 'plus');
    this.speedUpBtn.ariaLabel = t('player.speed-up');
    this.speedUpBtn.addEventListener('click', () => this.stepRate(1));

    // 状态行（预生成进度等）
    this.statusEl = root.createDiv('va-player-status');

    // 账号 / 音色选择行（不做全局绑定，每次可选；参考 obsidian-voice 的 options row）
    const options = root.createDiv('va-player-options');
    this.accountSelect = options.createEl('select', 'va-player-select');
    this.accountSelect.ariaLabel = t('player.account');
    this.accountSelect.addEventListener('change', async () => {
      const v = this.accountSelect.value;
      await this.host.setCurrentAccount(v || null);
      await this.renderOptions();
      this.onState();
    });

    this.voiceRowEl = options.createDiv('va-player-voice-row');
    this.voiceSelect = this.voiceRowEl.createEl('select', 'va-player-select');
    this.voiceSelect.ariaLabel = t('player.voice');
    this.voiceSelect.addEventListener('change', async () => {
      await this.host.setCurrentVoice(this.voiceSelect.value);
      this.onState();
    });

    // 当前文件缓存：默认折叠。平时不显示体积增长（免得用户盯着"文件在变大"），
    // 只在需要清理别的音色缓存时展开；折叠状态下连统计都不做。
    this.cacheSectionEl = root.createEl('details', 'va-player-cache');
    const cacheHead = this.cacheSectionEl.createEl('summary', 'va-player-cache-head');
    cacheHead.createSpan({ cls: 'va-player-cache-title', text: t('player.cache-title') });
    const cacheBody = this.cacheSectionEl.createDiv('va-player-cache-body');

    const metaRow = cacheBody.createDiv('va-player-cache-metarow');
    this.cacheMetaEl = metaRow.createDiv('va-player-cache-meta');
    const selectAllLabel = metaRow.createEl('label', 'va-player-cache-all');
    this.cacheSelectAllEl = selectAllLabel.createEl('input', { type: 'checkbox' });
    this.cacheSelectAllEl.ariaLabel = t('player.cache-select-all');
    selectAllLabel.createSpan({ text: t('player.cache-select-all') });
    this.cacheSelectAllEl.addEventListener('change', () => {
      this.cacheSelection.clear();
      if (this.cacheSelectAllEl.checked) {
        for (const row of this.cacheRows) this.cacheSelection.add(this.cacheRowKey(row));
      }
      for (const cb of Array.from(this.cacheListEl.querySelectorAll('input[type=checkbox]'))) {
        (cb as HTMLInputElement).checked = this.cacheSelectAllEl.checked;
      }
      this.syncCacheButtons();
    });
    this.cacheListEl = cacheBody.createDiv('va-player-cache-list');
    this.cacheClearBtn = cacheBody.createEl('button', {
      cls: 'va-player-cache-clear',
      text: t('player.cache-clear'),
    });
    this.cacheClearBtn.addEventListener('click', async () => {
      const targets = this.cacheRows.filter((r) => this.cacheSelection.has(this.cacheRowKey(r)));
      if (!targets.length) return;
      let removed = 0;
      for (const row of targets) removed += await this.host.clearNoteCache(row.owner);
      this.cacheSelection.clear();
      if (removed > 0) new Notice(t('player.cache-cleared', { n: removed }));
      await this.renderNoteCache();
    });
    // 只在展开的那一刻统计一次；展开期间不再跟着播放刷新，15 秒后自动折叠
    this.cacheSectionEl.addEventListener('toggle', () => {
      if (this.cacheSectionEl.open) {
        this.scheduleCacheAutoClose();
        void this.renderNoteCache();
      } else {
        this.cancelCacheAutoClose();
        this.cacheSelection.clear();
        // 选择集清空了，DOM 里的勾选与「清理 N 项」还在：若再次展开时内容指纹未变，
        // renderNoteCache 会提前返回，留下点不动的清理按钮（15 秒自动折叠也会触发）。
        // 折叠时同步复位 DOM 并作废指纹，下次展开必定重绘。
        this.resetCacheSelectionUi();
        this.lastCacheSig = null;
      }
    });
    // 用户在展开面板里操作（勾选、点清理）时续期，别挑到一半被折叠
    const keepOpen = (): void => this.scheduleCacheAutoClose();
    cacheBody.addEventListener('change', keepOpen);
    cacheBody.addEventListener('click', keepOpen);

    this.observePanelSize(root);
    // 先拿音色显示名（缓存行要用显示名，但折叠状态不会统计）
    void this.renderOptions();
  }

  private observePanelSize(root: HTMLElement): void {
    const viewport = this.contentEl;
    const windowRoot = viewport.ownerDocument.documentElement;
    let hasMaxWidth = false;
    const fit = (): void => {
      // 窗口缩窄时，Obsidian 可能保留侧栏的旧宽度让内容超出右缘；仅在确实越界时收敛，
      // 避免标签页隐藏/折叠时把 maxWidth 锁成 0。宽度适配交由 CSS 容器查询自然平铺与收紧。
      const rect = viewport.getBoundingClientRect();
      const visibleWidth = Math.floor(windowRoot.clientWidth - Math.max(0, rect.left));
      if (rect.width > 0 && rect.right > windowRoot.clientWidth + 1 && visibleWidth >= 140) {
        viewport.setCssStyles({ maxWidth: `${visibleWidth}px` });
        hasMaxWidth = true;
      } else if (hasMaxWidth) {
        viewport.setCssStyles({ maxWidth: '' });
        hasMaxWidth = false;
      }

      const h = viewport.clientHeight;
      if (!h) return;
      root.toggleClass('is-compact-h', h < COMPACT_HEIGHT_PX);
      root.toggleClass('is-tight-h', h < TIGHT_HEIGHT_PX);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(windowRoot);
    observer.observe(viewport);
    this.registerEvent(this.app.workspace.on('resize', fit));
    this.register(() => observer.disconnect());
  }

  /** 展开后自动折回的时间：看个数字、勾几下足够。 */
  private static readonly CACHE_AUTO_CLOSE_MS = 15_000;

  private scheduleCacheAutoClose(): void {
    if (this.cacheAutoCloseTimer !== null) window.clearTimeout(this.cacheAutoCloseTimer);
    this.cacheAutoCloseTimer = window.setTimeout(() => {
      this.cacheAutoCloseTimer = null;
      this.cacheSectionEl.open = false;
    }, PlayerPanelView.CACHE_AUTO_CLOSE_MS);
  }

  private cancelCacheAutoClose(): void {
    if (this.cacheAutoCloseTimer !== null) {
      window.clearTimeout(this.cacheAutoCloseTimer);
      this.cacheAutoCloseTimer = null;
    }
  }

  /** 一行的稳定标识：账号 + 音色（与缓存键的归属维度一致）。 */
  private cacheRowKey(row: NoteCacheInfo): string {
    return `${row.owner.accountId}\u0000${row.owner.voice}`;
  }

  /** 缓存行的音色显示名：来自音色清单，清单里没有（或还没加载完）时回退 ID。 */
  private cacheLabel(row: NoteCacheInfo): string {
    return this.voiceLabels.get(row.owner.voice) ?? row.owner.voice;
  }

  /** 渲染当前文件的缓存条目（按音色显示名升序，一行一个 账号·音色，可勾选）。 */
  private async renderNoteCache(): Promise<void> {
    if (!this.cacheSectionEl) return;
    // 折叠状态不需要数字：直接跳过 IndexedDB 遍历，展开时 toggle 会重新算
    if (!this.cacheSectionEl.open) return;
    // 按显示名排序（不是体积）：体积随播放增长，按体积排会让每次展开的顺序都在变
    const rows = sortCacheRows(
      await this.host.noteCacheInfo().catch(() => [] as NoteCacheInfo[]),
      (r) => this.cacheLabel(r),
    );
    if (!this.cacheSectionEl.isConnected) return;
    this.cacheRows = rows;
    // 指纹含显示名：清单改了名字也要重绘（名称与顺序都在变）
    const sig = rows
      .map((r) => `${this.cacheRowKey(r)}:${this.cacheLabel(r)}:${r.entries}:${r.bytes}`)
      .join('|');
    if (sig === this.lastCacheSig && this.cacheListEl.childElementCount > 0) return;
    this.lastCacheSig = sig;
    // 已消失的条目（被清理/换音色）从选中集合里剔掉，避免清到不存在的目标
    const alive = new Set(rows.map((r) => this.cacheRowKey(r)));
    for (const key of Array.from(this.cacheSelection)) {
      if (!alive.has(key)) this.cacheSelection.delete(key);
    }

    this.cacheListEl.empty();
    const entries = rows.reduce((s, r) => s + r.entries, 0);
    const bytes = rows.reduce((s, r) => s + r.bytes, 0);
    this.cacheMetaEl.setText(
      entries
        ? t('player.cache-meta', {
            entries,
            size: formatBytes(bytes),
            voices: rows.length,
          })
        : t('player.cache-empty'),
    );

    for (const row of rows) {
      const key = this.cacheRowKey(row);
      const item = this.cacheListEl.createEl('label', 'va-player-cache-item');
      const cb = item.createEl('input', { type: 'checkbox' });
      cb.checked = this.cacheSelection.has(key);
      cb.addEventListener('change', () => {
        if (cb.checked) this.cacheSelection.add(key);
        else this.cacheSelection.delete(key);
        this.syncCacheButtons();
      });
      item.createSpan({
        cls: 'va-player-cache-voice',
        text: this.cacheLabel(row),
      });
      item.createSpan({
        cls: 'va-player-cache-count',
        text: t('player.cache-row', {
          entries: row.entries,
          size: formatBytes(row.bytes),
        }),
      });
    }
    this.syncCacheButtons();
  }

  /** 清理按钮文案与可用状态跟随勾选数量；全选框跟随是否全选。 */
  private syncCacheButtons(): void {
    const n = this.cacheSelection.size;
    this.cacheSelectAllEl.checked = this.cacheRows.length > 0 && n === this.cacheRows.length;
    this.cacheClearBtn.disabled = n === 0;
    this.cacheClearBtn.setText(
      n ? t('player.cache-clear-selected', { n }) : t('player.cache-clear'),
    );
  }

  /** 折叠时复位缓存行的勾选与按钮状态（选择集已清空，DOM 必须同步，否则会出现假勾选）。 */
  private resetCacheSelectionUi(): void {
    for (const cb of Array.from(this.cacheListEl.querySelectorAll('input[type=checkbox]'))) {
      (cb as HTMLInputElement).checked = false;
    }
    this.syncCacheButtons();
  }

  /** 重建账号/音色下拉（音色列表来自供应商，异步加载）。 */
  private async renderOptions(): Promise<void> {
    const gen = ++this.optionsGen;
    const accounts = this.host.accountOptions();
    const currentId = this.host.currentAccountId();
    this.accountSelect.empty();
    for (const a of accounts) {
      this.accountSelect.createEl('option', { value: a.id, text: a.label });
    }
    this.accountSelect.value = currentId ?? '';

    const voices = await this.host.voicesForCurrentAccount();
    if (gen !== this.optionsGen) return;
    let currentVoice = this.host.currentVoice();
    // 先清空：音色列表为空时也要丢掉上一份显示名，否则缓存行会用旧名字排序
    this.voiceLabels.clear();
    if (voices.length) {
      this.voiceRowEl.show();
      this.voiceSelect.empty();
      for (const v of voices) {
        // value 用音色 ID（发请求、落缓存都用它），text 用清单里的显示名
        this.voiceSelect.createEl('option', { value: v.id, text: v.label });
        this.voiceLabels.set(v.id, v.label);
      }
      if (!currentVoice) {
        // 未设置默认音色且尚未手动选择 → 默认选中第一项并同步
        currentVoice = voices[0].id;
        await this.host.setCurrentVoice(currentVoice);
        if (gen !== this.optionsGen) return;
      } else if (!this.voiceLabels.has(currentVoice)) {
        // 当前音色不在清单里（用户改过配置文件）→ 仍保留，避免下拉显示空白
        this.voiceSelect.createEl('option', { value: currentVoice, text: currentVoice });
        this.voiceLabels.set(currentVoice, currentVoice);
      }
      this.voiceSelect.value = currentVoice;
    } else {
      this.voiceRowEl.hide();
    }
    // 显示名刚变化（首次异步加载完成 / 清单重载 / 换账号）：同步副标题与缓存行排序，
    // 必须作废指纹并在展开状态下重绘，否则会残留「按 ID 排」的旧顺序
    this.onState();
    this.lastCacheSig = null;
    if (this.cacheSectionEl?.open) void this.renderNoteCache();
  }

  private transportBtn(
    parent: HTMLElement,
    icon: string,
    label: string,
    onClick: () => void,
    extraCls: string,
  ): HTMLButtonElement {
    const btn = parent.createEl('button', `va-player-btn ${extraCls}`);
    setIcon(btn, icon);
    btn.ariaLabel = label;
    btn.addEventListener('click', onClick);
    return btn;
  }

  private stepRate(dir: -1 | 1): void {
    const cur = RATES.reduce(
      (best, r) =>
        Math.abs(r - this.host.settings.rate) < Math.abs(best - this.host.settings.rate) ? r : best,
      RATES[0],
    );
    const idx = RATES.indexOf(cur);
    const next = RATES[Math.min(RATES.length - 1, Math.max(0, idx + dir))];
    this.host.settings.rate = next;
    this.player.setRate(next);
    void this.host.saveSettings();
    this.onState();
  }

  setNoteTitle(title: string): void {
    this.headerTitleEl.setText(title || t('player.display-name'));
    this.onState();
  }

  refresh(): void {
    // 音色显示名可能刚重新加载，指纹作废以便缓存行按新名字重绘
    this.lastCacheSig = null;
    // 换笔记后旧数字没有意义：先收起，等用户下次点开再统计
    if (this.cacheSectionEl?.open) this.cacheSectionEl.open = false;
    // 账号列表可能已变（设置页增删改），重建下拉选项
    void this.renderOptions();
    this.onState();
  }

  private updateSeek(): void {
    const pos = this.player.getPosition();
    if (!pos) {
      this.scrubberEl.disabled = true;
      if (!this.player.currentUnit()) {
        this.scrubberEl.value = '0';
        this.scrubberEl.max = '0';
        this.currentTimeEl.setText('0:00');
        this.durationEl.setText('0:00');
      }
      return;
    }
    this.scrubberEl.disabled = false;
    this.scrubberEl.max = String(Math.max(pos.durationSec - 0.05, 0));
    if (!this.isScrubbing) {
      this.scrubberEl.value = String(Math.min(pos.positionSec, pos.durationSec));
      this.currentTimeEl.setText(formatTime(pos.positionSec));
    }
    this.durationEl.setText(formatTime(pos.durationSec));
  }

  private onState(): void {
    const s: PlayerState = this.player.getState();
    this.rewindBtn.ariaLabel = t('player.seek-back', { n: this.host.settings.skipBackSeconds });
    this.forwardBtn.ariaLabel = t('player.seek-forward', { n: this.host.settings.skipBackSeconds });

    // 播放大圆钮：合成中转圈，其余时间为播放/暂停图标（不显示百分比）
    this.playBtn.empty();
    if (s.loading) {
      setIcon(this.playBtn, 'loader-circle');
      this.playBtn.addClass('is-spinning');
    } else {
      this.playBtn.removeClass('is-spinning');
      setIcon(this.playBtn, s.playing && !s.paused ? 'pause' : 'play');
    }

    // 副标题：句数 · 当前账号（· 音色）
    if (s.total) {
      const id = this.host.currentAccountId();
      const label =
        this.host.accountOptions().find((a) => a.id === id)?.label ?? t('player.system-voice');
      const voice = this.host.currentVoice();
      const voiceLabel = voice ? (this.voiceLabels.get(voice) ?? voice) : '';
      this.headerSubtitleEl.setText(
        voice
          ? t('player.subtitle', { total: s.total, voice: `${label} · ${voiceLabel}` })
          : label,
      );
    } else {
      this.headerSubtitleEl.setText('');
    }

    // 当前句展示
    const u = this.player.currentUnit();
    if (u) {
      this.nowPlayingEl.setText(
        t('player.now-playing', { current: s.currentIdx + 1, total: s.total }),
      );
      this.nowPlayingTextEl.setText(u.text);
      this.nowPlayingTextEl.addClass('is-live');
      this.nowBoxEl.disabled = false;
      this.nowBoxEl.addClass('is-clickable');
      this.nowBoxEl.ariaLabel = t('player.locate');
      this.nowBoxEl.title = t('player.locate');
    } else {
      this.nowPlayingEl.setText(s.total ? t('player.open-hint') : t('player.no-content'));
      this.nowPlayingTextEl.setText('');
      this.nowPlayingTextEl.removeClass('is-live');
      this.nowBoxEl.disabled = true;
      this.nowBoxEl.removeClass('is-clickable');
      this.nowBoxEl.removeAttribute('aria-label');
      this.nowBoxEl.removeAttribute('title');
    }

    // 状态行：闲置隐藏
    const statusText = s.total ? '' : t('player.no-content');
    this.statusEl.setText(statusText);
    this.statusEl.toggleClass('is-hidden', !statusText);

    // 点读/跟读/阅读代码/阅读表格开关状态
    this.pointReadBtn.toggleClass('is-active', this.host.isPointReadActive());
    this.followReadBtn.toggleClass('is-active', this.host.isFollowReadActive());
    this.readCodeBtn.toggleClass('is-active', this.host.isReadCodeActive());
    this.readTablesBtn.toggleClass('is-active', this.host.isReadTablesActive());

    // 语速显示
    this.speedValueEl.setText(`${this.host.settings.rate}x`);

    this.updatePregen();
    this.updateSeek();
  }

  /**
   * 预生成按钮三态：未入队（波形图标）| 等待中（波形脉冲，总句数未知）|
   * 生成中（百分比数字）。仅内容变化时重建 DOM，避免 250ms 轮询反复重绘。
   */
  private updatePregen(): void {
    const p = this.host.notePregenProgress();
    const pct = p && p.total > 0 ? Math.round((p.done / p.total) * 100) : null;
    const mode: 'idle' | 'wait' | 'run' = !p ? 'idle' : pct === null ? 'wait' : 'run';
    if (this.pregenBtn.dataset.mode !== mode) {
      this.pregenBtn.dataset.mode = mode;
      this.pregenBtn.empty();
      this.pregenPctEl = null;
      if (mode === 'run') this.pregenPctEl = this.pregenBtn.createSpan('va-player-pregen-pct');
      else setIcon(this.pregenBtn, 'audio-waveform');
    }
    if (this.pregenPctEl && pct !== null) {
      const text = `${pct}%`;
      if (this.pregenPctEl.getText() !== text) this.pregenPctEl.setText(text);
    }
    this.pregenBtn.toggleClass('is-active', !!p);
    this.pregenBtn.toggleClass('is-waiting', mode === 'wait');
    this.pregenBtn.ariaLabel = !p
      ? t('player.pregen')
      : pct === null
        ? t('player.pregen-queued')
        : t('player.pregen-progress', { done: p.done, total: p.total, pct });
  }
}
