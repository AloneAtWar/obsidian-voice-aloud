import { sha256Hex } from '../util/hash';

export interface ReadingUnit {
  /** 句子身份 = hash(规范句文本)。原文改动 → 文本变 → id 变 → 点击定位/缓存/续播精确对齐 */
  id: string;
  /** 同 id（重复文本）在文档中的第几个出现（0 起，按文档顺序）：高亮/点击/续播据此锁定具体某一句 */
  occurrence: number;
  /** 该句在原始 Markdown 文档中的 0-based 行号（含 frontmatter 偏移），用于虚拟滚动与编辑视图定位 */
  line?: number;
  text: string;
  kind: 'heading' | 'text';
  heading: string | null;
  level: number;
}

/** buildUnits 的内容开关：代码块与表格默认跳过（保持既有行为）。 */
export interface BuildUnitsOptions {
  /** 朗读围栏代码块（一行一个单元，原文不清洗） */
  code?: boolean;
  /** 朗读表格（每个单元格按段落切句） */
  tables?: boolean;
}

/** 句子文本的规范形式：抹平渲染引入的排版字符差异（弯引号/省略号）。 */
export function canonText(text: string): string {
  return text
    .replace(/[“”„「」]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/…/g, '...');
}

/** 去掉 frontmatter。 */
export function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

/** 拉丁单词字符：字母、数字、撇号（直/弯）。切点两侧都是单词字符即意味着单词会被切断。 */
const LATIN_WORD_CHAR = /[A-Za-z0-9'’]/;

/**
 * 把 80 字硬切点从拉丁单词内部挪到最近的单词边界，避免 from 被切成 fr/om：
 * - 优先向前找空格（且不留下过短碎片）；找不到再向后找；
 * - 两者都没有（超长无空格串，如 URL）时保持原切点——那种场景只能断。
 * 中日韩字符不受影响：CJK 任意两点间断行都是正常排版。
 */
function wordSafeCut(buf: string, cut: number): number {
  if (cut <= 0 || cut >= buf.length) return cut;
  if (!LATIN_WORD_CHAR.test(buf[cut - 1]) || !LATIN_WORD_CHAR.test(buf[cut])) return cut;
  const prevSpace = buf.lastIndexOf(' ', cut - 1);
  if (prevSpace > 30) return prevSpace + 1;
  const nextSpace = buf.indexOf(' ', cut);
  if (nextSpace !== -1 && nextSpace <= 120) return nextSpace + 1;
  return cut;
}

/** 常见英文缩写（小写）：这些词后的句点不当句界，避免 Mr./e.g./Fig. 被误切 */
const EN_ABBREVIATIONS = new Set([
  // 称谓与头衔
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sir', 'rev', 'hon', 'pres', 'gov', 'sen', 'rep',
  'jr', 'sr', 'st', 'capt', 'col', 'lt', 'sgt', 'gen',
  // 学术与文献
  'eg', 'ie', 'etc', 'cf', 'al', 'vs', 'fig', 'figs', 'eq', 'eqs', 'ref', 'refs',
  'vol', 'vols', 'no', 'nos', 'pp', 'ch', 'sec', 'approx', 'dept', 'univ',
  'inc', 'ltd', 'co', 'corp',
  // 星期与月份
  'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'thurs', 'fri', 'sat', 'sun',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  // 常用度量
  'min', 'max', 'avg', 'sq', 'ft', 'lb', 'lbs', 'oz', 'km', 'cm', 'mm', 'kg',
  'phd', 'md', 'ba', 'bs', 'ma',
]);

/** 句界标点后可跟随的右引号/右括号：切分时一并归入前一片，避免 '"' 孤零到下片 */
const EN_CLOSERS = /[)\]}"'’”»「」]/;

/**
 * 判断 text[i] 处的 '.' 是否为英文句界：
 * - 后须跟空白、结尾或右引号/右括号（排除 3.14、example.com、e.g, 等词内点）；
 * - 省略号结尾（...）算句界；
 * - 前词为单字母（J.、i.e. 的后半）或常见缩写时不算。
 * 非字母字符（右引号/括号）先剥掉再取前词，"stop."、don't. 才能正确断句。
 */
function isEnSentenceEnd(text: string, i: number): boolean {
  const next = text[i + 1];
  if (next !== undefined && !/[\s)\]}"'’”»「」]/.test(next)) return false;
  if (text.slice(i - 2, i) === '..') return true;
  const prefix = text.slice(0, i).replace(/[^A-Za-z]+$/, '');
  const word = /([A-Za-z]+(?:['’][A-Za-z]+)*)$/.exec(prefix)?.[1] ?? '';
  if (word.length <= 1) return false;
  return !EN_ABBREVIATIONS.has(word.toLowerCase());
}

/**
 * 精确切分段落文本为句子片段（片段拼接 == 原文，不做任何清洗）。
 * 正文标注与 TTS 断句共用此函数，保证两侧句子一致。
 * 句界：。！？!?；; 与英文句点 .（缩写/小数点/省略号/词内点不拆）；
 * 超长（>80字）在逗号处二切；无逗号可切的硬切避让拉丁单词边界。
 */
export function splitParagraphExact(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  const push = () => {
    if (buf.trim()) {
      out.push(buf);
    }
    buf = '';
  };
  // 英文句点优先断句：buf 内从左到右找安全句点切开（含紧随的右引号/括号），
  // 剩下的无句界长文才交给 80 字兜底——英文按句子切，不按定长切
  const flushEnglish = () => {
    for (;;) {
      let i = buf.indexOf('.');
      while (i !== -1 && !isEnSentenceEnd(buf, i)) i = buf.indexOf('.', i + 1);
      if (i === -1) return;
      let end = i + 1;
      while (end < buf.length && EN_CLOSERS.test(buf[end])) end++;
      out.push(buf.slice(0, end));
      buf = buf.slice(end);
    }
  };
  // 不用 lookbehind（iOS < 16.4 的 Safari 不支持），用逐段匹配得到同样的切分；
  // 句界标点后允许跟随右引号/右括号（"stop!" 整体归前一片）
  for (const m of text.matchAll(
    /[^。！？!?；;]*[。！？!?；;][)\]}"'’”»「」]*|[^。！？!?；;]+/g,
  )) {
    const seg = m[0];
    buf += seg;
    flushEnglish();
    if (/[。！？!?；;][)\]}"'’”»「」]*\s*$/.test(seg)) {
      push();
      continue;
    }
    while (buf.length > 80) {
      const m = buf.slice(0, 80).lastIndexOf('，');
      const cut = wordSafeCut(buf, m > 30 ? m + 1 : 80);
      out.push(buf.slice(0, cut));
      buf = buf.slice(cut);
    }
  }
  push();
  return out;
}

/**
 * 按「软换行 + 句界标点」精确切分（片段拼接 == 原文）。
 * 渲染后的段落文本里，源码连续行以 \n 分隔（软换行）；解析侧按行先 trim 再切句，
 * 标注侧必须同样先剥每行首尾空白与 \n 后再调 splitParagraphExact，再把首尾空白与 \n
 * 拼回首尾片段——否则行尾 \n 或任务列表/缩进前导空格会让 80 字切分点偏移 1~2 字符，
 * 导致两侧句子失配无高亮。
 */
export function splitLinesExact(text: string): string[] {
  const out: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nl = i === lines.length - 1 ? '' : '\n';
    const seg = line + nl;
    const trimmed = line.trim();
    if (!trimmed) {
      if (seg) out.push(seg);
      continue;
    }
    const leadLen = line.length - line.trimStart().length;
    const lead = line.slice(0, leadLen);
    const trail = line.slice(leadLen + trimmed.length) + nl;
    const pieces = splitParagraphExact(trimmed);
    if (!pieces.length) {
      out.push(seg);
      continue;
    }
    // splitParagraphExact 可能丢弃尾部纯空白：先对齐 trimmed，再还原首尾空白与换行，保证严格分区
    const used = pieces.reduce((n, p) => n + p.length, 0);
    if (used < trimmed.length) pieces[pieces.length - 1] += trimmed.slice(used);
    if (lead) pieces[0] = lead + pieces[0];
    if (trail) pieces[pieces.length - 1] += trail;
    out.push(...pieces);
  }
  return out;
}

/**
 * 判断行内代码内容是否为音标（如 `[ˌkɒnɪˈveɪʃn]`、`/ˈkʌstəmə(r)/`、`英 [ˈkʌstəmə(r)] 美 [ˈkʌstəmər]`）。
 * 要求由 `[...]` 或 `/.../` 包裹且内部含 IPA 音标字符，避免误伤普通数字/单词/代码（如 `404`、`API`、`[1, 2]`、`/api/voices`）。
 */
const PHONETIC_ITEM = '(?:(?:UK|US|BrE|AmE|英|美)\\s*)?(?:\\[[^\\]]+\\]|\\/[^/]+\\/)';
const PHONETIC_INLINE = new RegExp(`^${PHONETIC_ITEM}(?:\\s*(?:[;/,]|or)?\\s*${PHONETIC_ITEM})*$`);
const IPA_CHAR = /[ˈˌːˑ\u0250-\u02afæðŋθ]/;

export function isPhoneticInlineCode(code: string): boolean {
  const trimmed = code.trim();
  return PHONETIC_INLINE.test(trimmed) && IPA_CHAR.test(trimmed);
}

/** 行内代码是否应跳过朗读：仅当阅读代码关闭且内容为音标时跳过；普通行内数字/单词默认保留。 */
export function shouldSkipInlineCode(code: string, keepAllInlineCode = false): boolean {
  return !keepAllInlineCode && isPhoneticInlineCode(code);
}

/** 常见 HTML 命名实体解码表（对齐浏览器渲染后的 textContent）。 */
const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (m, dec, hex, name) => {
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    const key = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, key) ? HTML_ENTITIES[key] : m;
  });
}

/** 按 CommonMark 规则暂存单/多反引号行内代码（不使用 lookbehind 以兼容旧版 iOS Safari）。 */
function stashInlineCodeSpans(
  line: string,
  keepAllInlineCode: boolean,
  stash: (value: string) => string,
): string {
  if (!line.includes('`')) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i++];
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
    const contentStart = i + ticks;
    // 查找等长的闭合反引号串（前后不能紧贴额外反引号）
    let j = contentStart;
    let closeAt = -1;
    while (j < line.length) {
      if (line[j] !== '`') {
        j++;
        continue;
      }
      let run = 0;
      while (j + run < line.length && line[j + run] === '`') run++;
      if (run === ticks) {
        closeAt = j;
        break;
      }
      j += run;
    }
    if (closeAt === -1) {
      out += line.slice(i, contentStart);
      i = contentStart;
      continue;
    }
    let code = line.slice(contentStart, closeAt);
    // CommonMark：首尾各有一个空格且内容非全空格时，剥掉首尾各一个空格
    if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
      code = code.slice(1, -1);
    }
    out += stash(shouldSkipInlineCode(code, keepAllInlineCode) ? '' : code);
    i = closeAt + ticks;
  }
  return out;
}

/**
 * 剥行内 Markdown 语法（不含块级列表前缀，供标题与正文共用）：
 * 嵌入/图片、wikilink、markdown 链接、行内代码、Obsidian 注释/高亮/删除线、加粗与斜体、转义标点、
 * 行内 HTML/实体、自动链接、脚注引用与行尾硬换行符。
 * 先暂存行内代码与反斜杠转义，避免代码内的 == / ~~ / __ / * / &lt; 被误当成 Markdown/HTML 语法剥掉。
 */
export function cleanInlineFormatting(line: string, keepAllInlineCode = false): string {
  const saved: string[] = [];
  const stash = (value: string): string => {
    const token = `\uE000${saved.length}\uE001`;
    saved.push(value);
    return token;
  };
  const withCodeStashed = stashInlineCodeSpans(line, keepAllInlineCode, stash);
  const cleaned = withCodeStashed
    // 反斜杠转义标点先暂存，避免 \*a\* 被当成斜体剥掉，同时还原为渲染后的字面符号
    .replace(/\\([\\`*_{}[\]()#+\-.!~=|<>])/g, (_m, ch: string) => stash(ch))
    // CommonMark 行尾硬换行反斜杠
    .replace(/\\$/, '')
    // Obsidian 注释与 HTML 注释（阅读视图不可见）
    .replace(/%%.*?%%/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    // 自动链接 <https://...> / <mailto:...> / <user@host>（先于 HTML 标签处理，并暂存以保护 URL 中的 _ / *）
    .replace(/<((?:https?|ftp):\/\/[^\s<>]+)>/gi, (_m, url: string) => stash(url))
    .replace(/<mailto:([^\s<>]+)>/gi, (_m, addr: string) => stash(addr))
    .replace(/<([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/g, (_m, addr: string) => stash(addr))
    // 行内 <br> 与常见行内 HTML 标签（白名单匹配，避免误伤 Array<string> / x < y）
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(
      /<\/?(?:span|u|b|i|em|strong|mark|del|s|ins|sub|sup|kbd|font|small|big|abbr|cite|q|a|code|ruby|rt|rp|center|div)(?:\s[^<>]*)?\/?>/gi,
      '',
    )
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, '')
    // 脚注引用 [^1]（阅读视图渲染为上标标注，不朗读且与 DOM 跳过 .footnote-ref 对齐）
    .replace(/\[\^[^\]\s]+\](?!:)/g, '')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a: string, b?: string) => {
      if (b !== undefined) return b;
      if (a.startsWith('#')) return a.slice(1).replace(/#/g, ' > ');
      return a.includes('#') ? a.replace(/#/g, ' > ') : a;
    })
    .replace(/\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    // Obsidian 高亮与 GFM 删除线（首尾非空白，避免误伤 `a == b == c`）
    .replace(/==(\S(?:[^=\n]*\S)?)==/g, '$1')
    .replace(/~~(\S(?:[^~\n]*\S)?)~~/g, '$1')
    // 加粗与斜体（允许 **粗体含 *斜体*** 嵌套；单 * 要求首尾非空白，保护 `2 * 3 * 4`；下划线保护 snake_case）
    .replace(/\*\*\*(\S(?:[^*\n]*\S)?)\*\*\*/g, '$1')
    .replace(/\*\*(\S(?:[^*\n]|\*(?!\*))*\S|\S)\*\*/g, '$1')
    .replace(/(^|[^\w])___([^_\n]+)___(?=[^\w]|$)/g, '$1$2')
    .replace(/(^|[^\w])__([^_\n]+)__(?=[^\w]|$)/g, '$1$2')
    .replace(/\*(\S(?:[^*\n]*\S)?)\*/g, '$1')
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, '$1$2');
  return decodeHtmlEntities(cleaned).replace(
    /\uE000(\d+)\uE001/g,
    (_m, idx: string) => saved[Number(idx)] ?? '',
  );
}

/** 剥掉 Obsidian 块引用 ID（阅读视图隐藏，如 `正文内容。 ^block-id`）。 */
function stripBlockId(line: string): string {
  return line.replace(/\s+\^[A-Za-z0-9-]+$/, '');
}

/**
 * 与渲染后文本对齐：先剥块级列表前缀、任务勾选框、脚注定义前缀与块 ID（与 CommonMark 解析顺序一致，
 * 避免误伤 `**1.** 重点`），再剥行内 Markdown 语法。仅剥真正的 Markdown 有序列表（`1. ` / `1) `），
 * 不误伤中文编号（`1、 `）。
 */
export function cleanInlineMarkdown(line: string, keepInlineCode = false): string {
  const withoutListPrefix = stripBlockId(line)
    // 任务列表项：支持 [ ] / [x] / [/] / [-] 等单字符状态
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+\[[^\]]\]\s+/, '')
    .replace(/^\s*[-*+]\s+/, '')
    .replace(/^\s*\d+[.)]\s+/, '')
    .replace(/^\s*\[\^[^\]\s]+\]:\s*/, '');
  return cleanInlineFormatting(withoutListPrefix, keepInlineCode);
}

/** 拆表格行：去首尾 |，按未转义 | 切格，\\| 转为字面 |。 */
export function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (c === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

/** 分隔行（| --- | :--: |）：只含短横/冒号，朗读时跳过。 */
export function isTableSeparator(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

/** 构建朗读单元序列（整篇笔记；标题也作为单元朗读，跳过表格/嵌入；引用剥前缀照常朗读）。
 *  options.code：围栏代码块按行朗读（一行一个单元，原文不清洗）。
 *  options.tables：表格按单元格朗读（跳过分隔行，单元格按段落切句）。
 *  两者默认关闭（与既有行为一致）。 */
export async function buildUnits(
  md: string,
  options: BuildUnitsOptions = {},
): Promise<ReadingUnit[]> {
  const includeCode = options.code === true;
  const includeTables = options.tables === true;
  const fmMatch = md.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  const startLine = fmMatch ? fmMatch[0].split('\n').length - 1 : 0;
  const body = fmMatch ? md.slice(fmMatch[0].length) : md;
  if (!body) return [];
  const units: ReadingUnit[] = [];
  // 同 id 句子的出现序号（文档顺序）：重复文本也各有唯一 (id, occurrence)
  const seen = new Map<string, number>();
  const push = async (
    text: string,
    kind: 'heading' | 'text',
    heading: string | null,
    level: number,
    line: number,
  ): Promise<void> => {
    const id = await sha256Hex(canonText(text));
    const occurrence = seen.get(id) ?? 0;
    seen.set(id, occurrence + 1);
    units.push({ id, occurrence, line, text, kind, heading, level });
  };
  let heading: string | null = null;
  let level = 2;
  let inFence = false;
  // 主题分隔线（--- / *** / ___）不是内容，不产生朗读单元
  const THEMATIC_BREAK = /^(?:-{3,}|\*{3,}|_{3,})$/;
  const rawLines = body.split('\n');
  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const rawLine = rawLines[lineIdx];
    const lineNum = startLine + lineIdx;
    const raw = rawLine.trim();
    // 代码围栏内部整行跳过；开合围栏线都可能带 > 前缀（引用内围栏），故剥前缀后再判断
    if (inFence) {
      if (raw.replace(/^(?:\s*>)+\s*/, '').startsWith('```')) {
        inFence = false;
        continue;
      }
      // 阅读代码开启：代码行原文成为一个朗读单元（不清洗 markdown、不按标点断句）
      if (includeCode && raw) {
        await push(raw, 'text', heading, level, lineNum);
      }
      continue;
    }
    let line = raw;
    if (line.startsWith('>')) {
      // 引用：剥掉 > 前缀（含嵌套）与 callout 类型标记，正文/自定义标题照常朗读
      line = line.replace(/^(?:\s*>)+\s*/, '').replace(/^\[![^\]]*[-+]?\]\s*/, '');
    }
    if (line.startsWith('```')) {
      inFence = true;
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.+?)\s*(?:%%t=[\d.]+%%)?\s*$/);
    if (h) {
      heading = cleanInlineFormatting(stripBlockId(h[2]), includeCode).trim();
      level = h[1].length;
      if (heading) {
        await push(heading, 'heading', null, level, lineNum);
      }
      continue;
    }
    // 表格：开启阅读表格时逐格切句（分隔行跳过）；关闭时整行跳过
    if (line.startsWith('|')) {
      if (!includeTables) continue;
      const cells = splitTableRow(line);
      if (isTableSeparator(cells)) continue;
      for (const cell of cells) {
        const clean = cleanInlineMarkdown(cell, includeCode);
        for (const piece of splitLinesExact(clean)) {
          const text = piece.trim();
          if (text) await push(text, 'text', heading, level, lineNum);
        }
      }
      continue;
    }
    if (!line || THEMATIC_BREAK.test(line)) {
      continue;
    }
    // 按行切句：一行一句（词表「每行一个单词」天然一单词一句，有无注音都一样）；
    // 行内含 <br> 时按换行拆句，与渲染侧 splitLinesExact 严格对齐。
    const clean = cleanInlineMarkdown(line, includeCode);
    for (const piece of splitLinesExact(clean)) {
      const text = piece.trim();
      if (text) {
        await push(text, 'text', heading, level, lineNum);
      }
    }
  }
  return units;
}

/**
 * 句子文本 → 单元 的同步查表索引。
 * DOM 标注侧不做哈希（post-processor 必须同步），按规范文本直接查表即可对齐 id；
 * 精确表未命中时退回空白折叠规范表（抹平 &nbsp; / 连续空格 / HTML 剥离残留双空格差异）。
 */
export class UnitIndex {
  private byText = new Map<string, ReadingUnit>();
  private byNorm = new Map<string, ReadingUnit>();

  constructor(units: ReadingUnit[]) {
    for (const u of units) {
      this.byText.set(canonText(u.text), u);
      const norm = normForMatch(u.text);
      if (norm && !this.byNorm.has(norm)) this.byNorm.set(norm, u);
    }
  }

  findByText(text: string): ReadingUnit | undefined {
    const trimmed = text.trim();
    return this.byText.get(canonText(trimmed)) ?? this.byNorm.get(normForMatch(trimmed));
  }
}

const normForMatch = (s: string): string => canonText(s).replace(/\s+/g, ' ').trim();

/** 块文本（可能跨多个单元）是否以某单元文本结尾：前一个兄弟块 ↔ 候选的前一个单元。 */
export function textEndsWith(blockText: string, unitText: string): boolean {
  const b = normForMatch(unitText);
  return !!b && normForMatch(blockText).endsWith(b);
}

/** 块文本（可能跨多个单元）是否以某单元文本开头：后一个兄弟块 ↔ 候选的后一个单元。 */
export function textStartsWith(blockText: string, unitText: string): boolean {
  const b = normForMatch(unitText);
  return !!b && normForMatch(blockText).startsWith(b);
}

/** 块文本是否包含某单元文本（跨块边界时的弱匹配，用于加深窗口）。 */
export function textContains(blockText: string, unitText: string): boolean {
  const b = normForMatch(unitText);
  return b.length >= 4 && normForMatch(blockText).includes(b);
}

/** 上下文匹配计分（点击定位与高亮定位共用）。
 *  prevBlocks/nextBlocks：前后各若干内容块文本（由近到远）；
 *  expPrev/expNext：候选前后各若干单元的期望文本（由近到远）。
 *  近邻强匹配（前块以期望前单元结尾 / 后块以期望后单元开头）+3；
 *  更远的期望单元只要出现在任一块文本中 +1——年度 boilerplate 相同（如都以 "(10 points)" 结尾）
 *  时，更深的窗口总能靠真正有区别的句子（如各年不同的 Directions 原文）打破平局。 */
export function blockMatchScore(
  prevBlocks: readonly string[] = [],
  nextBlocks: readonly string[] = [],
  expPrev: readonly string[] = [],
  expNext: readonly string[] = [],
): number {
  let s = 0;
  const p0 = prevBlocks[0] ?? '';
  const n0 = nextBlocks[0] ?? '';
  if (p0 && expPrev[0] && textEndsWith(p0, expPrev[0])) s += 3;
  if (n0 && expNext[0] && textStartsWith(n0, expNext[0])) s += 3;
  const normBlocks = [...prevBlocks, ...nextBlocks].map(normForMatch);
  for (let d = 1; d < expPrev.length; d++) {
    const t = normForMatch(expPrev[d] ?? '');
    if (t.length >= 4 && normBlocks.some((b) => b.includes(t))) s += 1;
  }
  for (let d = 1; d < expNext.length; d++) {
    const t = normForMatch(expNext[d] ?? '');
    if (t.length >= 4 && normBlocks.some((b) => b.includes(t))) s += 1;
  }
  return s;
}

/** 上下文窗口深度：向前/后各看多少个单元。 */
const CTX_DEPTH = 6;

/** 取 units[i] 前后各 CTX_DEPTH 个单元的文本（由近到远，跳过空）。 */
export function neighborUnitTexts(
  units: readonly ReadingUnit[],
  i: number,
): { prev: string[]; next: string[] } {
  const prev: string[] = [];
  const next: string[] = [];
  for (let d = 1; d <= CTX_DEPTH && i - d >= 0; d++) prev.push(units[i - d].text);
  for (let d = 1; d <= CTX_DEPTH && i + d < units.length; d++) next.push(units[i + d].text);
  return { prev, next };
}

/** 定位重复句所需的上下文：目标句文本 + 前后各若干内容块的文本（由近到远）。 */
export interface LocateContext {
  text: string;
  prevBlocks?: string[];
  nextBlocks?: string[];
}

/**
 * 用「前后文」在单元序列中定位句子——重复文本（如全文 34 处「参考作文」）不会错：
 * 候选 = 规范文本匹配的单元，按 blockMatchScore 打分；平分取离 hint 最近者
 * （hint 一般为文档序 occurrence 推出的单元下标）。无候选返回 -1。
 */
export function locateUnit(units: ReadingUnit[], ctx: LocateContext, hint = -1): number {
  const target = normForMatch(ctx.text);
  if (!target) return -1;
  const prevBlocks = ctx.prevBlocks ?? [];
  const nextBlocks = ctx.nextBlocks ?? [];
  let best = -1;
  let bestScore = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < units.length; i++) {
    if (normForMatch(units[i].text) !== target) continue;
    const nb = neighborUnitTexts(units, i);
    const score =
      1 + blockMatchScore(prevBlocks, nextBlocks, nb.prev, nb.next);
    const dist = hint >= 0 ? Math.abs(i - hint) : 0;
    if (score > bestScore || (score === bestScore && dist < bestDist)) {
      best = i;
      bestScore = score;
      bestDist = dist;
    }
  }
  return bestScore >= 1 ? best : -1;
}
