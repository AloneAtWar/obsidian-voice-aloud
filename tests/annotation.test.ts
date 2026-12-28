// @vitest-environment jsdom
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  effectiveText,
  neighborTexts,
  NoteHighlighter,
  registerAnnotationPostProcessor,
  wrapAllReadingViews,
  wrapReadingViewContainer,
  type PreviewSectionLike,
} from '../src/core/annotation';
import type { MarkdownPostProcessorContext, Plugin } from 'obsidian';
import {
  buildUnits,
  locateUnit,
  MATH_PLACEHOLDER,
  UnitIndex,
  type ReadingUnit,
} from '../src/core/sentences';

/**
 * 正文标注（阅读视图）的 DOM 回归测试。
 * Obsidian 给 Element 原型挂了 hasClass / addClass / removeClass 等助手，jsdom 没有——这里补最小实现，
 * 其余（querySelector、replaceChildren、dataset）jsdom 原生支持。
 */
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

/** 把 HTML 放进一个阅读视图容器（wrapAllReadingViews 只扫这个选择器）。 */
function render(html: string): HTMLElement {
  document.body.innerHTML = `<div class="markdown-preview-view">${html}</div>`;
  return document.querySelector('.markdown-preview-view') as HTMLElement;
}

const spanTexts = (root: ParentNode): string[] =>
  Array.from(root.querySelectorAll<HTMLElement>('.va-sent')).map((s) => s.textContent ?? '');

describe('行内代码（阅读代码关闭）', () => {
  it('effectiveText 默认保留普通行内代码，仅递归剔除音标类行内代码（点读定位与标注共用同一口径）', () => {
    document.body.innerHTML =
      '<p id="t">Hello <strong><code>ABCDE</code></strong> <code>[ˌkɒnɪˈveɪʃn]</code> <code>404</code>!</p>';
    const p = document.getElementById('t') as HTMLElement;
    expect(effectiveText(p, true)).toBe('Hello ABCDE  404!');
    expect(effectiveText(p, false)).toBe('Hello ABCDE [ˌkɒnɪˈveɪʃn] 404!');
  });

  it('普通行内数字/单词在阅读代码关闭时仍计入句子并正确对齐', async () => {
    const md = '错误码 `404` 与 **`ABCDE`** 完成！Next sentence!';
    const units = await buildUnits(md);
    expect(units.map((u) => u.text)).toEqual(['错误码 404 与 ABCDE 完成！', 'Next sentence!']);

    const root = render(
      '<p>错误码 <code>404</code> 与 <strong><code>ABCDE</code></strong> 完成！Next sentence!</p>',
    );
    wrapAllReadingViews(() => new UnitIndex(units), () => false);

    const spans = Array.from(root.querySelectorAll<HTMLElement>('p > .va-sent'));
    expect(spans).toHaveLength(2);
    expect(spans[0].textContent).toBe('错误码 404 与 ABCDE 完成！');
    expect(spans[0].dataset.va).toBe(units[0].id);
    expect(spans[1].textContent).toBe('Next sentence!');
    expect(spans[1].dataset.va).toBe(units[1].id);
  });

  it('嵌套在 strong 里的音标行内代码不截断后续普通句子', async () => {
    // 复现：Hello **`[ˌkɒnɪˈveɪʃn]`** world! Next sentence!
    const md = 'Hello **`[ˌkɒnɪˈveɪʃn]`** world! Next sentence!';
    const units = await buildUnits(md);
    // 解析侧整段剔除音标行内代码 → 两处空格
    expect(units.map((u) => u.text)).toEqual(['Hello  world!', 'Next sentence!']);

    const root = render(
      '<p>Hello <strong><code>[ˌkɒnɪˈveɪʃn]</code></strong> world! Next sentence!</p>',
    );
    wrapAllReadingViews(() => new UnitIndex(units), () => false);

    const spans = Array.from(root.querySelectorAll<HTMLElement>('p > .va-sent'));
    expect(spans).toHaveLength(2);
    // 音标元素原位保留（视觉不变），但不参与句子长度：第二句必须是完整的 Next sentence!
    expect(spans[0].textContent).toBe('Hello [ˌkɒnɪˈveɪʃn] world!');
    expect(spans[1].textContent).toBe(' Next sentence!');
    expect(spans[1].dataset.va).toBe(units[1].id);
  });

  it('直接子音标行内代码仍原位保留且不参与长度', async () => {
    const md = 'conversation `[ˌkɒnɪˈveɪʃn]` 再读下一句。后一句。';
    const units = await buildUnits(md);
    const root = render('<p>conversation <code>[ˌkɒnɪˈveɪʃn]</code> 再读下一句。后一句。</p>');
    wrapAllReadingViews(() => new UnitIndex(units), () => false);
    const spans = Array.from(root.querySelectorAll<HTMLElement>('p > .va-sent'));
    expect(spans.map((s) => s.dataset.va)).toEqual(units.map((u) => u.id));
    // 音标仍在原来的位置（不跑到句首/句尾）
    expect(spans[0].textContent).toBe('conversation [ˌkɒnɪˈveɪʃn] 再读下一句。');
    expect(root.querySelector('code')?.textContent).toBe('[ˌkɒnɪˈveɪʃn]');
  });
});

describe('行内代码（阅读代码开启）', () => {
  it('嵌套音标行内代码参与切分，后续句子仍完整', async () => {
    const md = 'Hello **`[ˌkɒnɪˈveɪʃn]`** world! Next sentence!';
    const units = await buildUnits(md, { code: true });
    expect(units.map((u) => u.text)).toEqual(['Hello [ˌkɒnɪˈveɪʃn] world!', 'Next sentence!']);

    const root = render(
      '<p>Hello <strong><code>[ˌkɒnɪˈveɪʃn]</code></strong> world! Next sentence!</p>',
    );
    wrapAllReadingViews(() => new UnitIndex(units), () => true);
    const spans = Array.from(root.querySelectorAll<HTMLElement>('p > .va-sent'));
    expect(spans.map((s) => s.textContent)).toEqual(['Hello [ˌkɒnɪˈveɪʃn] world!', ' Next sentence!']);
  });
});

describe('代码块按行包装（阅读代码开启）', () => {
  const codeOf = (root: HTMLElement): HTMLElement => root.querySelector('code') as HTMLElement;

  it('保留行间换行、空行与末尾换行（含词法高亮 token）', async () => {
    const units = await buildUnits('```js\nconst a = 1;\n\nconsole.log(a);\n```', { code: true });
    expect(units.map((u) => u.text)).toEqual(['const a = 1;', 'console.log(a);']);

    const root = render(
      '<pre><code><span class="token keyword">const</span> a = 1;\n\n' +
        '<span class="token function">console</span>.log(a);\n</code></pre>',
    );
    const before = codeOf(root).textContent;
    expect(before).toBe('const a = 1;\n\nconsole.log(a);\n');

    wrapAllReadingViews(() => new UnitIndex(units), () => true);

    // 换行一个都不能少：少了会把代码挤成一整行（显示与复制都错）
    expect(codeOf(root).textContent).toBe(before);
    const spans = Array.from(codeOf(root).querySelectorAll<HTMLElement>('.va-sent'));
    expect(spans.map((s) => s.dataset.va)).toEqual([units[0].id, units[1].id]);
    // 行尾换行留在该行 span 内，行与行之间不会被合并
    expect(spans[0].textContent).toBe('const a = 1;\n');
    expect(spans[1].textContent).toBe('console.log(a);\n');
  });

  it('纯文本代码块（无词法 token）同样保留换行', async () => {
    const units = await buildUnits('```\nline one\nline two\n```', { code: true });
    const root = render('<pre><code>line one\nline two\n</code></pre>');
    wrapAllReadingViews(() => new UnitIndex(units), () => true);
    expect(codeOf(root).textContent).toBe('line one\nline two\n');
  });

  it('未匹配到朗读单元的行也保留换行', async () => {
    const units: ReadingUnit[] = [
      { id: 'u1', occurrence: 0, text: 'const a = 1;', kind: 'text', heading: null, level: 0 },
    ];
    const root = render('<pre><code>const a = 1;\n// 注释行\n</code></pre>');
    wrapAllReadingViews(() => new UnitIndex(units), () => true);
    expect(codeOf(root).textContent).toBe('const a = 1;\n// 注释行\n');
    expect(spanTexts(root)).toEqual(['const a = 1;\n']);
  });

  it('跨行 token 拆到各行后仍保留换行', async () => {
    const units = await buildUnits('```\nab\ncd\n```', { code: true });
    const root = render('<pre><code><span class="token">ab\ncd</span>\n</code></pre>');
    wrapAllReadingViews(() => new UnitIndex(units), () => true);
    expect(codeOf(root).textContent).toBe('ab\ncd\n');
  });
});

describe('软换行 <br>、标题装饰与嵌套列表标注', () => {
  it('Obsidian 软换行渲染为 <br> 时两行分别包装成 .va-sent 且保留 <br>', async () => {
    const md = '核心要点：\n补充说明';
    const units = await buildUnits(md);
    expect(units.map((u) => u.text)).toEqual(['核心要点：', '补充说明']);

    const root = render('<p>核心要点：<br>补充说明</p>');
    wrapAllReadingViews(() => new UnitIndex(units));

    const spans = Array.from(root.querySelectorAll<HTMLElement>('.va-sent'));
    expect(spans.map((s) => s.textContent)).toEqual(['核心要点：', '补充说明']);
    expect(spans.map((s) => s.dataset.va)).toEqual(units.map((u) => u.id));
    expect(root.querySelector('p br')).not.toBeNull();
  });

  it('标题折叠图标留在 .va-sent 外部，嵌套列表父项不挪到子列表之后', async () => {
    const md = '## 章节标题\n\n- 父项一句。\n  - 子项一句。';
    const units = await buildUnits(md);
    const root = render(
      '<h2><div class="heading-collapse-indicator collapse-indicator"></div>章节标题</h2>' +
        '<ul><li>父项一句。<ul><li>子项一句。</li></ul></li></ul>',
    );
    wrapAllReadingViews(() => new UnitIndex(units));

    const h2 = root.querySelector('h2') as HTMLElement;
    expect(h2.firstElementChild?.classList.contains('heading-collapse-indicator')).toBe(true);
    expect(h2.querySelector<HTMLElement>('.va-sent')?.dataset.va).toBe(units[0].id);

    const outerLi = root.querySelector('ul > li') as HTMLElement;
    expect(outerLi.firstElementChild?.classList.contains('va-sent')).toBe(true);
    expect(outerLi.lastElementChild?.tagName).toBe('UL');
  });

  it('neighborTexts 收录同段落内的相邻句子，重复句上下文不再漏匹配', async () => {
    const md = '前句甲。总结。后句乙。';
    const units = await buildUnits(md);
    const root = render('<p>前句甲。总结。后句乙。</p>');
    wrapAllReadingViews(() => new UnitIndex(units));
    const spans = Array.from(root.querySelectorAll<HTMLElement>('.va-sent'));
    expect(spans).toHaveLength(3);
    const nt = neighborTexts(spans[1]);
    expect(nt.prevBlocks[0]).toBe('前句甲。');
    expect(nt.nextBlocks[0]).toBe('后句乙。');
  });
});

describe('NoteHighlighter 跟读与虚拟化滚动', () => {
  it('跳过 display:none 的隐藏标签页，只在可见阅读视图中高亮并滚动', async () => {
    const units = await buildUnits('唯一目标句。');
    document.body.innerHTML =
      '<div class="markdown-preview-view" style="display:none"><p>唯一目标句。</p></div>' +
      '<div class="markdown-preview-view" id="visible"><p>唯一目标句。</p></div>';
    wrapAllReadingViews(() => new UnitIndex(units));

    const [hiddenView, visibleView] = Array.from(
      document.querySelectorAll<HTMLElement>('.markdown-preview-view'),
    );
    const hiddenScroll = vi.fn();
    const visibleScroll = vi.fn();
    hiddenView.querySelector('.va-sent')!.scrollIntoView = hiddenScroll;
    visibleView.querySelector('.va-sent')!.scrollIntoView = visibleScroll;

    const hl = new NoteHighlighter();
    hl.setActive(units[0].id, { follow: true, line: units[0].line });

    expect(hiddenView.querySelector('.va-active')).toBeNull();
    expect(visibleView.querySelector('.va-active')).not.toBeNull();
    expect(hiddenScroll).not.toHaveBeenCalled();
    expect(visibleScroll).toHaveBeenCalledTimes(1);
  });

  it('长文档虚拟化区块未渲染时触发 applyScroll(line) 拉起渲染，挂载后自动补包装并高亮居中', async () => {
    vi.useFakeTimers();
    try {
      const md = ['总结。', '', '中间段落。', '', '总结。'].join('\n');
      const units = await buildUnits(md);
      const index = new UnitIndex(units);
      document.body.innerHTML =
        '<div class="markdown-preview-view">' +
        '<div id="sec0"><p>总结。</p></div>' +
        '<div id="sec4"></div>' +
        '</div>';
      const container = document.querySelector<HTMLElement>('.markdown-preview-view')!;
      const sec0 = document.getElementById('sec0')!;
      const sec4 = document.getElementById('sec4')!;
      wrapReadingViewContainer(sec0, () => index);

      const sections: PreviewSectionLike[] = [
        { el: sec0, lineStart: 0, lineEnd: 0, rendered: true },
        { el: sec4, lineStart: 4, lineEnd: 4, rendered: false },
      ];

      const scrollSpy = vi.fn();
      const applyScroll = vi.fn((line: number) => {
        if (line === 4) {
          // 模拟 Obsidian 滚动后挂载第 4 行区块
          sec4.innerHTML = '<p>总结。</p>';
          sections[1].rendered = true;
        }
      });

      const hl = new NoteHighlighter();
      hl.setActive(units[2].id, {
        follow: true,
        occurrence: units[2].occurrence,
        line: units[2].line,
        flash: true,
        targets: [
          {
            container,
            applyScroll,
            getSections: () => sections,
            ensureWrapped: (scope) => {
              wrapReadingViewContainer(scope, () => index);
              const s = scope.querySelector<HTMLElement>('.va-sent');
              if (s) s.scrollIntoView = scrollSpy;
            },
          },
        ],
      });

      // 不应误高亮第 0 行的同名句；应立即触发 applyScroll(4)
      expect(sec0.querySelector('.va-active')).toBeNull();
      expect(applyScroll).toHaveBeenCalledWith(4);

      vi.advanceTimersByTime(100);
      const activeInSec4 = sec4.querySelector<HTMLElement>('.va-sent.va-active');
      expect(activeInSec4).not.toBeNull();
      expect(activeInSec4?.classList.contains('va-locate-flash')).toBe(true);
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('跟读关闭（follow: false）时不触发 applyScroll 也不滚动', async () => {
    const units = await buildUnits('测试句。');
    document.body.innerHTML = '<div class="markdown-preview-view"></div>';
    const container = document.querySelector<HTMLElement>('.markdown-preview-view')!;
    const applyScroll = vi.fn();

    const hl = new NoteHighlighter();
    hl.setActive(units[0].id, {
      follow: false,
      line: units[0].line,
      targets: [{ container, applyScroll }],
    });
    expect(applyScroll).not.toHaveBeenCalled();
  });

  it('句子无法包装为 .va-sent（如公式段落）但对应行区块已渲染时，回退滚动该区块不断流', async () => {
    const units = await buildUnits('公式 $E=mc^2$。');
    document.body.innerHTML =
      '<div class="markdown-preview-view"><div id="math-sec"><p><span class="math">E=mc2</span></p></div></div>';
    const container = document.querySelector<HTMLElement>('.markdown-preview-view')!;
    const mathSec = document.getElementById('math-sec')!;
    const scrollSpy = vi.fn();
    mathSec.scrollIntoView = scrollSpy;

    const hl = new NoteHighlighter();
    hl.setActive(units[0].id, {
      follow: true,
      line: 0,
      targets: [
        {
          container,
          getSections: () => [{ el: mathSec, lineStart: 0, lineEnd: 0, rendered: true }],
        },
      ],
    });
    expect(scrollSpy).toHaveBeenCalledTimes(1);
  });

  it('带标点或超 80 字的标题整行匹配不失配，任务列表前导空格与 80 字行尾换行不偏移', async () => {
    const line80 = '测'.repeat(80);
    const md = [
      '## What is `AI`? How does it work!',
      '',
      `${line80}`,
      '第二行。',
      '',
      `- [x] ${line80}`,
      '',
      '带脚注[^1]和嵌入 ![[pic.png]] 的句子。',
    ].join('\n');
    const units = await buildUnits(md);
    const root = render(
      '<h2><div class="heading-collapse-indicator collapse-indicator"></div>What is <code>AI</code>? How does it work!</h2>' +
        `<p>${line80}<br>第二行。</p>` +
        `<ul><li><input type="checkbox"> ${line80}</li></ul>` +
        '<p>带脚注<sup class="footnote-ref"><a href="#fn-1">1</a></sup>和嵌入 <span class="internal-embed">pic.png</span> 的句子。</p>',
    );
    wrapAllReadingViews(() => new UnitIndex(units));

    const h2Span = root.querySelector<HTMLElement>('h2 > .va-sent');
    expect(h2Span?.dataset.va).toBe(units[0].id);

    const pSpans = Array.from(root.querySelectorAll<HTMLElement>('p > .va-sent'));
    expect(pSpans[0]?.dataset.va).toBe(units[1].id);
    expect(pSpans[1]?.dataset.va).toBe(units[2].id);

    const liSpan = root.querySelector<HTMLElement>('li > .va-sent');
    expect(liSpan?.dataset.va).toBe(units[3].id);

    // 脚注与嵌入保留在 DOM 原位，且整句正常命中 data-va
    expect(pSpans[2]?.dataset.va).toBe(units[4].id);
    expect(pSpans[2]?.querySelector('sup.footnote-ref')).not.toBeNull();
    expect(pSpans[2]?.querySelector('span.internal-embed')).not.toBeNull();
  });

  it('行号略偏（±2 行）时不在 section-fallback 提前短路，仍能找到并高亮目标句', async () => {
    const md = ['第一段。', '', '目标句。'].join('\n');
    const units = await buildUnits(md);
    const index = new UnitIndex(units);
    document.body.innerHTML =
      '<div class="markdown-preview-view">' +
      '<div id="sec0"><p>第一段。</p></div>' +
      '<div id="sec4"><p>目标句。</p></div>' +
      '</div>';
    const container = document.querySelector<HTMLElement>('.markdown-preview-view')!;
    const sec0 = document.getElementById('sec0')!;
    const sec4 = document.getElementById('sec4')!;
    wrapReadingViewContainer(container, () => index);

    const sections: PreviewSectionLike[] = [
      { el: sec0, lineStart: 0, lineEnd: 2, rendered: true },
      { el: sec4, lineStart: 4, lineEnd: 4, rendered: true },
    ];

    const hl = new NoteHighlighter();
    hl.setActive(units[1].id, {
      follow: true,
      occurrence: units[1].occurrence,
      line: 2, // 落在 sec0，但目标 span 实际在距离 2 行的 sec4
      targets: [{ container, getSections: () => sections }],
    });
    expect(sec4.querySelector('.va-sent.va-active')).not.toBeNull();
  });

  it('长文档虚拟滚动卸载靠前重复句时（occurrence 越界），按目标区块行距仍能高亮当前句', async () => {
    const md = ['总结。', '', '甲段。', '', '总结。', '', '乙段。', '', '总结。'].join('\n');
    const units = await buildUnits(md);
    const targetUnit = units[4]; // 第 3 次「总结。」(occurrence = 2, line = 8)
    expect(targetUnit.occurrence).toBe(2);
    const index = new UnitIndex(units);

    // 模拟前两处「总结。」已被虚拟滚动卸载，DOM 中仅剩第 8 行这一处（els.length = 1）
    document.body.innerHTML =
      '<div class="markdown-preview-view"><div id="sec8"><p>总结。</p></div></div>';
    const container = document.querySelector<HTMLElement>('.markdown-preview-view')!;
    const sec8 = document.getElementById('sec8')!;
    wrapReadingViewContainer(container, () => index);

    const sections: PreviewSectionLike[] = [{ el: sec8, lineStart: 6, lineEnd: 7, rendered: true }];
    const hl = new NoteHighlighter();
    hl.setActive(targetUnit.id, {
      follow: false,
      occurrence: targetUnit.occurrence,
      line: targetUnit.line,
      targets: [{ container, getSections: () => sections }],
    });
    expect(sec8.querySelector('.va-sent.va-active')).not.toBeNull();
  });

  it('后处理器包装出当前激活句所在的新渲染区块时，触发补同步高亮回调', async () => {
    vi.useFakeTimers();
    try {
      const units = await buildUnits('第一句。\n\n懒加载句。');
      const index = new UnitIndex(units);
      let registered: ((el: HTMLElement, ctx: MarkdownPostProcessorContext) => void) | null = null;
      const fakePlugin = {
        registerMarkdownPostProcessor: (
          cb: (el: HTMLElement, ctx: MarkdownPostProcessorContext) => void,
        ) => {
          registered = cb;
        },
      } as unknown as Plugin;

      const onActiveSpanMounted = vi.fn();
      registerAnnotationPostProcessor(
        fakePlugin,
        () => index,
        () => false,
        () => false,
        {
          getActiveId: () => units[1].id,
          onActiveSpanMounted,
        },
      );

      const p1 = document.createElement('p');
      p1.textContent = '第一句。';
      registered!(p1, {} as MarkdownPostProcessorContext);
      vi.runAllTimers();
      expect(onActiveSpanMounted).not.toHaveBeenCalled();

      const p2 = document.createElement('p');
      p2.textContent = '懒加载句。';
      registered!(p2, {} as MarkdownPostProcessorContext);
      vi.runAllTimers();
      expect(onActiveSpanMounted).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('行内数学公式（MathJax DOM 包装、高亮与点读）', () => {
  it('回归：含 $2^n$ 行内公式的句子正常生成 .va-sent、顺序播放可高亮且点读可定位', async () => {
    const md =
      '原本学界普遍认为，对于 3-SAT 这类问题，大概 $2^n$ 级别是指数上不可能突破的界限。';
    const units = await buildUnits(md);
    expect(units).toHaveLength(1);

    const root = render(
      '<p>原本学界普遍认为，对于 3-SAT 这类问题，大概 ' +
        '<span class="math math-inline is-loaded">' +
        '<mjx-container class="MathJax" jax="CHTML">' +
        '<mjx-math class="MJX-TEX" aria-hidden="true"><mjx-msup><mjx-mn></mjx-mn></mjx-msup></mjx-math>' +
        '<mjx-assistive-mml unselectable="on" display="inline"><math><msup><mn>2</mn><mi>n</mi></msup></math></mjx-assistive-mml>' +
        '</mjx-container></span>' +
        ' 级别是指数上不可能突破的界限。</p>',
    );
    wrapAllReadingViews(() => new UnitIndex(units));

    const span = root.querySelector<HTMLElement>('p > .va-sent');
    expect(span).not.toBeNull();
    expect(span?.dataset.va).toBe(units[0].id);
    // MathJax DOM 完整保留在 .va-sent 内部，不被拆散
    expect(span?.querySelector('span.math.math-inline mjx-container')).not.toBeNull();

    // 顺序播放高亮
    const hl = new NoteHighlighter();
    hl.setActive(units[0].id, { follow: false, line: units[0].line });
    expect(span?.classList.contains('va-active')).toBe(true);

    // 点读模式：点击公式内部子节点能沿 closest('.va-sent') 找回唯一单元
    const inner = span!.querySelector('mjx-math') as HTMLElement;
    const hitSpan = inner.closest('.va-sent') as HTMLElement;
    const spanText = effectiveText(hitSpan, true);
    expect(spanText).toBe(
      `原本学界普遍认为，对于 3-SAT 这类问题，大概 ${MATH_PLACEHOLDER} 级别是指数上不可能突破的界限。`,
    );
    const idx = locateUnit(units, { id: hitSpan.dataset.va, text: spanText });
    expect(idx).toBe(0);
  });

  it('MathJax 尚未异步加载完成（空 span.math）以及加粗/超 80 字含公式句均能精确对齐', async () => {
    const longPrefix = '前'.repeat(75);
    const md = [
      '加载前 **复杂度为 $O(2^n)$** 成立。',
      `${longPrefix}中 $O(2^n \\cdot \\text{poly}(n))$ 后半段继续延伸`,
    ].join('\n\n');
    const units = await buildUnits(md);
    expect(units).toHaveLength(3);

    const root = render(
      '<p>加载前 <strong>复杂度为 <span class="math math-inline"></span></strong> 成立。</p>' +
        `<p>${longPrefix}中 <span class="math math-inline is-loaded"><mjx-container></mjx-container></span> 后半段继续延伸</p>`,
    );
    wrapAllReadingViews(() => new UnitIndex(units));

    const spans = Array.from(root.querySelectorAll<HTMLElement>('.va-sent'));
    expect(spans.map((s) => s.dataset.va)).toEqual(units.map((u) => u.id));
    // 加粗与空 span.math 均原位保留
    expect(spans[0].querySelector('strong > span.math.math-inline')).not.toBeNull();
  });

  it('同骨架不同公式的两句话各自贴上精确 data-va，高亮与点读互不串句', async () => {
    const md = ['## 情况一', '', '当 $x = 1$ 时。', '', '## 情况二', '', '当 $x = 2$ 时。'].join(
      '\n',
    );
    const units = await buildUnits(md);
    const root = render(
      '<h2>情况一</h2>' +
        '<p>当 <span class="math math-inline is-loaded"><mjx-container><mjx-assistive-mml><math><mi>x</mi><mo>=</mo><mn>1</mn></math></mjx-assistive-mml></mjx-container></span> 时。</p>' +
        '<h2>情况二</h2>' +
        '<p>当 <span class="math math-inline is-loaded"><mjx-container><mjx-assistive-mml><math><mi>x</mi><mo>=</mo><mn>2</mn></math></mjx-assistive-mml></mjx-container></span> 时。</p>',
    );
    wrapAllReadingViews(() => new UnitIndex(units));

    const pSpans = Array.from(root.querySelectorAll<HTMLElement>('p > .va-sent'));
    expect(pSpans).toHaveLength(2);
    expect(pSpans[0].dataset.va).toBe(units[1].id);
    expect(pSpans[1].dataset.va).toBe(units[3].id);
    expect(pSpans[0].dataset.va).not.toBe(pSpans[1].dataset.va);
  });
});
