import { describe, expect, it } from 'vitest';
import {
  blockMatchScore,
  buildUnits,
  canonText,
  cleanInlineFormatting,
  cleanInlineMarkdown,
  isPhoneticInlineCode,
  isTableSeparator,
  locateUnit,
  MATH_PLACEHOLDER,
  neighborUnitTexts,
  normalizeMathFingerprint,
  splitLinesExact,
  splitParagraphExact,
  splitTableRow,
  stripFrontmatter,
  UnitIndex,
} from '../src/core/sentences';

describe('splitParagraphExact', () => {
  it('按中英文句界切分', () => {
    expect(splitParagraphExact('第一句。第二句！第三句？')).toEqual([
      '第一句。',
      '第二句！',
      '第三句？',
    ]);
  });

  it('分号也是句界', () => {
    expect(splitParagraphExact('其一；其二；其三；')).toEqual(['其一；', '其二；', '其三；']);
  });

  it('无句界标点的整段保留为一片', () => {
    expect(splitParagraphExact('没有标点的一段话')).toEqual(['没有标点的一段话']);
  });

  it('超长句子在逗号处二切，片段拼接等于原文', () => {
    const raw = '这是一个非常长的句子'.repeat(20);
    const pieces = splitParagraphExact(raw);
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.join('')).toBe(raw);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(81);
  });

  it('英文长句按 . 优先断句，不再触发 80 字硬切（回归：from 曾被切成 fr/om）', () => {
    const raw =
      'I am writing to complain about the Casio electronic dictionary which I bought from your online store last week. ';
    const pieces = splitParagraphExact(raw);
    expect(pieces).toEqual([
      'I am writing to complain about the Casio electronic dictionary which I bought from your online store last week.',
    ]);
    expect(pieces.join('')).toBe(raw.trimEnd());
  });

  it('硬切避让撇号单词（don\'t 不被拆开）', () => {
    const raw = 'a'.repeat(75) + " don't " + 'b'.repeat(30);
    const pieces = splitParagraphExact(raw);
    expect(pieces.join('')).toBe(raw);
    expect(pieces.some((p) => p.includes("don't"))).toBe(true);
  });

  it('前侧空格过早时向后找单词边界', () => {
    const raw = 'Hi ' + 'a'.repeat(85) + ' tail';
    const pieces = splitParagraphExact(raw);
    expect(pieces.join('')).toBe(raw);
    expect(pieces[0]).toBe('Hi ' + 'a'.repeat(85) + ' ');
    expect(pieces[1]).toBe('tail');
  });

  it('超长无空格串（URL）保持硬切且不丢字', () => {
    const raw = 'x'.repeat(200);
    const pieces = splitParagraphExact(raw);
    expect(pieces.join('')).toBe(raw);
    expect(pieces.length).toBe(3);
  });

  it('CJK 长句仍在 80 字硬切（单词避让不影响中文）', () => {
    const raw = '这是一个非常长的句子'.repeat(20);
    const pieces = splitParagraphExact(raw);
    expect(pieces.join('')).toBe(raw);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(80);
  });

  it('空白片段被丢弃，片段保留原文（前导空格由下游 trim）', () => {
    expect(splitParagraphExact('。 之后是空白。')).toEqual(['。', ' 之后是空白。']);
  });

  it('句界后紧跟直角引号「」时正确断句', () => {
    expect(splitParagraphExact('他说：「你好。」然后走了。')).toEqual([
      '他说：「你好。」',
      '然后走了。',
    ]);
  });
});

describe('splitLinesExact', () => {
  it('行尾 \\n 与行首缩进/空格不会导致 80 字切点与 buildUnits 偏移', async () => {
    const line80 = '甲'.repeat(80);
    const md = `${line80}\n第二行`;
    const units = await buildUnits(md);
    expect(units.map((u) => u.text)).toEqual([line80, '第二行']);

    const domText = `${line80}\n第二行`;
    const pieces = splitLinesExact(domText);
    expect(pieces.join('')).toBe(domText);
    expect(pieces.map((p) => p.trim())).toEqual([line80, '第二行']);

    // 任务列表项在 DOM 中跳过 <input> 后常带前导空格，且超 80 字时切点须与 buildUnits 完全对齐
    const longLine = '乙'.repeat(95);
    const taskUnits = await buildUnits(`- [x] ${longLine}`);
    const domTask = ` ${longLine}`;
    const taskPieces = splitLinesExact(domTask);
    expect(taskPieces.join('')).toBe(domTask);
    expect(taskPieces.map((p) => p.trim())).toEqual(taskUnits.map((u) => u.text));
  });
});

describe('splitParagraphExact 英文句点断句', () => {
  it('多个英文句子按 . ! ? 逐句切分', () => {
    expect(splitParagraphExact('First one. Second two! Third three? Fourth.')).toEqual([
      'First one.',
      ' Second two!',
      ' Third three?',
      ' Fourth.',
    ]);
  });

  it('中英混排：英文句子在 . 处断开，中文句界不受影响', () => {
    expect(splitParagraphExact('中文段落。English one. 中文二。')).toEqual([
      '中文段落。',
      'English one.',
      ' 中文二。',
    ]);
  });

  it('缩写/小数点/版本号/词内点不拆句', () => {
    const raw = 'Dr. Smith met Mr. Lee at 3.14 p.m. They left.';
    expect(splitParagraphExact(raw)).toEqual(['Dr. Smith met Mr. Lee at 3.14 p.m. They left.']);
  });

  it('域名/URL 中的点不拆句（词内点后非空白）', () => {
    expect(splitParagraphExact('See example.com and https://a.b/c now. Bye.')).toEqual([
      'See example.com and https://a.b/c now.',
      ' Bye.',
    ]);
  });

  it('右引号/右括号紧随句点一起归入前片', () => {
    expect(splitParagraphExact('He said "stop." Then he left.')).toEqual([
      'He said "stop."',
      ' Then he left.',
    ]);
    expect(splitParagraphExact('"Really!" she asked. "Why?"')).toEqual([
      '"Really!"',
      ' she asked.',
      ' "Why?"',
    ]);
  });

  it('省略号结尾算句界', () => {
    expect(splitParagraphExact('He paused... Then spoke.')).toEqual(['He paused...', ' Then spoke.']);
  });

  it('撇号单词（don\'t）后的句点正常拆句', () => {
    expect(splitParagraphExact("I don't know. She left.")).toEqual(["I don't know.", ' She left.']);
  });

  it('单字母缩写（J. / i.e. 后半）后的句点不拆句', () => {
    expect(splitParagraphExact('J. R. R. Tolkien wrote it. The end.')).toEqual([
      'J. R. R. Tolkien wrote it.',
      ' The end.',
    ]);
  });

  it('超长英文段落仍按 . 切分，无句界的余下部分才走 80 字兜底', () => {
    const s1 = 'a'.repeat(90);
    const pieces = splitParagraphExact(`${s1}. ${'b'.repeat(90)}`);
    expect(pieces).toEqual([`${s1}.`, ` ${'b'.repeat(79)}`, 'b'.repeat(11)]);
  });
});

describe('cleanInlineMarkdown', () => {
  it('剥 wikilink（带别名用别名）', () => {
    expect(cleanInlineMarkdown('看[[目标]]和[[目标|别名]]')).toBe('看目标和别名');
  });

  it('剥 markdown 链接/加粗/斜体', () => {
    expect(cleanInlineMarkdown('[文字](http://x)**粗***斜*')).toBe('文字粗斜');
  });

  it('剥列表前缀（不误伤中文顿号编号与加粗/行内代码开头的数字）', () => {
    expect(cleanInlineMarkdown('- 项目一')).toBe('项目一');
    expect(cleanInlineMarkdown('12. 项目十二')).toBe('项目十二');
    expect(cleanInlineMarkdown('1、 第一点')).toBe('1、 第一点');
    expect(cleanInlineMarkdown('1、第一点')).toBe('1、第一点');
    expect(cleanInlineMarkdown('**1.** 重点')).toBe('1. 重点');
    expect(cleanInlineMarkdown('`1.` 重点')).toBe('1. 重点');
  });

  it('行内代码：普通数字/单词默认保留，音标默认跳过', () => {
    expect(isPhoneticInlineCode('[ˌkɒnɪˈveɪʃn]')).toBe(true);
    expect(isPhoneticInlineCode('/ˈkʌstəmə(r)/')).toBe(true);
    expect(isPhoneticInlineCode('英 [ˈkʌstəmə(r)] 美 [ˈkʌstəmər]')).toBe(true);
    expect(isPhoneticInlineCode('404')).toBe(false);
    expect(isPhoneticInlineCode('API')).toBe(false);
    expect(isPhoneticInlineCode('[1, 2]')).toBe(false);
    expect(isPhoneticInlineCode('/api/voices')).toBe(false);

    expect(cleanInlineMarkdown('错误码 `404` 与 `API` 接口')).toBe('错误码 404 与 API 接口');
    expect(cleanInlineMarkdown('conversation `[ˌkɒnɪˈveɪʃn]`')).toBe('conversation ');
    expect(cleanInlineMarkdown('conversation `[ˌkɒnɪˈveɪʃn]`', true)).toBe(
      'conversation [ˌkɒnɪˈveɪʃn]',
    );
  });

  it('剥嵌入与图片语法，不误伤普通感叹号文本', () => {
    expect(cleanInlineFormatting('看这里 ![[pic.png]] 和 ![logo](a.png) 结束')).toBe(
      '看这里  和  结束',
    );
    expect(cleanInlineFormatting('!Important 注意')).toBe('!Important 注意');
  });

  it('剥高亮/删除线/下划线粗斜体/注释与转义，同时保护行内代码与 snake_case', () => {
    expect(cleanInlineFormatting('==高亮== 和 ~~删除~~ 和 __粗体__ 和 _斜体_')).toBe(
      '高亮 和 删除 和 粗体 和 斜体',
    );
    expect(cleanInlineFormatting('前置 %%隐藏注释%% 后置')).toBe('前置  后置');
    expect(cleanInlineFormatting('保留 foo_bar_baz 与 a == b == c')).toBe(
      '保留 foo_bar_baz 与 a == b == c',
    );
    expect(cleanInlineFormatting('代码 `a == b == c` 与 `foo_bar_baz` 与 `a * b * c`')).toBe(
      '代码 a == b == c 与 foo_bar_baz 与 a * b * c',
    );
    expect(cleanInlineFormatting('转义 \\*不斜体\\* 与 1\\. 标题')).toBe(
      '转义 *不斜体* 与 1. 标题',
    );
  });

  it('任务列表项连勾选框语法一起剥（渲染后的 checkbox 不含文本）', () => {
    expect(cleanInlineMarkdown('- [ ] 待办一')).toBe('待办一');
    expect(cleanInlineMarkdown('- [x] 已完成')).toBe('已完成');
    expect(cleanInlineMarkdown('- [/] 进行中')).toBe('进行中');
    expect(cleanInlineMarkdown('1. [ ] 有序待办')).toBe('有序待办');
    expect(cleanInlineMarkdown('1) 括号有序项')).toBe('括号有序项');
    // 无列表前缀的普通段落保持原样，仍能与渲染文本对齐
    expect(cleanInlineMarkdown('[ ] 不是任务列表')).toBe('[ ] 不是任务列表');
  });

  it('兼容双反引号代码、行内 HTML/实体、自动链接、嵌套粗斜体、块 ID、脚注与锚点双链', () => {
    expect(cleanInlineFormatting('双反引号 ``a `b` c`` 与 `` `x` `` 保留')).toBe(
      '双反引号 a `b` c 与 `x` 保留',
    );
    expect(
      cleanInlineFormatting('带 <u>下划线</u> 和 <span style="color:red">红字</span><!-- 隐藏 -->'),
    ).toBe('带 下划线 和 红字');
    // 不误伤泛型与大小于号
    expect(cleanInlineFormatting('泛型 Array<string> 且 1 < 2 > 0')).toBe(
      '泛型 Array<string> 且 1 < 2 > 0',
    );
    expect(cleanInlineFormatting('实体 A&nbsp;&amp;&nbsp;B &lt;C&gt; &mdash; &#39;ok&#39;')).toBe(
      "实体 A & B <C> — 'ok'",
    );
    // 行内代码中的实体保持字面值（与 CommonMark 一致）
    expect(cleanInlineFormatting('代码 `&lt;div&gt;` 保持原样')).toBe('代码 &lt;div&gt; 保持原样');
    expect(cleanInlineFormatting('访问 <https://example.com/a_b_c> 查看')).toBe(
      '访问 https://example.com/a_b_c 查看',
    );
    expect(cleanInlineFormatting('看 [[笔记#标题]] 和 [[#本页节]]')).toBe(
      '看 笔记 > 标题 和 本页节',
    );
    expect(cleanInlineFormatting('参考 [维基](https://en.wikipedia.org/wiki/Foo_(bar)) 说明')).toBe(
      '参考 维基 说明',
    );
    expect(cleanInlineFormatting('**粗体含 *斜体* 内容** 与 2 * 3 * 4')).toBe(
      '粗体含 斜体 内容 与 2 * 3 * 4',
    );
    expect(cleanInlineMarkdown('正文内容[^1]。 ^block-123')).toBe('正文内容。');
    expect(cleanInlineMarkdown('[^1]: 脚注说明内容')).toBe('脚注说明内容');
    expect(cleanInlineFormatting('行尾硬换行\\')).toBe('行尾硬换行');
    expect(cleanInlineFormatting('行尾字面反斜杠\\\\')).toBe('行尾字面反斜杠\\');
  });
});

describe('canonText', () => {
  it('弯引号/省略号归一，直引号内容不变', () => {
    expect(canonText('“引号”和…')).toBe('"引号"和...');
    expect(canonText('普通')).toBe('普通');
  });
});

describe('stripFrontmatter', () => {
  it('去掉 frontmatter', () => {
    expect(stripFrontmatter('---\ntitle: x\n---\n正文')).toBe('正文');
  });
});

describe('buildUnits', () => {
  it('标题与正文都成为单元，跳过表格/代码/嵌入；引用剥前缀成为单元', async () => {
    const md = [
      '---',
      'k: v',
      '---',
      '# 标题一',
      '',
      '第一句。第二句。',
      '',
      '| a | b |',
      '| - | - |',
      '',
      '> 引用行',
      '',
      '```',
      'code',
      '```',
      '',
      '![[_embed]]',
      '',
      '- 列表项一句。',
    ].join('\n');
    const units = await buildUnits(md);
    const texts = units.map((u) => u.text);
    expect(texts).toEqual(['标题一', '第一句。', '第二句。', '引用行', '列表项一句。']);
    expect(units[0].kind).toBe('heading');
    expect(units[1].kind).toBe('text');
    expect(units[1].heading).toBe('标题一');
    // line 为原始文档 0-based 行号（计入 3 行 frontmatter）
    expect(units.map((u) => u.line)).toEqual([3, 5, 5, 10, 18]);
  });

  it('引用：嵌套、callout 标记、引用内列表/标题', async () => {
    const md = [
      '> 普通引用句。',
      '>> 嵌套引用句。',
      '> [!warning]',
      '> [!tip] 自定义标题',
      '> - 引用内列表项。',
      '> ## 引用内标题',
      '> 正文跟随。',
      '> ![[quote_embed]]',
      '> | a | b |',
    ].join('\n');
    const texts = (await buildUnits(md)).map((u) => u.text);
    expect(texts).toEqual([
      '普通引用句。',
      '嵌套引用句。',
      '自定义标题',
      '引用内列表项。',
      '引用内标题',
      '正文跟随。',
    ]);
  });

  it('引用内的代码围栏整块跳过（围栏线带 > 前缀）', async () => {
    const md = ['> ```', '> code inside quote', '> ```', '> 围栏后的引用句。'].join('\n');
    const texts = (await buildUnits(md)).map((u) => u.text);
    expect(texts).toEqual(['围栏后的引用句。']);
  });

  it('句子 id 稳定且随文本变化', async () => {
    const a = await buildUnits('同样一句。');
    const b = await buildUnits('同样一句。');
    const c = await buildUnits('改过一句。');
    expect(a[0].id).toBe(b[0].id);
    expect(a[0].id).not.toBe(c[0].id);
  });

  it('排版差异（弯引号）不影响 id', async () => {
    const a = await buildUnits('他说“你好”。');
    const b = await buildUnits('他说"你好"。');
    expect(a[0].id).toBe(b[0].id);
  });

  it('重复文本：同 id 不同 occurrence（按文档顺序 0 起）', async () => {
    // 空行分隔 = 独立段落；连续行会被合并成同一段落（与渲染器一致）
    const md = ['朗读', '', '别的一句。', '', '朗读'].join('\n');
    const units = await buildUnits(md);
    expect(units.map((u) => u.text)).toEqual(['朗读', '别的一句。', '朗读']);
    expect(units[0].id).toBe(units[2].id);
    expect(units.map((u) => u.occurrence)).toEqual([0, 0, 1]);
  });

  it('按行切句：软换行的每行都是独立单元（与标注侧 splitLinesExact 对齐）', async () => {
    // 真实场景：引用内连续 > 行渲染成一个 <p>，解析按行切句，标注把 \n 也当切分点 → 两侧一致
    const md = [
      '> Dear Jack:',
      '> I would like to convey my thanks. Your generous help made it better.',
      '> Sincerely Yours,',
    ].join('\n');
    const texts = (await buildUnits(md)).map((u) => u.text);
    expect(texts).toEqual([
      'Dear Jack:',
      'I would like to convey my thanks.',
      'Your generous help made it better.',
      'Sincerely Yours,',
    ]);
  });

  it('普通行内数字/单词、中文编号、!开头正文与带格式标题都不丢字', async () => {
    const md = [
      '## 1. 关于 **HTTP** 与 `404`',
      '',
      '错误码 `404` 表示 `Not Found`。',
      '1、 第一点说明。',
      '!Important 提醒。',
      '![alt](img.png)',
    ].join('\n');
    const texts = (await buildUnits(md)).map((u) => u.text);
    expect(texts).toEqual([
      '1. 关于 HTTP 与 404',
      '错误码 404 表示 Not Found。',
      '1、 第一点说明。',
      '!',
      'Important 提醒。',
    ]);
  });

  it('词表：每行一个单词即一句；行内代码（注音）默认不朗读，阅读代码开启时保留', async () => {
    const md = [
      '## 词汇总表',
      '',
      'conversation `[ˌkɒnɪˈveɪʃn]`',
      'customer `[ˈkʌstəmə(r)]`',
      'abandon',
      'ability',
    ].join('\n');
    // 默认：阅读代码关闭 → 注音整段剔除
    const off = (await buildUnits(md)).map((u) => u.text);
    expect(off).toEqual(['词汇总表', 'conversation', 'customer', 'abandon', 'ability']);
    // 阅读代码开启 → 保留代码内容（仅去反引号）
    const on = (await buildUnits(md, { code: true })).map((u) => u.text);
    expect(on).toEqual([
      '词汇总表',
      'conversation [ˌkɒnɪˈveɪʃn]',
      'customer [ˈkʌstəmə(r)]',
      'abandon',
      'ability',
    ]);
  });

  it('列表项每项一句；续行自成一单元；主题分隔线不产生单元', async () => {
    const md = ['- 第一项。', '- 第二项', '  续行内容。', '', '---', '', '正文。'].join('\n');
    const texts = (await buildUnits(md)).map((u) => u.text);
    expect(texts).toEqual(['第一项。', '第二项', '续行内容。', '正文。']);
  });

  it('阅读代码开启：代码行按行成单元（原文不清洗）；关闭时跳过', async () => {
    const md = ['前文。', '```js', 'const a = 1;', '', '// 注释', '```', '后文。'].join('\n');
    const off = (await buildUnits(md)).map((u) => u.text);
    expect(off).toEqual(['前文。', '后文。']);
    const on = (await buildUnits(md, { code: true })).map((u) => u.text);
    expect(on).toEqual(['前文。', 'const a = 1;', '// 注释', '后文。']);
    // 代码行不按标点断句、不清洗 markdown
    const raw = await buildUnits('```\n**bold** a; b\n```', { code: true });
    expect(raw.map((u) => u.text)).toEqual(['**bold** a; b']);
  });

  it('阅读表格开启：逐格切句、跳过分隔行；关闭时跳过', async () => {
    const md = [
      '前文。',
      '',
      '| 考点 | 策略 |',
      '| --- | :---: |',
      '| 概念题 | 靠背 |',
      '| SQL | 手写练习；不出错 |',
      '',
      '后文。',
    ].join('\n');
    const off = (await buildUnits(md)).map((u) => u.text);
    expect(off).toEqual(['前文。', '后文。']);
    const on = (await buildUnits(md, { tables: true })).map((u) => u.text);
    expect(on).toEqual([
      '前文。',
      '考点',
      '策略',
      '概念题',
      '靠背',
      'SQL',
      '手写练习；',
      '不出错',
      '后文。',
    ]);
  });

  it('表格：转义竖线不分格；空单元格不产生单元', async () => {
    const md = ['| a \\| b |  | c |', '| - | - | - |'].join('\n');
    const units = await buildUnits(md, { tables: true });
    expect(units.map((u) => u.text)).toEqual(['a | b', 'c']);
  });

  it('代码与表格可同时开启，occurrence 跨内容统一计数', async () => {
    const md = ['朗读', '| 朗读 | x |', '| - | - |', '```', '朗读', '```'].join('\n');
    const units = await buildUnits(md, { code: true, tables: true });
    expect(units.map((u) => u.text)).toEqual(['朗读', '朗读', 'x', '朗读']);
    expect(units.map((u) => u.occurrence)).toEqual([0, 1, 0, 2]);
    expect(new Set(units.filter((u) => u.text === '朗读').map((u) => u.id)).size).toBe(1);
  });

  it('splitTableRow / isTableSeparator', () => {
    expect(splitTableRow('| a | b |')).toEqual(['a', 'b']);
    expect(splitTableRow('a\\|b | c')).toEqual(['a|b', 'c']);
    expect(isTableSeparator(['---', ':--:', '-'])).toBe(true);
    expect(isTableSeparator(['---', 'x'])).toBe(false);
    expect(isTableSeparator([])).toBe(false);
  });
});

describe('UnitIndex', () => {
  it('按文本（含排版差异与空白/不间断空格差异）查回单元', async () => {
    const units = await buildUnits('他说“你好”。再见！\n\n前置  后置。');
    const index = new UnitIndex(units);
    expect(index.findByText('他说"你好"。')?.id).toBe(units[0].id);
    expect(index.findByText('前置\u00a0后置。')?.id).toBe(units[2].id);
    expect(index.findByText('前置 后置。')?.id).toBe(units[2].id);
    expect(index.findByText('不存在')).toBeUndefined();
  });

  it('行内 <br> 按换行拆成多句，标题块 ID 正确剥除', async () => {
    const units = await buildUnits('## 标题一 ^h-1\n\n第一行<br>第二行');
    expect(units.map((u) => u.text)).toEqual(['标题一', '第一行', '第二行']);
  });
});

describe('locateUnit 重复句上下文定位', () => {
  // 模拟真实笔记结构：多年份章节，(前块,后块) boilerplate 完全相同，
  // 只有更深的窗口（各年不同的 Directions 原文）才能区分
  const md = [
    '## 2015年',
    '',
    '### Part A',
    '',
    '**题目要求**',
    '',
    '> Directions: Suppose you are asked to write about city traffic in 2015.',
    '> Do not write the address.',
    '',
    '**网上优秀作文**（本轮未检索到高质量网上范文，仅提供参考作文）',
    '',
    '**参考作文**',
    '',
    '> Dear Sir or Madam, 2015 版正文。',
    '',
    '## 2019年',
    '',
    '### Part A',
    '',
    '**题目要求**',
    '',
    '> Directions: Suppose you are asked to write about city traffic in 2019.',
    '> Do not write your address.',
    '',
    '**网上优秀作文**（本轮未检索到高质量网上范文，仅提供参考作文）',
    '',
    '**参考作文**',
    '',
    '> Dear Sir or Madam, 2019 版正文。',
  ].join('\n');

  const ctxFor = async (which: 0 | 1) => {
    const units = await buildUnits(md);
    const dups = units.map((u, i) => ({ u, i })).filter((x) => x.u.text === '参考作文');
    expect(dups.length).toBe(2);
    const i = dups[which].i;
    return { units, i, dups };
  };

  it('上下文唯一时精确定位（含相同 (前,后) boilerplate 的平局）', async () => {
    const { units, i } = await ctxFor(1);
    // 2019 那处的 DOM 兄弟块（渲染后文本）
    const idx = locateUnit(
      units,
      {
        text: '参考作文',
        prevBlocks: [
          '网上优秀作文（本轮未检索到高质量网上范文，仅提供参考作文）',
          'Directions: Suppose you are asked to write about city traffic in 2019. Do not write your address.',
        ],
        nextBlocks: ['Dear Sir or Madam, 2019 版正文。'],
      },
      -1,
    );
    expect(idx).toBe(i);
  });

  it('hint 错误时上下文仍然自愈（旧 bug：occ 错导致跳到第一处）', async () => {
    const { units, i, dups } = await ctxFor(1);
    const idx = locateUnit(
      units,
      {
        text: '参考作文',
        prevBlocks: [
          '网上优秀作文（本轮未检索到高质量网上范文，仅提供参考作文）',
          'Directions: Suppose you are asked to write about city traffic in 2019. Do not write your address.',
        ],
        nextBlocks: ['Dear Sir or Madam, 2019 版正文。'],
      },
      dups[0].i, // 错误的 hint（指向 2015 那处）
    );
    expect(idx).toBe(i);
  });

  it('2015 那处同样能精确定位', async () => {
    const { units, i } = await ctxFor(0);
    const idx = locateUnit(
      units,
      {
        text: '参考作文',
        prevBlocks: [
          '网上优秀作文（本轮未检索到高质量网上范文，仅提供参考作文）',
          'Directions: Suppose you are asked to write about city traffic in 2015. Do not write the address.',
        ],
        nextBlocks: ['Dear Sir or Madam, 2015 版正文。'],
      },
      -1,
    );
    expect(idx).toBe(i);
  });

  it('无上下文时返回第一个候选；文本不匹配返回 -1', async () => {
    const { units, dups } = await ctxFor(0);
    expect(locateUnit(units, { text: '参考作文' })).toBe(dups[0].i);
    expect(locateUnit(units, { text: '不存在的句子' })).toBe(-1);
    expect(locateUnit(units, { text: '' })).toBe(-1);
  });

  it('定位处的下一句即该处正文（修复自动连跳的错误目标）', async () => {
    const { units, i } = await ctxFor(1);
    const idx = locateUnit(
      units,
      {
        text: '参考作文',
        prevBlocks: ['网上优秀作文（本轮未检索到高质量网上范文，仅提供参考作文）'],
        nextBlocks: ['Dear Sir or Madam, 2019 版正文。'],
      },
      -1,
    );
    expect(units[idx + 1].text).toBe('Dear Sir or Madam, 2019 版正文。');
    expect(idx).toBe(i);
  });
});

describe('blockMatchScore / neighborUnitTexts', () => {
  it('近邻强匹配 +3，更深窗口包含匹配 +1', () => {
    // 前块以期望前单元结尾；后块以期望后单元开头
    const prev = ['前块文本 以前一单元结尾', '更早的块 包含 独特句子甲'];
    const next = ['以后一单元开头 后块文本', '更晚的块 包含 独特句子乙'];
    const s = blockMatchScore(prev, next, ['以前一单元结尾', '独特句子甲'], ['以后一单元开头', '独特句子乙']);
    expect(s).toBe(3 + 3 + 1 + 1);
  });

  it('深浅匹配按强度计分（近邻结尾/开头 +3，远处包含 +1）', () => {
    // 只有近邻匹配：3 + 3
    expect(
      blockMatchScore(['甲 以前一结尾'], ['以后一开头 乙'], ['以前一结尾'], ['以后一开头']),
    ).toBe(6);
    // 近邻不匹配，但第 2 个期望单元（≥4 字）出现在块文本中（远处包含）→ +1
    expect(
      blockMatchScore(
        ['无关前缀 独特句子甲乙 无关后缀'],
        ['无关后缀'],
        ['近期望不匹配', '独特句子甲乙'],
      ),
    ).toBe(1);
    // 过短的期望文本不参与远处匹配（防误匹配）
    expect(blockMatchScore(['块含 短句'], ['无关'], ['不匹配', '短句'])).toBe(0);
  });

  it('块与期望完全不符时得 0', () => {
    expect(blockMatchScore(['甲'], ['乙'], ['丙'], ['丁'])).toBe(0);
  });

  it('neighborUnitTexts 取前后各若干个单元（由近到远）', async () => {
    const units = await buildUnits('第一句。第二句。第三句。');
    const nb = neighborUnitTexts(units, 1);
    expect(nb.prev).toEqual(['第一句。']);
    expect(nb.next).toEqual(['第三句。']);
  });
});

describe('行内与块级数学公式（LaTeX / MathJax 对齐）', () => {
  it('行内公式保留原朗读文本并生成占位 matchText，不被 * / _ / \\ / ! / ; 破坏或误断句', async () => {
    const md = [
      '原本学界普遍认为，对于 3-SAT 这类问题，大概 $2^n$ 级别是指数上不可能突破的界限。',
      '当 $n! > 2^n$ 且 $P(x; y) = \\{a_1 * b_1\\}$ 时，成立。下一句。',
      '## 关于 $O(2^n)$ 复杂度的讨论',
    ].join('\n');
    const units = await buildUnits(md);
    expect(units.map((u) => u.text)).toEqual([
      '原本学界普遍认为，对于 3-SAT 这类问题，大概 $2^n$ 级别是指数上不可能突破的界限。',
      '当 $n! > 2^n$ 且 $P(x; y) = \\{a_1 * b_1\\}$ 时，成立。',
      '下一句。',
      '关于 $O(2^n)$ 复杂度的讨论',
    ]);
    expect(units[0].matchText).toBe(
      `原本学界普遍认为，对于 3-SAT 这类问题，大概 ${MATH_PLACEHOLDER} 级别是指数上不可能突破的界限。`,
    );
    expect(units[0].mathTokens).toEqual(['2^n']);
    expect(units[1].matchText).toBe(`当 ${MATH_PLACEHOLDER} 且 ${MATH_PLACEHOLDER} 时，成立。`);
    expect(units[3].matchText).toBe(`关于 ${MATH_PLACEHOLDER} 复杂度的讨论`);
  });

  it('货币美元符号与转义 \\$ 不误判为公式，行内代码中的 $2^n$ 不误判为公式', async () => {
    const md = [
      '价格在 $5 到 $10 美元之间，区间 $10-$20。',
      '转义 \\$2^n\\$ 与代码 `$2^n$` 都不是公式，只有 $2^n$ 是公式。',
      '公式内含转义 $a + \\$5$ 仍正常识别。',
    ].join('\n');
    const units = await buildUnits(md);
    expect(units[0].text).toBe('价格在 $5 到 $10 美元之间，区间 $10-$20。');
    expect(units[0].matchText).toBeUndefined();
    expect(units[1].text).toBe('转义 $2^n$ 与代码 $2^n$ 都不是公式，只有 $2^n$ 是公式。');
    expect(units[1].matchText).toBe(
      `转义 $2^n$ 与代码 $2^n$ 都不是公式，只有 ${MATH_PLACEHOLDER} 是公式。`,
    );
    expect(units[2].text).toBe('公式内含转义 $a + \\$5$ 仍正常识别。');
    expect(units[2].matchText).toBe(`公式内含转义 ${MATH_PLACEHOLDER} 仍正常识别。`);
  });

  it('跳过独立块级公式 $$...$$（含多行与引用内），未闭合孤立 $$ 不吞后续正文', async () => {
    const md = [
      '前一句。',
      '',
      '$$',
      'E = mc^2',
      '$$',
      '',
      '$$a^2 + b^2 = c^2$$',
      '',
      '> $$',
      '> x = 1',
      '> $$',
      '',
      '行内 $$2^n$$ 仍保留。',
      '',
      '$$',
      '未闭合后的正文仍保留。',
    ].join('\n');
    const units = await buildUnits(md);
    expect(units.map((u) => u.text)).toEqual([
      '前一句。',
      '行内 $$2^n$$ 仍保留。',
      '$$',
      '未闭合后的正文仍保留。',
    ]);
    expect(units[1].matchText).toBe(`行内 ${MATH_PLACEHOLDER} 仍保留。`);
  });

  it('UnitIndex 与 locateUnit 支持含公式句与同骨架不同公式消歧', async () => {
    const md = ['## 情况一', '当 $x = 1$ 时。', '', '## 情况二', '当 $x = 2$ 时。'].join('\n');
    const units = await buildUnits(md);
    const index = new UnitIndex(units);
    const skeleton = `当 ${MATH_PLACEHOLDER} 时。`;
    expect(index.hasMultipleIds(skeleton)).toBe(true);
    expect(index.findBestMatch(skeleton, { mathTexts: ['x=1'] })?.id).toBe(units[1].id);
    expect(index.findBestMatch(skeleton, { mathTexts: ['x=2'] })?.id).toBe(units[3].id);
    // 无 MathML 文本时靠上下文也能区分
    expect(index.findBestMatch(skeleton, { prevBlocks: ['情况二'] })?.id).toBe(units[3].id);
    expect(normalizeMathFingerprint('\\alpha > 0')).toBe('α>0');

    // 点读定位：传入 id 与占位符文本均可准确命中
    expect(locateUnit(units, { id: units[3].id, text: skeleton })).toBe(3);
    expect(locateUnit(units, { text: skeleton, prevBlocks: ['情况二'] })).toBe(3);
  });
});
