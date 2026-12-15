// @vitest-environment jsdom
import { history, undo, redo } from "@codemirror/commands";
import { markdownSlice, readInline, toggleStyle } from "./inlineStyles";
import { afterEach, describe, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { inlineStyles, styledSlice, type StyleSpan } from "./inlineStyles";
import { richCopy } from "./richCopy";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function editor(doc = "", spans: StyleSpan[] | null = [], anchor = 0, head = doc.length) {
  const view = new EditorView({
    parent: document.body,
    doc,
    selection: { anchor, head },
    extensions: [history(), richCopy(), spans === null ? [] : inlineStyles(spans)],
  });
  views.push(view);
  return view;
}

function clipboard(view: EditorView, type: "copy" | "cut" | "paste", data: Record<string, string> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (format: string) => data[format] ?? "",
      setData: (format: string, value: string) => { data[format] = value; },
    },
  });
  view.contentDOM.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  return data;
}

function expectProse(view: EditorView, text: string, spans: StyleSpan[]) {
  const actual = styledSlice(view.state, 0, view.state.doc.length);
  expect(actual.text).toBe(text);
  expect(actual.spans).toHaveLength(spans.length);
  expect(actual.spans).toEqual(expect.arrayContaining(spans));
}

describe("copying and cutting prose", () => {
  it.each(["copy", "cut"] as const)("keeps the selected part of a bold word on %s", (action) => {
    const source = editor("a rainbow", [{ kind: "bold", from: 2, to: 9 }], 3, 6);
    const data = clipboard(source, action);
    expect(data["text/plain"]).toBe("ain");
    expect(data["text/html"]).toContain("<strong>ain</strong>");
    if (action === "cut") expectProse(source, "a rbow", [{ kind: "bold", from: 2, to: 6 }]);
    else expect(source.state.doc.toString()).toBe("a rainbow");

    const target = editor("A word.", [{ kind: "italic", from: 2, to: 6 }], 2, 6);
    clipboard(target, "paste", data);
    expectProse(target, "A ain.", [{ kind: "bold", from: 2, to: 5 }]);
  });

  it("keeps overlapping styles, literal stars and spaces between editors", () => {
    const text = " *ink* ";
    const spans: StyleSpan[] = [
      { kind: "italic", from: 2, to: 4 },
      { kind: "strike", from: 3, to: 5 },
    ];
    const data = clipboard(editor(text, spans), "copy");
    expect(data["text/plain"]).toBe(text);
    const target = editor();
    clipboard(target, "paste", data);
    expectProse(target, text, spans);
  });

  it("keeps Markdown source intact in a plain editor", () => {
    const text = "_one_ and **two**";
    const data = clipboard(editor(text, null), "copy");
    expect(data["text/plain"]).toBe(text);
    const target = editor("", null);
    clipboard(target, "paste", data);
    expect(target.state.doc.toString()).toBe(text);
  });
});

describe("pasting from another app", () => {
  it("honours adjacent HTML styles even when the plain text has the same words", () => {
    const view = editor();
    clipboard(view, "paste", {
      "text/plain": "abc",
      "text/html": "<p><strong>a</strong><em>b</em><del>c</del></p>",
    });
    expectProse(view, "abc", [
      { kind: "bold", from: 0, to: 1 },
      { kind: "italic", from: 1, to: 2 },
      { kind: "strike", from: 2, to: 3 },
    ]);
  });

  it("recognises styled spans and the normal-weight wrapper used by Google Docs", () => {
    const view = editor();
    clipboard(view, "paste", {
      "text/plain": "Say *yes*",
      "text/html": `<b style="font-weight:normal">Say *<span style="font-weight:700;
        font-style:italic;text-decoration:line-through">yes</span>*</b>`,
    });
    expectProse(view, "Say *yes*", [
      { kind: "bold", from: 5, to: 8 },
      { kind: "italic", from: 5, to: 8 },
      { kind: "strike", from: 5, to: 8 },
    ]);
  });

  it("keeps each paragraph styled when an outer element sets the style", () => {
    const view = editor();
    clipboard(view, "paste", {
      "text/html": '<div style="font-style:italic"><p>one</p><p>two</p></div>',
    });
    expectProse(view, "one\n\ntwo", [
      { kind: "italic", from: 0, to: 3 },
      { kind: "italic", from: 5, to: 8 },
    ]);
  });

  it("preserves literal punctuation alongside formatting", () => {
    const view = editor();
    clipboard(view, "paste", {
      "text/html": "<b>ink</b> `*stars*` &lt;em&gt; <code>foo_bar</code>",
    });
    expectProse(view, "ink `*stars*` <em> foo_bar", [{ kind: "bold", from: 0, to: 3 }]);
  });

  it("does not interpret plain text as Markdown", () => {
    const view = editor();
    const text = "**stars** _here_ ~~there~~ <em>literal</em>";
    clipboard(view, "paste", { "text/plain": text });
    expectProse(view, text, []);
  });
});

describe("editing formatted prose", () => {
  for (const [kind, mark] of [["italic", "*"], ["bold", "**"], ["strike", "~~"]] as const) {
    it(`keeps ${kind} through partial deletion, undo and redo`, () => {
      const original = mark + "one two" + mark;
      const { text, spans } = readInline(original);
      const view = editor(text, spans, 3, 7);
      view.dispatch(view.state.replaceSelection(""), { userEvent: "delete.backward" });
      expect(markdownSlice(view.state)).toBe(mark + "one" + mark);
      expect(undo(view)).toBe(true);
      expect(markdownSlice(view.state)).toBe(original);
      expect(redo(view)).toBe(true);
      expect(markdownSlice(view.state)).toBe(mark + "one" + mark);
      view.dispatch({ changes: { from: 0, to: 3 } });
      expect(markdownSlice(view.state)).toBe("");
    });
  }

  it("removes italics in the middle without losing bold or changing words", () => {
    const view = editor("one two three");
    toggleStyle(view, "italic");
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    toggleStyle(view, "bold");
    toggleStyle(view, "italic");
    expect(markdownSlice(view.state)).toBe("*one* **two** *three*");
    undo(view);
    expect(markdownSlice(view.state)).toBe("*one **two** three*");
  });

  it("reopens multiple paragraphs and literal punctuation", () => {
    const view = editor("first\n\nsecond *literal*");
    toggleStyle(view, "italic");
    const saved = readInline(markdownSlice(view.state));
    expect(saved.text).toBe(view.state.doc.toString());
    expect(saved.spans).toEqual([{ from: 0, to: 5, kind: "italic" }, { from: 7, to: saved.text.length, kind: "italic" }]);
  });
});
