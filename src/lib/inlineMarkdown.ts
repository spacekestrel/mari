import { parser, Strikethrough } from "@lezer/markdown";
import type { Inline } from "./markdownFormat";

export interface StyleSpan {
  from: number;
  to: number;
  kind: Inline;
}

const prose = parser.configure([{ remove: ["SetextHeading", "IndentedCode"] }, Strikethrough]);
const delimiters = { italic: "*", bold: "**", strike: "~~" };
const tags = { italic: "em", bold: "strong", strike: "del" };
const kinds = Object.keys(tags) as Inline[];

// Positions in a bundle (including highlights and reading places) refer to
// Markdown. Only the editor uses positions in the actual words.
interface Marker {
  from: number;
  to: number;
  at: number;
}

function lastBefore(markers: Marker[], key: "at" | "from", position: number) {
  let lo = 0, hi = markers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (markers[mid][key] < position) lo = mid + 1;
    else hi = mid;
  }
  return markers[lo - 1];
}

/** Keep each property independent, including wherever two properties cross. */
export function normalizeSpans(spans: StyleSpan[]): StyleSpan[] {
  const result: StyleSpan[] = [];
  for (const kind of kinds) {
    const ranges = spans.filter(s => s.kind === kind && s.from < s.to).sort((a, b) => a.from - b.from);
    for (const span of ranges) {
      const last = result[result.length - 1];
      if (last?.kind === kind && last.to >= span.from) last.to = Math.max(last.to, span.to);
      else result.push({ ...span });
    }
  }
  return result.sort((a, b) => a.from - b.from || b.to - a.to);
}

export function readInline(markdown: string) {
  const markers: Marker[] = [];
  const spans: StyleSpan[] = [];
  const opening: StyleSpan[] = [];
  function remove(from: number, to: number) {
    markers.push({ from, to, at: 0 });
  }

  // Use the chapter grammar rather than pairing characters by hand. Stars
  // in code, scene breaks, unmatched punctuation and URLs are not styles.
  if (/[\\*_~<]/.test(markdown)) prose.parse(markdown).iterate({
    enter(node) {
      const { name, from, to } = node;
      if (name === "EmphasisMark" || name === "StrikethroughMark") remove(from, to);
      if (name === "Emphasis" || name === "StrongEmphasis" || name === "Strikethrough") {
        const kind = name === "Emphasis" ? "italic" : name === "StrongEmphasis" ? "bold" : "strike";
        spans.push({ from, to, kind });
      }
      if (name === "Escape" && /[\\*_~<`]/.test(markdown[from + 1])) remove(from, from + 1);
      if (name !== "HTMLTag") return;
      // Inline HTML is valid Markdown and can express boundaries that
      // asterisks cannot. Consume only matching, attribute-free pairs.
      const tag = markdown.slice(from, to);
      const start = kinds.find(kind => tag === `<${tags[kind]}>`);
      if (start) opening.push({ from, to, kind: start });
      const last = opening.at(-1);
      if (last && tag === `</${tags[last.kind]}>`) {
        opening.pop();
        remove(last.from, last.to);
        remove(from, to);
        spans.push({ from: last.to, to: from, kind: last.kind });
      }
    },
  });
  for (const cr of markdown.matchAll(/\r(?=\n)/g)) remove(cr.index, cr.index + 1);

  let text = "", pos = 0;
  for (const marker of markers.sort((a, b) => a.from - b.from)) {
    text += markdown.slice(pos, marker.from);
    marker.at = text.length;
    pos = marker.to;
  }
  text += markdown.slice(pos).replace(/\r/g, "\n");
  if (text.includes("\r")) text = text.replace(/\r/g, "\n");

  function toText(offset: number) {
    const m = lastBefore(markers, "from", offset);
    return m ? m.at + Math.max(0, offset - m.to) : offset;
  }
  function toMarkdown(offset: number, after = false) {
    const m = lastBefore(markers, "at", offset + (after ? 1 : 0));
    return m ? m.to + offset - m.at : offset;
  }
  return {
    markdown, text, toText, toMarkdown,
    spans: normalizeSpans(spans.map(s => ({ kind: s.kind, from: toText(s.from), to: toText(s.to) }))),
  };
}

// Each line must stand on its own in Markdown. Spaces at the ends of
// emphasis invalidate it, including the space left by deleting a last word.
function printable(text: string, spans: StyleSpan[]) {
  const result: StyleSpan[] = [];
  for (const span of normalizeSpans(spans)) {
    for (const line of text.slice(span.from, span.to).matchAll(/[^\n]+/g)) {
      let from = span.from + line.index;
      const end = from + line[0].length;
      if (!from || text[from - 1] === "\n") from += /^(?:#{1,6}|>) /.exec(line[0])?.[0].length ?? 0;
      const part = text.slice(from, end);
      const to = from + part.trimEnd().length;
      from += part.length - part.trimStart().length;
      if (from < to) result.push({ from, to, kind: span.kind });
    }
  }
  return normalizeSpans(result);
}

/** Split only at a change of style, not once per character. */
export function inlineRuns(text: string, spans: StyleSpan[]) {
  const boundaries = new Set([0, text.length]);
  for (const { from, to } of spans) {
    boundaries.add(from);
    boundaries.add(to);
  }
  const runs: { text: string; styles: Inline[] }[] = [];
  let i = 0, start = 0;
  let active: StyleSpan[] = [];
  for (const end of [...boundaries].sort((a, b) => a - b)) {
    if (end > start) runs.push({ text: text.slice(start, end), styles: active.map(s => s.kind) });
    active = active.filter(s => s.to > end);
    while (i < spans.length && spans[i].from === end) active.push(spans[i++]);
    start = end;
  }
  return runs;
}

function encode(text: string, spans: StyleSpan[], html: boolean, escape: boolean) {
  let result = "";
  let stack: Inline[] = [];
  const close = (kind: Inline) => html ? `</${tags[kind]}>` : delimiters[kind];
  for (const run of inlineRuns(text, spans)) {
    let shared = 0;
    while (shared < stack.length && stack[shared] === run.styles[shared]) shared++;
    for (let i = stack.length - 1; i >= shared; i--) result += close(stack[i]);
    for (const kind of run.styles.slice(shared)) result += html ? `<${tags[kind]}>` : delimiters[kind];
    stack = run.styles;
    result += escape ? run.text.replace(/[\\*_~<`]/g, "\\$&") : run.text;
  }
  return result + stack.reverse().map(close).join("");
}

/** Never guess how a run of adjacent stars will be interpreted on reopen. */
export function writeInline(text: string, spans: StyleSpan[]) {
  const expected = printable(text, spans);
  function matches(saved: ReturnType<typeof readInline>) {
    return saved.text === text && saved.spans.length === expected.length && saved.spans.every((s, i) =>
      s.kind === expected[i].kind && s.from === expected[i].from && s.to === expected[i].to);
  }
  const normal = readInline(encode(text, expected, false, false));
  if (matches(normal)) return normal;
  const tagged = readInline(encode(text, expected, true, false));
  if (matches(tagged)) return tagged;
  // Literal *word*, backslashes, or text that would swallow a closing
  // delimiter as code. Protect the punctuation, not the formatted words.
  return readInline(encode(text, expected, true, true));
}
