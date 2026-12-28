import type { MarkdownPostProcessorContext, Plugin } from 'obsidian';
import {
  blockMatchScore,
  MATH_PLACEHOLDER,
  shouldSkipInlineCode,
  splitLinesExact,
  type ReadingUnit,
  type UnitIndex,
} from './sentences';

/**
 * 正文句子标注（阅读视图）：
 * - 段落、列表项、表格单元格与 callout 标题按句包成 <span class="va-sent" data-va=id>
 *   （与 TTS 断句共用 splitParagraphExact）
 * - 阅读代码开启时，围栏代码块按行包装（保留词法高亮 token，与 buildUnits 的按行单元对齐）
 * - 引用（含 callout）内部的 p/li 由下方选择器自然覆盖
 * - 尽量保留内联格式（加粗/斜体/链接）；跨句的内联元素外壳会被拆开（仅丢失该处格式）
 * - 点击朗读由 main.ts 的事件委托处理（点读模式开启时）
 * - 播放高亮按「文档序位置」匹配：同文本第 N 个 span（文档序）= 源码第 N 处出现，
 *   与 buildUnits 的 occurrence 一致——重复句各自高亮，不受懒渲染/包装时机影响
 *   （音频缓存键仍只按文本算，与高亮位置无关）
 */
export interface PreviewSectionLike {
  el?: HTMLElement;
  lineStart?: number;
  lineEnd?: number;
  rendered?: boolean;
}

export interface PreviewScrollTarget {
  /** .markdown-preview-view（或其外层 .markdown-reading-view）容器 */
  container: HTMLElement;
  /** Obsidian MarkdownPreviewView.applyScroll(line) */
  applyScroll?: (line: number) => void;
  /** Obsidian MarkdownPreviewRenderer.sections（可选，用于精确按行号定位虚拟化区块） */
  getSections?: () => readonly PreviewSectionLike[] | undefined;
  /** 对刚挂载的区块/容器补做句子包装 */
  ensureWrapped?: (scope: HTMLElement) => void;
}

export interface SetActiveOptions {
  follow?: boolean;
  occurrence?: number;
  line?: number;
  ctx?: HighlightContext;
  explicit?: HTMLElement | null;
  /** 限定到当前笔记对应的阅读视图容器；不传时回退扫描文档中可见 .markdown-preview-view */
  targets?: PreviewScrollTarget[];
  /** 点击定位时给目标句加一次短促闪烁反馈 */
  flash?: boolean;
}

/** 元素是否处于可见布局中（排除隐藏标签页、编辑态下被 display:none 的阅读视图、折叠区）。 */
export function isElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
  }
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.style.display === 'none' || cur.hidden) return false;
    cur = cur.parentElement;
  }
  return true;
}

function resolvePreviewScroller(container: HTMLElement): HTMLElement {
  if (container.classList.contains('markdown-preview-view')) return container;
  return container.querySelector<HTMLElement>('.markdown-preview-view') ?? container;
}

/** 将目标元素平滑滚到阅读视图容器中部（避免 scrollIntoView 连带滚动外层工作区或横向偏移）。 */
function scrollElementToCenter(container: HTMLElement | null, el: HTMLElement): void {
  if (
    container &&
    typeof container.scrollTo === 'function' &&
    container.scrollHeight > container.clientHeight
  ) {
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    if (cRect.height > 0 && (eRect.height > 0 || eRect.width > 0)) {
      const targetTop =
        container.scrollTop +
        (eRect.top - cRect.top) -
        (container.clientHeight - eRect.height) / 2;
      container.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
      return;
    }
  }
  if (typeof el.scrollIntoView === 'function') {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}

function isSectionRendered(s: PreviewSectionLike): s is PreviewSectionLike & { el: HTMLElement } {
  if (s.rendered === false) return false;
  if (!s.el || !s.el.isConnected) return false;
  return s.el.childElementCount > 0 || (s.el.textContent?.trim().length ?? 0) > 0;
}

function sectionLineDistance(
  el: HTMLElement,
  sections: readonly PreviewSectionLike[] | undefined,
  line: number | undefined,
): number {
  if (!sections || line === undefined) return Number.POSITIVE_INFINITY;
  for (const s of sections) {
    if (
      s.el &&
      s.el.contains(el) &&
      typeof s.lineStart === 'number' &&
      typeof s.lineEnd === 'number'
    ) {
      if (line >= s.lineStart && line <= s.lineEnd) return 0;
      return line < s.lineStart ? s.lineStart - line : line - s.lineEnd;
    }
  }
  return Number.POSITIVE_INFINITY;
}

function pickNearestBySection(
  els: HTMLElement[],
  sections: readonly PreviewSectionLike[] | undefined,
  line: number | undefined,
  maxDistance: number,
): HTMLElement | undefined {
  if (!sections?.length || line === undefined) return undefined;
  let best: HTMLElement | undefined;
  let bestDist = Number.POSITIVE_INFINITY;
  let tied = false;
  for (const el of els) {
    const d = sectionLineDistance(el, sections, line);
    if (d < bestDist) {
      best = el;
      bestDist = d;
      tied = false;
    } else if (d === bestDist) {
      tied = true;
    }
  }
  return !tied && bestDist <= maxDistance ? best : undefined;
}

const RETRY_DELAYS_MS = [80, 140, 220, 320, 450, 600];
const FLASH_DURATION_MS = 900;

export class NoteHighlighter {
  private seq = 0;

  /**
   * 高亮当前句；follow=true（跟读或点击定位）时滚到可视区中部。
   * - 优先在当前笔记可见的阅读视图容器内定位，避开隐藏标签页与编辑态下不可见的预览 DOM；
   * - 若 Obsidian 虚拟渲染尚未挂载目标句所在区块，先触发 applyScroll(line) 拉起渲染，再补包装并高亮居中；
   * - 即使某句因复杂语法（如公式/原始 HTML）未能生成 .va-sent，仍可按行号区块继续跟读不卡死。
   */
  setActive(id: string | null, opts: SetActiveOptions = {}): void {
    const mySeq = ++this.seq;
    document.querySelectorAll('.va-sent.va-active').forEach((el) => el.removeClass('va-active'));
    document
      .querySelectorAll('.va-sent.va-locate-flash')
      .forEach((el) => el.removeClass('va-locate-flash'));
    if (!id) return;

    const follow = opts.follow ?? true;
    const occurrence = opts.occurrence ?? 0;
    const line = opts.line;
    const ctx = opts.ctx;
    const explicit = opts.explicit ?? null;
    const flash = opts.flash === true;

    const rawTargets: PreviewScrollTarget[] = opts.targets?.length
      ? opts.targets.map((t) => ({ ...t, container: resolvePreviewScroller(t.container) }))
      : Array.from(document.querySelectorAll<HTMLElement>('.markdown-preview-view')).map(
          (container) => ({ container }),
        );
    const dedupTargets: PreviewScrollTarget[] = [];
    const seenContainers = new Set<HTMLElement>();
    for (const t of rawTargets) {
      if (seenContainers.has(t.container)) continue;
      seenContainers.add(t.container);
      dedupTargets.push(t);
    }
    const visibleTargets = dedupTargets.filter((t) => isElementVisible(t.container));
    const targets = visibleTargets.length ? visibleTargets : dedupTargets;

    type ResolveResult =
      | { kind: 'span'; el: HTMLElement }
      | { kind: 'section-fallback'; el: HTMLElement }
      | { kind: 'unrendered' }
      | { kind: 'miss' };

    const pickFromScope = (
      scope: HTMLElement,
      strictSingle: boolean,
      sections?: readonly PreviewSectionLike[],
      relaxedSingleCtx = false,
    ): HTMLElement | undefined => {
      const els = Array.from(scope.querySelectorAll<HTMLElement>(`.va-sent[data-va="${id}"]`)).filter(
        isElementVisible,
      );
      if (!els.length) return undefined;
      if (els.length === 1 && !strictSingle) return els[0];
      if (ctx) {
        const minScore = els.length === 1 ? (relaxedSingleCtx ? 1 : 3) : 6;
        const hit = pickSpanByContext(els, ctx, minScore);
        if (hit) return hit;
      }
      // 长文档虚拟滚动卸载了靠前的重复句时，els[occurrence] 会越界；
      // 若唯一候选位于目标行附近（≤3 行），直接按区块行距锁定
      const bySection = pickNearestBySection(els, sections, line, 3);
      if (bySection) return bySection;
      return els[occurrence] ?? (!strictSingle ? els[0] : undefined);
    };

    const resolveInTarget = (target: PreviewScrollTarget): ResolveResult => {
      if (
        explicit &&
        explicit.isConnected &&
        explicit.dataset.va === id &&
        target.container.contains(explicit) &&
        isElementVisible(explicit)
      ) {
        return { kind: 'span', el: explicit };
      }

      const sections = line !== undefined ? target.getSections?.() : undefined;
      let fallbackEl: HTMLElement | undefined;
      if (line !== undefined && sections && sections.length > 0) {
        const exact = sections.filter(
          (s) =>
            typeof s.lineStart === 'number' &&
            typeof s.lineEnd === 'number' &&
            s.lineStart <= line &&
            line <= s.lineEnd,
        );
        if (exact.length > 0) {
          const renderedExact = exact.filter(isSectionRendered);
          if (!renderedExact.length) {
            return { kind: 'unrendered' };
          }
          for (const sec of renderedExact) {
            let hit = pickFromScope(sec.el, false, sections);
            if (!hit && target.ensureWrapped) {
              target.ensureWrapped(sec.el);
              hit = pickFromScope(sec.el, false, sections);
            }
            if (hit) return { kind: 'span', el: hit };
          }
          // 行号贴近相邻区块边界（如引用/列表/空行偏差 1~2 行）时补查紧邻已渲染区块
          const nearby = sections.filter(
            (s) =>
              !exact.includes(s) &&
              typeof s.lineStart === 'number' &&
              typeof s.lineEnd === 'number' &&
              s.lineStart <= line + 2 &&
              s.lineEnd >= line - 2 &&
              isSectionRendered(s),
          );
          for (const sec of nearby) {
            if (!sec.el) continue;
            let hit = pickFromScope(sec.el, false, sections);
            if (!hit && target.ensureWrapped) {
              target.ensureWrapped(sec.el);
              hit = pickFromScope(sec.el, false, sections);
            }
            if (hit) return { kind: 'span', el: hit };
          }
          // 先记录区块滚动兜底，但不要提前短路：继续在容器内查找，避免行号偏移或晚包装丢失划线
          fallbackEl = renderedExact.find((s) => isElementVisible(s.el))?.el;
        }
      }

      let hit = pickFromScope(target.container, true, sections, !!fallbackEl);
      if (!hit && target.ensureWrapped) {
        target.ensureWrapped(target.container);
        hit = pickFromScope(target.container, true, sections, !!fallbackEl);
      }
      if (hit) return { kind: 'span', el: hit };
      if (fallbackEl) return { kind: 'section-fallback', el: fallbackEl };
      return { kind: 'miss' };
    };

    const applyHighlight = (target: PreviewScrollTarget, el: HTMLElement, shouldScroll: boolean) => {
      el.addClass('va-active');
      if (flash) {
        el.addClass('va-locate-flash');
        window.setTimeout(() => {
          if (el.isConnected) el.removeClass('va-locate-flash');
        }, FLASH_DURATION_MS);
      }
      if (shouldScroll) scrollElementToCenter(target.container, el);
    };

    // 存底：未传入 targets 且文档中无 .markdown-preview-view（如测试环境）
    if (!targets.length) {
      const els = Array.from(document.querySelectorAll<HTMLElement>(`.va-sent[data-va="${id}"]`)).filter(
        isElementVisible,
      );
      const hit = (ctx ? pickSpanByContext(els, ctx, els.length === 1 ? 3 : 6) : undefined) ?? els[occurrence];
      if (hit) {
        hit.addClass('va-active');
        if (follow) scrollElementToCenter(null, hit);
      }
      return;
    }

    const pendingTargets: PreviewScrollTarget[] = [];

    for (const target of targets) {
      const res = resolveInTarget(target);
      if (res.kind === 'span') {
        applyHighlight(target, res.el, follow);
      } else if (res.kind === 'section-fallback') {
        if (follow) scrollElementToCenter(target.container, res.el);
      } else {
        // 虚拟滚动未渲染或尚未包装：若开启跟读/定位，立即通过 applyScroll(line) 拉起目标区块渲染
        if (follow && line !== undefined && target.applyScroll) {
          target.applyScroll(line);
        }
        pendingTargets.push(target);
      }
    }

    if (!pendingTargets.length) return;

    let attempt = 0;
    const retry = () => {
      if (this.seq !== mySeq || attempt >= RETRY_DELAYS_MS.length) return;
      attempt++;
      const stillPending: PreviewScrollTarget[] = [];
      for (const target of pendingTargets) {
        if (!target.container.isConnected) continue;
        const res = resolveInTarget(target);
        if (res.kind === 'span') {
          applyHighlight(target, res.el, follow);
        } else if (res.kind === 'section-fallback') {
          if (follow) scrollElementToCenter(target.container, res.el);
        } else {
          stillPending.push(target);
        }
      }
      pendingTargets.length = 0;
      pendingTargets.push(...stillPending);
      if (pendingTargets.length && attempt < RETRY_DELAYS_MS.length) {
        window.setTimeout(retry, RETRY_DELAYS_MS[attempt]);
      }
    };
    window.setTimeout(retry, RETRY_DELAYS_MS[0]);
  }
}

const BLOCK_SELECTOR = 'p, h1, h2, h3, h4, h5, h6, li, td, th, pre';

/**
 * 取 span 前后的上下文文本（重复句定位用，由近到远）：
 * - 先收同一内容块内的相邻 .va-sent 句（多句段落里的重复句也能精确命中）；
 * - 再补前后各最多 3 个兄弟块文本（块在 section 容器内无兄弟时向上跳层）。
 */
export function neighborTexts(el: HTMLElement): { prevBlocks: string[]; nextBlocks: string[] } {
  const block = el.closest(BLOCK_SELECTOR);
  if (!block) return { prevBlocks: [], nextBlocks: [] };
  const inBlock = Array.from(block.querySelectorAll<HTMLElement>('.va-sent[data-va]')).filter(
    (s) => s.closest(BLOCK_SELECTOR) === block,
  );
  const idx = inBlock.indexOf(el);
  const prevInBlock: string[] = [];
  const nextInBlock: string[] = [];
  if (idx >= 0) {
    for (let k = idx - 1; k >= Math.max(0, idx - 3); k--) {
      const txt = effectiveText(inBlock[k], false);
      if (txt.trim()) prevInBlock.push(txt);
    }
    for (let k = idx + 1; k <= Math.min(inBlock.length - 1, idx + 3); k++) {
      const txt = effectiveText(inBlock[k], false);
      if (txt.trim()) nextInBlock.push(txt);
    }
  }
  return {
    prevBlocks: [...prevInBlock, ...collectSiblingTexts(block, 'prev')],
    nextBlocks: [...nextInBlock, ...collectSiblingTexts(block, 'next')],
  };
}

/** 收集前/后各最多 3 个兄弟块的文本；无兄弟时向上跳一层容器继续（最多 6 跳，到阅读视图根为止）。 */
function collectSiblingTexts(start: Element, dir: 'prev' | 'next'): string[] {
  const out: string[] = [];
  let cur: Element | null = start;
  let hops = 0;
  while (cur && out.length < 3 && hops < 6) {
    hops++;
    const sib: Element | null =
      dir === 'prev' ? cur.previousElementSibling : cur.nextElementSibling;
    if (!sib) {
      const parent: HTMLElement | null = cur.parentElement;
      // 到阅读视图根为止：再往上跳就跨出本笔记了
      if (
        !parent ||
        parent.classList.contains('markdown-preview-view') ||
        parent.classList.contains('markdown-preview-sizer')
      ) {
        break;
      }
      cur = parent;
      continue;
    }
    out.push(effectiveText(sib, false));
    cur = sib;
  }
  return out;
}

/** 高亮上下文：当前句前后各若干个单元的文本（由近到远，播放侧从单元序列取出）。 */
export interface HighlightContext {
  prev?: string[];
  next?: string[];
}

/** 在一组同 id 的 span 中，选前后块文本与单元上下文最相符的那个。
 *  取最高分（≥6 才信任，否则返回 undefined 由调用方按 occurrence 兜底）——
 *  不能按文档序提前返回：靠前的 span 可能只是共享 boilerplate 的弱匹配。 */
function pickSpanByContext(
  els: HTMLElement[],
  ctx: HighlightContext,
  minScore = 6,
): HTMLElement | undefined {
  let best: HTMLElement | undefined;
  let bestScore = 0;
  for (const el of els) {
    const nt = neighborTexts(el);
    const score = blockMatchScore(
      nt.prevBlocks,
      nt.nextBlocks,
      ctx.prev ?? [],
      ctx.next ?? [],
    );
    if (score > bestScore) {
      best = el;
      bestScore = score;
    }
  }
  return bestScore >= minScore ? best : undefined;
}

export interface AnnotationPostProcessorOptions {
  /** 当前正在播放/暂停的单元 id；用于懒渲染挂载时补回丢失的高亮 */
  getActiveId?: () => string | null;
  /** 当包含当前激活句的虚拟化区块刚完成包装并即将挂载时回调（不改变滚动位置） */
  onActiveSpanMounted?: () => void;
}

export function registerAnnotationPostProcessor(
  plugin: Plugin,
  getIndex: () => UnitIndex | null,
  isReadCodeActive: () => boolean = () => false,
  isReadTablesActive: () => boolean = () => false,
  options: AnnotationPostProcessorOptions = {},
): void {
  let resyncScheduled = false;
  const scheduleActiveResync = () => {
    if (resyncScheduled || !options.onActiveSpanMounted) return;
    resyncScheduled = true;
    const run = () => {
      resyncScheduled = false;
      options.onActiveSpanMounted?.();
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(run);
    } else {
      window.setTimeout(run, 0);
    }
  };

  plugin.registerMarkdownPostProcessor((el: HTMLElement, _ctx: MarkdownPostProcessorContext) => {
    // Obsidian 逐块调用后处理器：el 本身常常就是 <p>/<h2>/<li>…，必须把它自己也算进候选；
    // callout 标题不是标题标签，靠类名补充候选；td/th 仅在阅读表格开启时参与（否则重复句计数会错位）
    const includeTables = isReadTablesActive();
    const targets: HTMLElement[] = [];
    if (
      /^(P|H[1-6]|LI)$/.test(el.tagName) ||
      (includeTables && /^(TD|TH)$/.test(el.tagName)) ||
      el.hasClass('callout-title-inner')
    ) {
      targets.push(el);
    }
    const selector = includeTables
      ? 'p, h1, h2, h3, h4, h5, h6, li, td, th, .callout-title-inner'
      : 'p, h1, h2, h3, h4, h5, h6, li, .callout-title-inner';
    for (const node of Array.from(el.querySelectorAll(selector))) {
      targets.push(node as HTMLElement);
    }
    for (const t of targets) {
      try {
        wrapParagraph(t, getIndex, isReadCodeActive());
      } catch (e) {
        console.warn('[voice-aloud] wrap failed', e);
      }
    }
    // 代码块按行包装（阅读代码开启时）；pre 自身也可能是 el
    if (isReadCodeActive()) {
      const pres: HTMLElement[] = [];
      if (el.tagName === 'PRE') pres.push(el);
      for (const node of Array.from(el.querySelectorAll('pre'))) pres.push(node);
      for (const p of pres) {
        try {
          wrapCodeBlock(p, getIndex);
        } catch (e) {
          console.warn('[voice-aloud] wrap code failed', e);
        }
      }
    }
    // 虚拟滚动懒渲染（如未开跟读时手动滚到当前句、或长文档重新挂载区块）后补同步高亮：
    // Obsidian 常在挂载 DOM 前触发 post-processor，故推迟到下一帧待节点接入视图后再同步。
    const activeId = options.getActiveId?.();
    if (activeId && el.querySelector(`.va-sent[data-va="${activeId}"]`)) {
      scheduleActiveResync();
    }
  });
}

/** 对指定阅读视图容器（或单个刚渲染的 section）补做句子包装，返回本次包装数量。 */
export function wrapReadingViewContainer(
  container: HTMLElement,
  getIndex: () => UnitIndex | null,
  isReadCodeActive: () => boolean = () => false,
  isReadTablesActive: () => boolean = () => false,
): number {
  let count = 0;
  const includeTables = isReadTablesActive();
  const selector = includeTables
    ? 'p, h1, h2, h3, h4, h5, h6, li, td, th, .callout-title-inner'
    : 'p, h1, h2, h3, h4, h5, h6, li, .callout-title-inner';
  const targets: HTMLElement[] = [];
  if (
    /^(P|H[1-6]|LI)$/.test(container.tagName) ||
    (includeTables && /^(TD|TH)$/.test(container.tagName)) ||
    container.hasClass('callout-title-inner')
  ) {
    targets.push(container);
  }
  for (const node of Array.from(container.querySelectorAll(selector))) {
    targets.push(node as HTMLElement);
  }
  for (const t of targets) {
    if (t.hasClass('va-done')) continue;
    try {
      const before = t.querySelectorAll('.va-sent').length;
      wrapParagraph(t, getIndex, isReadCodeActive());
      if (t.querySelectorAll('.va-sent').length > before || t.hasClass('va-done')) count++;
    } catch (e) {
      console.warn('[voice-aloud] wrap failed', e);
    }
  }
  if (isReadCodeActive()) {
    const pres: HTMLElement[] = [];
    if (container.tagName === 'PRE') pres.push(container);
    for (const node of Array.from(container.querySelectorAll('pre'))) {
      pres.push(node);
    }
    for (const p of pres) {
      if (p.hasClass('va-done')) continue;
      try {
        wrapCodeBlock(p, getIndex);
        count++;
      } catch (e) {
        console.warn('[voice-aloud] wrap code failed', e);
      }
    }
  }
  return count;
}

/** 主动扫描所有打开的阅读视图做句子包装（不依赖后处理器语义），返回本次包装数量。 */
export function wrapAllReadingViews(
  getIndex: () => UnitIndex | null,
  isReadCodeActive: () => boolean = () => false,
  isReadTablesActive: () => boolean = () => false,
): number {
  let count = 0;
  for (const container of Array.from(document.querySelectorAll<HTMLElement>('.markdown-preview-view'))) {
    count += wrapReadingViewContainer(container, getIndex, isReadCodeActive, isReadTablesActive);
  }
  return count;
}

/**
 * li 的这些直接子元素不参与断句，原位保留：
 * 嵌套列表、宽松列表的 <p>（会作为独立目标处理）、任务列表 checkbox、Obsidian 内部结构（如 list-bullet）。
 */
const LI_SKIP_TAGS = new Set([
  'UL',
  'OL',
  'P',
  'DIV',
  'BLOCKQUOTE',
  'TABLE',
  'PRE',
  'DL',
  'HR',
  'FIGURE',
  'INPUT',
]);

function isSkippedUiNode(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as HTMLElement;
  return (
    el.classList.contains('collapse-indicator') ||
    el.classList.contains('heading-collapse-indicator') ||
    el.classList.contains('list-bullet')
  );
}

/**
 * 行内原位保留但不计入句子文本与偏移的节点：
 * - 音标类行内代码（阅读代码关闭时）；
 * - 脚注上标引用（sup.footnote-ref，与 cleanInlineFormatting 剥除 [^1] 对齐）；
 * - Obsidian 内联嵌入（.internal-embed，与 cleanInlineFormatting 剥除 ![[...]] 对齐）。
 */
function isSkippedInlineNode(node: Node, skipPhoneticCode: boolean): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as HTMLElement;
  if (el.tagName === 'SUP' && el.classList.contains('footnote-ref')) return true;
  if (el.classList.contains('internal-embed')) return true;
  return (
    skipPhoneticCode && el.tagName === 'CODE' && shouldSkipInlineCode(el.textContent ?? '', false)
  );
}

/** Obsidian 行内 MathJax 公式节点（含未加载完成的 span.math 与独立 mjx-container）。 */
function isMathInlineNode(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as HTMLElement;
  return el.classList.contains('math') || el.tagName === 'MJX-CONTAINER';
}

function mathNodeHintText(el: HTMLElement): string {
  const mml = el.querySelector('mjx-assistive-mml');
  if (mml?.textContent) return mml.textContent;
  return el.textContent ?? '';
}

function collectMathNodes(node: Node, skipCode: boolean, out: HTMLElement[]): void {
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  if (el.tagName === 'BR' || isSkippedUiNode(el) || isSkippedInlineNode(el, skipCode)) return;
  if (isMathInlineNode(el)) {
    out.push(el);
    return;
  }
  for (const child of Array.from(el.childNodes)) {
    collectMathNodes(child, skipCode, out);
  }
}

/**
 * 元素的有效文本：句子切分与偏移计算共用同一套规则。
 * - <br> 映射为 \n，与解析侧按行切句对齐（Obsidian 默认关闭严格换行时软换行渲染为 <br>）；
 * - 行内数学公式（.math / mjx-container）整体映射为单字符 MATH_PLACEHOLDER，不进入 MathJax 内部，
 *   与解析侧占位骨架精确对齐（无论 MathJax 是否已异步完成渲染）；
 * - Obsidian 注入的折叠箭头/列表圆点等 UI 装饰节点不计入文本；
 * - 脚注引用与内联嵌入原位保留但不计入文本，与解析侧清洗口径一致；
 * - skipCode（阅读代码关闭）时仅递归剔除音标类行内代码（与 sentences.ts 共用 shouldSkipInlineCode），
 *   普通行内数字/单词照常保留；嵌套在 strong/em/a 里的音标 CODE 同样剔除，避免偏移错位截断后续句子。
 * 点读定位（main.ts）也用它从 span 取文本，保证与单元文本同一口径。
 */
export function effectiveText(node: Node, skipCode: boolean): string {
  if (node.nodeType === 3) return node.textContent || '';
  if (node.nodeType !== 1) return '';
  const el = node as HTMLElement;
  if (el.tagName === 'BR') return '\n';
  if (isSkippedUiNode(el)) return '';
  if (isSkippedInlineNode(el, skipCode)) return '';
  if (isMathInlineNode(el)) return MATH_PLACEHOLDER;
  let out = '';
  for (const child of Array.from(el.childNodes)) {
    out += effectiveText(child, skipCode);
  }
  return out;
}

function wrapParagraph(
  p: HTMLElement,
  getIndex: () => UnitIndex | null,
  keepInlineCode = false,
): void {
  if (p.hasClass('va-done')) return;
  const index = getIndex();
  if (!index) return;
  const isListItem = p.tagName === 'LI';
  const isHeading = /^H[1-6]$/.test(p.tagName);
  // 阅读代码关闭时不朗读音标类行内代码（如词表单词后的注音），普通行内数字/单词默认保留，与解析侧一致
  const skipCode = !keepInlineCode;
  const childNodes = Array.from(p.childNodes);
  const joinSentence = (n: Node): boolean => {
    if (isSkippedUiNode(n)) return false;
    if (isSkippedInlineNode(n, skipCode)) return false;
    return !isListItem || n.nodeType !== 1 || !LI_SKIP_TAGS.has((n as HTMLElement).tagName);
  };
  // 阅读代码关闭时音标行内代码整段剔除（含嵌套），与解析侧口径一致；见 effectiveText
  const effText = (node: Node): string => effectiveText(node, skipCode);
  const joinedChildren = childNodes.filter(joinSentence);
  const text = joinedChildren.map(effText).join('');
  if (!text.trim()) return;
  // 标题在 buildUnits 中整行作为一个朗读单元（不按标点或 80 字拆句），标注侧优先整行匹配；
  // 其余块用 splitLinesExact 按软换行与句界切分，与解析侧严格对齐。
  const pieces = isHeading && index.findByText(text) ? [text] : splitLinesExact(text);
  if (!pieces.length) return;

  const needDisambiguate = pieces.some((x) => index.hasMultipleIds(x));
  const mathNodes: HTMLElement[] = [];
  if (needDisambiguate && text.includes(MATH_PLACEHOLDER)) {
    for (const child of joinedChildren) collectMathNodes(child, skipCode, mathNodes);
  }
  const prevSibs = needDisambiguate ? collectSiblingTexts(p, 'prev') : [];
  const nextSibs = needDisambiguate ? collectSiblingTexts(p, 'next') : [];
  let mathCursor = 0;
  const units: Array<ReadingUnit | undefined> = pieces.map((x, idx) => {
    let mathCount = 0;
    if (mathNodes.length) {
      for (let k = 0; k < x.length; k++) {
        if (x[k] === MATH_PLACEHOLDER) mathCount++;
      }
    }
    const pieceMathTexts =
      mathCount > 0
        ? mathNodes.slice(mathCursor, mathCursor + mathCount).map(mathNodeHintText)
        : undefined;
    mathCursor += mathCount;
    if (!needDisambiguate || !index.hasMultipleIds(x)) return index.findByText(x);
    const prevInBlock: string[] = [];
    for (let k = idx - 1; k >= Math.max(0, idx - 3); k--) {
      if (pieces[k].trim()) prevInBlock.push(pieces[k]);
    }
    const nextInBlock: string[] = [];
    for (let k = idx + 1; k <= Math.min(pieces.length - 1, idx + 3); k++) {
      if (pieces[k].trim()) nextInBlock.push(pieces[k]);
    }
    return index.findBestMatch(x, {
      mathTexts: pieceMathTexts,
      prevBlocks: [...prevInBlock, ...prevSibs],
      nextBlocks: [...nextInBlock, ...nextSibs],
    });
  });
  // 只处理属于当前笔记句子集的段落（至少一句命中）
  if (!units.some(Boolean)) return;

  const frag = document.createDocumentFragment();
  let si = 0;
  let offset = 0; // 当前句已累积字符
  let span = document.createElement('span');
  span.className = 'va-sent';
  const id0 = units[0]?.id;
  if (id0) span.dataset.va = id0;

  const finishSentence = () => {
    if (span.childNodes.length > 0) frag.appendChild(span);
    si++;
    if (si < pieces.length) {
      span = document.createElement('span');
      span.className = 'va-sent';
      const nid = units[si]?.id;
      if (nid) span.dataset.va = nid;
    }
  };

  // 元素的有效文本长度（与切分文本用同一个 effText：跳过的音标行内代码/脚注/嵌入不计入）
  const effLen = (node: Node): number => effText(node).length;
  const walk = (node: Node): void => {
    if (isSkippedInlineNode(node, skipCode)) {
      // 音标行内代码/脚注上标/内联嵌入不朗读：保留在 DOM 原位（视觉不变），但不计入句子文本/偏移
      span.appendChild(node);
      return;
    }
    if (si >= pieces.length) {
      span.appendChild(node);
      return;
    }
    if (isMathInlineNode(node)) {
      // 行内公式在 pieces 中恒占 1 个 MATH_PLACEHOLDER，必须整块保留，绝不下钻拆分 MathJax DOM
      offset += 1;
      span.appendChild(node);
      if (offset >= pieces[si].length && pieces[si].length > 0) {
        finishSentence();
        offset = 0;
      }
      return;
    }
    if (node.nodeType === 1 && (node as HTMLElement).tagName === 'BR') {
      // 软换行 <br> 在 pieces 里占 1 个 '\n'：放在句 span 之外保留原有换行，且同步推进偏移
      offset += 1;
      if (offset >= pieces[si].length && pieces[si].length > 0) {
        finishSentence();
        frag.appendChild(node);
        offset = 0;
      } else {
        span.appendChild(node);
      }
      return;
    }
    if (node.nodeType === 3) {
      let t = node.textContent || '';
      while (t.length > 0 && si < pieces.length) {
        const need = pieces[si].length - offset;
        if (t.length <= need) {
          offset += t.length;
          span.appendChild(document.createTextNode(t));
          t = '';
        } else {
          span.appendChild(document.createTextNode(t.slice(0, need)));
          t = t.slice(need);
          offset = pieces[si].length;
        }
        if (offset >= pieces[si].length && pieces[si].length > 0) {
          finishSentence();
          offset = 0;
        }
      }
      if (t.length > 0) span.appendChild(document.createTextNode(t));
      return;
    }
    // 元素节点：整体落进当前句且不跨句界 → 原样保留（保住加粗/链接及原生事件）
    const elLen = effLen(node);
    if (offset + elLen <= pieces[si].length - 0.0001 || offset + elLen === pieces[si].length) {
      offset += elLen;
      span.appendChild(node);
      if (offset >= pieces[si].length && pieces[si].length > 0) {
        finishSentence();
        offset = 0;
      }
      return;
    }
    // 跨句界的内联元素：丢弃外壳标签，子节点继续按文本流分句（仅该处丢格式）
    for (const child of Array.from(node.childNodes)) walk(child);
  };

  for (const child of childNodes) {
    // 音标行内代码/脚注上标/内联嵌入不朗读，但必须留在原位置——
    // 放进当前句 span（不计入偏移），否则会跑到句子前面/后面，破坏原有显示顺序
    if (isSkippedInlineNode(child, skipCode)) {
      span.appendChild(child);
      continue;
    }
    if (joinSentence(child)) walk(child);
    else frag.appendChild(child);
  }
  // 收尾：补最后未闭合的 span（无句界标点的段落尾）；已插入 frag 的 span 不重复移动
  if (!span.parentNode && span.childNodes.length > 0) {
    frag.appendChild(span);
  }
  p.replaceChildren(frag);
  p.addClass('va-done');
}

/**
 * 代码块按行包装（阅读代码开启时）：
 * - 每个非空代码行包成 <span class="va-sent" data-va=id>，与 buildUnits(includeCodeBlocks) 的一行一单元对齐
 * - 行内词法高亮 token 原样保留：文本节点按 \n 切行；含 \n 的元素（跨行 token）递归下钻
 * - 围栏首尾的空行（前导/收尾 \n）不产生 span；查不到单元的行原样保留
 */
function wrapCodeBlock(pre: HTMLElement, getIndex: () => UnitIndex | null): void {
  if (pre.hasClass('va-done')) return;
  const index = getIndex();
  if (!index) return;
  const code = pre.querySelector('code') ?? pre;
  // 逐行收集节点。换行本身也是节点：拆行时要把 \n 留在该行末尾，
  // 否则重建后代码挤成一整行（显示与复制都错），空行与末尾换行同样会丢。
  const lines: Node[][] = [[]];
  const newline = () => lines.push([]);
  const collect = (parent: Node): void => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === 3) {
        const t = node.textContent ?? '';
        if (!t.includes('\n')) {
          if (t) lines[lines.length - 1].push(node);
          continue;
        }
        const parts = t.split('\n');
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) newline();
          if (parts[i]) lines[lines.length - 1].push(document.createTextNode(parts[i]));
          // 分隔用的换行补回本行末尾（最后一段之后没有换行）
          if (i < parts.length - 1) lines[lines.length - 1].push(document.createTextNode('\n'));
        }
      } else if (node.nodeType === 1) {
        const el = node as HTMLElement;
        // 跨行元素（极少数多行 token）递归拆到各行；普通 token 整块入当前行
        if ((el.textContent ?? '').includes('\n')) collect(el);
        else lines[lines.length - 1].push(node);
      }
    }
  };
  collect(code);
  const frag = document.createDocumentFragment();
  for (const nodes of lines) {
    const text = nodes
      .map((n) => n.textContent ?? '')
      .join('')
      .trim();
    const unit = text ? index.findByText(text) : undefined;
    if (unit) {
      const span = document.createElement('span');
      span.className = 'va-sent';
      span.dataset.va = unit.id;
      for (const n of nodes) span.appendChild(n);
      frag.appendChild(span);
    } else {
      for (const n of nodes) frag.appendChild(n);
    }
  }
  code.replaceChildren(frag);
  pre.addClass('va-done');
}
