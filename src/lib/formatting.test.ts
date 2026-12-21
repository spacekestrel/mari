// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { displayProse } from "./inlineMarkdown";
import { inlineStyles, markdownSlice, preserveFormatSelection, readInline, toggleBlockStyle, toggleStyle } from "./inlineStyles";
import { proseLanguage } from "./proseLanguage";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

function editor(markdown = "A passage", anchor = 2, head = 9) {
  const { text, spans } = readInline(markdown);
  const view = new EditorView({
    parent: document.body, doc: text, selection: { anchor, head },
    extensions: [inlineStyles(spans), preserveFormatSelection, proseLanguage()],
  });
  views.push(view);
  view.focus();
  return view;
}

const frame = () => new Promise(resolve => requestAnimationFrame(resolve));

it("renders bold at the bundled bold weight even when the prose font is light", () => {
  const view = editor();
  view.scrollDOM.style.fontWeight = "300";
  toggleStyle(view, "bold");
  const strong = view.contentDOM.querySelector("strong")!;
  expect(getComputedStyle(strong).fontWeight).toBe("700");
  expect(markdownSlice(view.state)).toBe("A **passage**");
});

it("preserves a backward selection across repeated formatting and a delayed WebKit collapse", async () => {
  const view = editor("A passage", 9, 2);
  for (const kind of ["bold", "italic", "strike"] as const) {
    toggleStyle(view, kind);
    view.dispatch({ selection: { anchor: 2 }, userEvent: "select" });
    await frame();
    expect(view.state.selection.main).toMatchObject({ anchor: 9, head: 2 });
    await frame();
  }
  expect(view.contentDOM.querySelector("strong")?.textContent).toBe("passage");
  expect(view.contentDOM.querySelector("em")?.textContent).toBe("passage");
  expect(view.contentDOM.querySelector("del")?.textContent).toBe("passage");
});

it.each(["pointerdown", "keydown", "beforeinput"])("lets %s move the caret immediately after formatting", async type => {
  const view = editor();
  toggleStyle(view, "bold");
  view.contentDOM.dispatchEvent(new Event(type, { bubbles: true }));
  view.dispatch({ selection: { anchor: 9 } });
  await frame();
  await frame();
  expect(view.state.selection.main.empty).toBe(true);
});

it.each([["heading1", "# "], ["heading2", "## "], ["quote", "> "]] as const)(
  "shows %s without syntax and keeps the selected bold words through a round trip", async (block, prefix) => {
    const view = editor("A **passage**", 9, 2);
    toggleBlockStyle(view, block);
    expect(view.contentDOM.textContent).toBe("A passage");
    expect(view.state.selection.main).toMatchObject({ anchor: 9 + prefix.length, head: 2 + prefix.length });
    const saved = markdownSlice(view.state);
    expect(saved).toBe(prefix + "A **passage**");
    const reopened = editor(saved);
    expect(reopened.contentDOM.textContent).toBe("A passage");
    expect(reopened.contentDOM.querySelector("strong")?.textContent).toBe("passage");
    toggleBlockStyle(view, block);
    expect(markdownSlice(view.state)).toBe("A **passage**");
  },
);

it("previews real headings and quotes while preserving literal markers and inline styles", () => {
  const preview = displayProse("# A **title**\n\n## Scene\n\n> *Words*\n\nA # sign\n\n```\n# code\n```");
  expect(preview.text).toBe("A title\n\nScene\n\nWords\n\nA # sign\n\n```\n# code\n```");
  expect(preview.runs).toContainEqual({ text: "title", styles: ["bold"], block: "heading1" });
  expect(preview.runs).toContainEqual({ text: "Words", styles: ["italic"], block: "quote" });
});
