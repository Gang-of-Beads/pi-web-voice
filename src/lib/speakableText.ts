/**
 * Turning a reply's markdown into words worth hearing.
 *
 * A reply is written to be read: fenced code, tables, link targets and
 * emphasis marks are noise when spoken, and a synthesiser reads them out
 * character by character. Everything here is pure, so the cases can be listed
 * and checked without a speaker:
 *
 * | Markdown | `zh` | `en` |
 * |---|---|---|
 * | fenced code block | 代码块，略。 | Code block omitted. |
 * | table with N body rows | 一个N行的表格。 | A table with N rows. |
 * | `[text](url)`, `![alt](url)` | text / alt | text / alt |
 * | bare `https://…` | 一个链接 | a link |
 * | `` `code` `` | code | code |
 * | inline code past 40 characters | 代码 | code |
 * | `# Heading`, `- item`, `1. item`, `> quote` | the words, ended as a sentence | the words, ended as a sentence |
 * | `**x**`, `*x*`, `_x_`, `~~x~~`, `<b>x</b>` | x | x |
 * | `---` | dropped | dropped |
 */

export type SpeechLanguage = "zh" | "en";

const WORDS: Readonly<Record<SpeechLanguage, {
  codeBlock: string;
  table: (rows: number) => string;
  link: string;
  longCode: string;
  sentenceEnd: string;
  rest: string;
  runFailed: string;
}>> = {
  zh: {
    codeBlock: "代码块，略。",
    table: (rows) => `一个${String(rows)}行的表格。`,
    link: "一个链接",
    longCode: "代码",
    sentenceEnd: "。",
    rest: "其余内容见屏幕。",
    runFailed: "这次运行失败了。",
  },
  en: {
    codeBlock: "Code block omitted.",
    table: (rows) => `A table with ${String(rows)} ${rows === 1 ? "row" : "rows"}.`,
    link: "a link",
    longCode: "code",
    sentenceEnd: ".",
    rest: "The rest is on screen.",
    runFailed: "The run failed.",
  },
};

/** The one line spoken for a run that failed, in the language of the voice. */
export function runFailedSentence(lang: SpeechLanguage): string {
  return WORDS[lang].runFailed;
}

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/gu;
const LATIN_LETTER = /[A-Za-z]/gu;

/** `zh` when CJK characters are at least 30 % of the letters, else `en`. */
export function speechLanguage(text: string): SpeechLanguage {
  const cjk = text.match(CJK)?.length ?? 0;
  const latin = text.match(LATIN_LETTER)?.length ?? 0;
  const letters = cjk + latin;
  return letters > 0 && cjk / letters >= 0.3 ? "zh" : "en";
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/u;
const TABLE_ROW = /^\s*\|.*\|\s*$/u;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/u;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/u;
const BLOCK_MARKER = /^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,3}[.)]\s+)?/u;
const ENDS_SENTENCE = /[。！？；：.!?;:，,]$/u;

/** The reply's markdown as plain sentences, one per line, in the given language's words for what is left out. */
export function speakableText(markdown: string, lang: SpeechLanguage): string {
  const words = WORDS[lang];
  const lines = markdown.replace(/\r\n?/gu, "\n").split("\n");
  const spoken: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? "```";
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trimStart().startsWith(marker)) index += 1;
      index += 1;
      spoken.push(words.codeBlock);
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_SEPARATOR.test(lines[index + 1] ?? "")) {
      index += 2;
      let rows = 0;
      while (index < lines.length && TABLE_ROW.test(lines[index] ?? "")) {
        rows += 1;
        index += 1;
      }
      spoken.push(words.table(rows));
      continue;
    }
    index += 1;
    if (RULE.test(line)) continue;
    const marked = BLOCK_MARKER.exec(line)?.[0] ?? "";
    const text = speakableInline(line.slice(marked.length), words).trim();
    if (text === "") continue;
    spoken.push(marked.trim() !== "" && !ENDS_SENTENCE.test(text) ? `${text}${words.sentenceEnd}` : text);
  }
  return spoken.join("\n");
}

function speakableInline(line: string, words: (typeof WORDS)[SpeechLanguage]): string {
  return line
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/`+([^`]+)`+/gu, (_match, code: string) => (code.trim().length > 40 ? words.longCode : code.trim()))
    .replace(/\bhttps?:\/\/[^\s<>)\]]+/gu, words.link)
    .replace(/<\/?[A-Za-z][^>]*>/gu, "")
    .replace(/(\*\*|__|~~)(.+?)\1/gu, "$2")
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/gu, "$1$2")
    .replace(/(^|[^\w])_(?!\s)([^_]+?)_(?!\w)/gu, "$1$2")
    .replace(/\s+/gu, " ");
}

/** A Latin end mark ends a sentence only before a space or the end, so "3.14" and "e.g.x" stay whole. */
const SENTENCE = /(?:[^。！？；\n.!?;]|[.!?;](?!\s|$))*(?:[。！？；]+|[.!?;]+(?=\s|$)|\n|$)/gu;

/** The sentences of a text, each with its own end mark, blank ones dropped. */
function sentences(text: string): string[] {
  return (text.match(SENTENCE) ?? []).map((sentence) => sentence.trim()).filter((sentence) => sentence !== "");
}

/**
 * At most `maxChars` of the text, cut after the last sentence that fits, then
 * the language's "the rest is on screen". A text that fits is returned whole.
 * A first sentence longer than the limit is cut at the limit.
 */
export function cutForSpeech(text: string, maxChars: number, lang: SpeechLanguage): string {
  if (text.length <= maxChars) return text;
  let kept = "";
  for (const sentence of sentences(text)) {
    const next = kept === "" ? sentence : `${kept}\n${sentence}`;
    if (next.length > maxChars) break;
    kept = next;
  }
  return `${kept === "" ? text.slice(0, maxChars) : kept}\n${WORDS[lang].rest}`;
}

const CHUNK_MIN = 60;
const CHUNK_MAX = 200;

/**
 * The text in pieces for one synthesis request each: whole sentences merged
 * until a piece reaches 60 characters, never past 200. A sentence longer than
 * 200 is split at its commas or spaces, and at 200 when it has none. The first
 * piece plays while the second is fetched, so pieces are what keeps the first
 * sound about a second away.
 */
export function speechChunks(text: string): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const piece of sentences(text).flatMap(splitLongSentence)) {
    if (current === "") current = piece;
    else if (current.length < CHUNK_MIN && current.length + 1 + piece.length <= CHUNK_MAX) current = `${current} ${piece}`;
    else {
      chunks.push(current);
      current = piece;
    }
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

function splitLongSentence(sentence: string): string[] {
  const pieces: string[] = [];
  let rest = sentence;
  while (rest.length > CHUNK_MAX) {
    const window = rest.slice(0, CHUNK_MAX);
    const breakAt = Math.max(...[...window.matchAll(/[，,、：:]|\s/gu)].map((match) => match.index + 1), 0);
    const cut = breakAt > 0 ? breakAt : CHUNK_MAX;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest !== "") pieces.push(rest);
  return pieces;
}
