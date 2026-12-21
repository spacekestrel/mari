import { invertedEffects } from "@codemirror/commands";
import {
  EditorSelection, Prec, StateEffect, StateField,
  type EditorState, type Extension, type Range,
} from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { normalizeSpans, readInline, writeInline, type StyleSpan } from "./inlineMarkdown";
import { toggleBlock, type Block, type Inline } from "./markdownFormat";

export { readInline, type StyleSpan };

const marks = {
  italic: Decoration.mark({ tagName: "em", kind: "italic" }),
  bold: Decoration.mark({ tagName: "strong", kind: "bold", attributes: { style: "font-weight: 700" } }),
  strike: Decoration.mark({ tagName: "del", kind: "strike" }),
};

function ranges(spans: StyleSpan[]) {
  return spans.map(s => marks[s.kind].range(s.from, s.to));
}

function within(set: DecorationSet, from: number, to: number) {
  const spans: StyleSpan[] = [];
  set.between(from, to, (a, b, mark) => {
    if (a < to && b > from) spans.push({ from: Math.max(from, a), to: Math.min(to, b), kind: mark.spec.kind });
  });
  return normalizeSpans(spans);
}

interface Patch {
  from: number;
  to: number;
  spans: StyleSpan[];
}

// History stores only what the edit touched. In particular a subsequent
// cut to the drawer (outside undo history) can move or remove those words.
const setStyles = StateEffect.define<Patch>({
  map(patch, changes) {
    const from = changes.mapPos(patch.from, 1), to = changes.mapPos(patch.to, -1);
    if (from >= to) return undefined;
    const spans = patch.spans.map(s => ({
      kind: s.kind, from: changes.mapPos(s.from, 1), to: changes.mapPos(s.to, -1),
    }));
    return { from, to, spans: normalizeSpans(spans) };
  },
});

/** Replace properties inside a range without ever rewriting the words. */
function apply(set: DecorationSet, { from, to, spans }: Patch) {
  if (to <= from) return set;
  const add: Range<Decoration>[] = ranges(spans);
  set.between(from, to, (a, b, mark) => {
    if (a >= to || b <= from) return;
    if (a < from) add.push(mark.range(a, from));
    if (b > to) add.push(mark.range(to, b));
  });
  return set.update({
    filterFrom: from, filterTo: to, filter: (a, b) => a >= to || b <= from, add, sort: true,
  });
}

// A shortcut pressed at an empty cursor changes the next typing, not
// the previous word. Moving the cursor goes back to following the prose.
const setTyping = StateEffect.define<Inline[]>();
const typing = StateField.define<Inline[] | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setTyping)) return effect.value;
    return tr.isUserEvent("input.type") || (!tr.selection && !tr.docChanged) ? value : null;
  },
});

function near(set: DecorationSet, at: number, includeEnd: boolean) {
  const result = new Set<Inline>();
  set.between(at, at, (a, b, mark) => {
    if (includeEnd ? a < at : b > at) result.add(mark.spec.kind);
  });
  return [...result];
}

const properties = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(before, tr) {
    let next = before.map(tr.changes);
    const override = tr.startState.field(typing);
    // Mapping already grows a style for typing strictly inside it. At
    // edges, keep the first selected character's style for replacements,
    // and let typing finish a styled word without styling the next space.
    tr.changes.iterChanges((a, b, from, to, inserted) => {
      if (from === to || tr.isUserEvent("undo") || tr.isUserEvent("redo")) return;
      let inherit = override;
      if (!inherit && a !== b) inherit = near(before, a, false);
      if (!inherit && tr.isUserEvent("input.type") && !/^\s/u.test(inserted.sliceString(0, 1))) {
        inherit = near(before, a, a > 0 && !/\s/.test(tr.startState.sliceDoc(a - 1, a)));
      }
      if (inherit) {
        const spans = inherit.map(kind => ({ from, to, kind }));
        next = apply(next, { from, to, spans });
      }
    });
    for (const effect of tr.effects) if (effect.is(setStyles)) next = apply(next, effect.value);
    return next;
  },
  provide: field => EditorView.decorations.from(field),
});

const restoreStyles = invertedEffects.of(tr => {
  const before = tr.startState.field(properties);
  const effects: StateEffect<Patch>[] = [];
  function remember(from: number, to: number) {
    if (to > from) effects.push(setStyles.of({ from, to, spans: within(before, from, to) }));
  }
  if (tr.docChanged) {
    // Includes an unstyled deletion between two styled runs: undo must
    // restore the unstyled gap, not inherit from its neighbours.
    tr.changes.iterChangedRanges(remember);
  } else {
    for (const effect of tr.effects) if (effect.is(setStyles)) remember(effect.value.from, effect.value.to);
  }
  return effects;
});

export function hasInlineStyles(state: EditorState) {
  return state.field(properties, false) !== undefined;
}

export function stylesChanged(update: ViewUpdate) {
  return update.startState.field(properties, false) !== update.state.field(properties, false);
}

export function styleActive(state: EditorState, kind: Inline) {
  const { from, to } = state.selection.main;
  const set = state.field(properties);
  if (from === to) return (state.field(typing) ?? near(set, from, from > 0)).includes(kind);
  let pos = from;
  let styled = false;
  for (const span of within(set, from, to)) {
    if (span.kind !== kind) continue;
    if (state.sliceDoc(pos, span.from).trim()) return false;
    styled = true;
    pos = span.to;
  }
  return styled && !state.sliceDoc(pos, to).trim();
}

// WebKit can collapse a selection at either endpoint after replacing
// selected text nodes with styled ones. Allow for selectionchange arriving
// on either side of the next paint. New input immediately ends the guard.
export const preserveFormatSelection = EditorView.updateListener.of(update => {
  if (!update.transactions.some(tr => tr.isUserEvent("format"))) return;
  const { view, state: { doc, selection } } = update;
  const { from, to } = selection.main;
  if (from === to) return;

  const win = view.dom.ownerDocument.defaultView!;
  const events = ["pointerdown", "keydown", "beforeinput", "blur"];
  let frame = win.requestAnimationFrame(() => {
    restore();
    frame = win.requestAnimationFrame(() => {
      cancel();
      restore();
    });
  });
  function cancel() {
    win.cancelAnimationFrame(frame);
    for (const type of events) win.removeEventListener(type, cancel, true);
  }
  function restore() {
    if (!view.dom.isConnected || !view.hasFocus || view.state.doc !== doc) return;
    const current = view.state.selection.main;
    if (current.empty && (current.head === from || current.head === to)) {
      view.dispatch({ selection, userEvent: "select.format" });
    }
  }
  for (const type of events) win.addEventListener(type, cancel, true);
});

export function toggleStyle(view: EditorView, kind: Inline) {
  const { state } = view;
  const { from, to } = state.selection.main;
  if (from === to) {
    const current = state.field(typing) ?? near(state.field(properties), from, from > 0);
    const next = current.includes(kind) ? current.filter(k => k !== kind) : [...current, kind];
    view.dispatch({ effects: setTyping.of(next) });
    return true;
  }
  const selected = state.sliceDoc(from, to);
  if (!selected.trim()) return true;
  const spans = within(state.field(properties), from, to).filter(s => s.kind !== kind);
  if (!styleActive(state, kind)) {
    spans.push({ kind, from: to - selected.trimStart().length, to: from + selected.trimEnd().length });
  }
  view.dispatch({ effects: setStyles.of({ from, to, spans }), userEvent: "format" });
  return true;
}

export function toggleBlockStyle(view: EditorView, kind: Block) {
  const { from, to } = view.state.selection.main;
  const edit = toggleBlock(view.state.doc.toString(), from, kind, to);
  // Change just the prefix. Replacing the whole line would delete styles
  // and any highlights inside the line, even though the words didn't move.
  const old = view.state.sliceDoc(edit.from, edit.to);
  const prefix = /^(?:#{1,2}|>) /.exec(old)?.[0].length ?? 0;
  const insert = edit.insert.slice(0, edit.insert.length - old.length + prefix);
  view.dispatch({
    changes: { from: edit.from, to: edit.from + prefix, insert },
    selection: view.state.selection.main.anchor === from
      ? { anchor: edit.selectFrom, head: edit.selectTo }
      : { anchor: edit.selectTo, head: edit.selectFrom },
    userEvent: "format.block",
  });
}

export function inlineStyles(spans: StyleSpan[]): Extension {
  return [
    typing, properties.init(() => Decoration.set(ranges(spans), true)), restoreStyles,
    Prec.high(keymap.of([
      { key: "Mod-i", run: view => toggleStyle(view, "italic") },
      { key: "Mod-b", run: view => toggleStyle(view, "bold") },
      { key: "Mod-Shift-x", run: view => toggleStyle(view, "strike") },
    ])),
  ];
}

export function styledSlice(state: EditorState, from: number, to: number) {
  const spans = within(state.field(properties), from, to).map(s => ({
    kind: s.kind, from: s.from - from, to: s.to - from,
  }));
  return { text: state.sliceDoc(from, to), spans };
}

export function markdownSlice(state: EditorState, from = 0, to = state.doc.length): string {
  if (!hasInlineStyles(state)) return state.sliceDoc(from, to);
  const slice = styledSlice(state, from, to);
  return writeInline(slice.text, slice.spans).markdown;
}

export function insertStyles(from: number, slice: { text: string; spans: StyleSpan[] }) {
  const spans = slice.spans.map(s => ({ kind: s.kind, from: s.from + from, to: s.to + from }));
  return setStyles.of({ from, to: from + slice.text.length, spans });
}

export function pasteInline(view: EditorView, markdown: string) {
  const slice = readInline(markdown);
  const spec = view.state.changeByRange(range => ({
    changes: { from: range.from, to: range.to, insert: slice.text },
    range: EditorSelection.cursor(range.from + slice.text.length),
    effects: insertStyles(range.from, slice),
  }));
  view.dispatch({ ...spec, userEvent: "input.paste", scrollIntoView: true });
}
