// @vitest-environment jsdom
import { markdownSlice, toggleBlockStyle, toggleStyle } from "$lib/inlineStyles";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import Page from "./+page.svelte";
import { packMariBundle, unpackMariBundle } from "$lib/mariBundle";
import { fingerprint } from "$lib/setAside";
import { deletePreference } from "$lib/deletePreference.svelte";
import type { FsEntry } from "$lib/platform";

const files = new Map<string, Uint8Array>();
const read = vi.fn(async (entry: FsEntry) => files.get(entry.path)!);
const save = vi.fn(async (file: { handle: string }, data: Uint8Array) => {
  files.set(file.handle, data);
});
const close = vi.fn();
vi.mock("$lib/platform/os", () => ({ isTauriDesktop: () => true }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: close }),
}));

vi.mock("$lib/platform", async (original) => ({
  ...await original<typeof import("$lib/platform")>(),
  getFileSystemAdapter: async () => ({
    kind: "tauri",
    readDir: async () => Array.from(files.keys(), (path) => ({
      name: path.split("/").pop(), path, kind: "file", handle: path,
    })),
    readBinaryFile: read,
    saveBinary: save,
    chooseSaveTarget: async () => ({ name: "backup.mari", handle: "/backup.mari" }),
    deleteEntry: async (entry: FsEntry) => files.delete(entry.path),
  }),
}));
vi.mock("$lib/appNews.svelte", () => ({ appNews: { refresh() {} } }));

const first = "/book/first.mari";
const second = "/book/second.mari";
const third = "/book/third.mari";
const chapter = (text: string, id: string) => packMariBundle({
  text,
  highlights: [{ id, from: 0, to: text.length, stateId: "rewrite" }],
  notes: { [id]: `${id} note` },
  drafts: { [id]: `${id} draft` },
  history: {},
});

let page: ReturnType<typeof mount>;
function editor() {
  return EditorView.findFromDOM(document.querySelector(".cm-content")!)!;
}
function row(path: string) {
  return [...document.querySelectorAll<HTMLElement>(".row")]
    .find((el) => el.querySelector(".name")?.textContent === path.split("/").pop())!;
}
async function open(path: string) {
  const previous = document.querySelector(".cm-content");
  row(path).click();
  await vi.waitFor(() => {
    expect(document.querySelector(".cm-content")).toBeTruthy();
    expect(document.querySelector(".cm-content")).not.toBe(previous);
  }, { interval: 5 });
}
async function start() {
  page = mount(Page, { target: document.body });
  await vi.waitFor(() => expect(document.querySelector(".cm-content")).toBeTruthy(), { interval: 5 });
}

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom has no layout engine. Keep the real Svelte components and editor.
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  files.clear();
  files.set(first, chapter("Delete me", "A"));
  files.set(second, chapter("Same words", "B"));
  files.set(third, chapter("Same words", "C"));
  localStorage.clear();
  localStorage.setItem("mari-last-session", JSON.stringify({ folderPath: "/book", filePath: first }));
  deletePreference.set(true);
});

afterEach(async () => {
  if (page) await unmount(page);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("deletes the active chapter with an edit pending, then opens and saves two other chapters", async () => {
  await start();
  editor().dispatch({ changes: { from: 0, insert: "pending" } });
  row(first).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  await tick();
  document.querySelector<HTMLButtonElement>(".item.danger")!.click();
  await vi.waitFor(() => expect(document.querySelector(".cm-content")).toBeNull());
  expect(files.has(first)).toBe(false);
  await open(second);
  expect(editor().state.doc.toString()).toBe("Same words");
  await open(third);
  expect(undo(editor())).toBe(false);
  window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, code: "KeyS" }));
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  expect(unpackMariBundle(files.get(third)!)).toMatchObject({
    text: "Same words", highlights: [{ id: "C" }], drafts: { C: "C draft" }, notes: { C: "C note" },
  });
  expect(JSON.parse(localStorage.getItem("mari-unsaved-chapters")!)).toEqual({});
});

it("opens a long rewrite at its first line, overriding a pending chapter scroll only once", async () => {
  const intro = "Before the passage.\n\n";
  const passage = "Original passage.\n".repeat(50);
  const draft = "Saved draft.\n".repeat(80);
  files.set(first, packMariBundle({
    text: intro + passage + "Afterwards.",
    highlights: [{ id: "A", from: intro.length, to: intro.length + passage.length - 1, stateId: "rewrite" }],
    drafts: { A: draft }, notes: {}, history: {},
  }));
  localStorage.setItem("mari-places", JSON.stringify({ [first]: { cursor: intro.length + 5, top: 0 } }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await start();
  const scroll = vi.spyOn(EditorView, "scrollIntoView");
  editor().contentDOM.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, key: "Enter", bubbles: true }));
  await tick();
  const box = EditorView.findFromDOM(document.querySelector(".cm-draft-slot .cm-content")!)!;
  expect(document.activeElement).toBe(box.contentDOM);
  expect(box.state.doc.toString()).toBe(draft);
  expect([box.state.selection.main.from, box.state.selection.main.to]).toEqual([0, 0]);
  expect(scroll).toHaveBeenCalledWith(intro.length, expect.objectContaining({ y: "start" }));

  box.dispatch(box.state.update({ selection: { anchor: box.state.doc.length } }));
  box.dispatch(box.state.replaceSelection("Still editing"));
  await tick();
  await vi.advanceTimersByTimeAsync(350);
  expect(scroll).toHaveBeenCalledTimes(1);
  expect(box.state.selection.main.from).toBe(box.state.doc.length);
});

it("keeps the last keystroke and in-passage rewrite when switching immediately", async () => {
  await start();
  editor().contentDOM.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, key: "Enter", bubbles: true }));
  await tick();
  const box = EditorView.findFromDOM(document.querySelector(".cm-draft-slot .cm-content")!)!;
  expect(box.state.doc.toString()).toBe("A draft");
  box.dispatch({ changes: { from: 0, to: box.state.doc.length, insert: "Unfinished rewrite" } });
  await open(second);
  editor().dispatch({ changes: { from: 0, insert: "Last edit. " } });
  await open(first);
  const stored = JSON.parse(localStorage.getItem("mari-unsaved-chapters")!);
  const held = (path: string) => unpackMariBundle(Uint8Array.from(atob(stored[path].bytes), c => c.charCodeAt(0)));
  expect(held(first).drafts).toEqual({ A: "Unfinished rewrite" });
  expect(held(second).text).toBe("Last edit. Same words");
  await open(second);
  expect(editor().state.doc.toString()).toBe("Last edit. Same words");
});

it("keeps an empty copy for recovery without letting it blank this or the next chapter", async () => {
  const broken = packMariBundle({
    text: "", highlights: [{ from: 0, to: 1629, stateId: "rewrite", id: "old" }],
    worked: [{ from: 0, to: 1629, id: "old" }], drafts: { old: "Keep this" }, notes: {}, history: {},
  });
  const copy = { base: fingerprint(files.get(first)!), bytes: btoa(String.fromCharCode(...broken)) };
  localStorage.setItem("mari-unsaved-chapters", JSON.stringify({ [first]: copy }));
  await start();
  expect(editor().state.doc.toString()).toBe("Delete me");
  expect(document.querySelector(".status-bar button")).toBeTruthy();
  await open(second);
  expect(editor().state.doc.toString()).toBe("Same words");
  const stored = JSON.parse(localStorage.getItem("mari-unsaved-chapters")!);
  expect(stored[first]).toBeUndefined();
  expect(Object.values(stored)).toContainEqual(copy);
  await open(first);
  document.querySelector<HTMLButtonElement>(".status-bar button")!.click();
  await vi.waitFor(() => expect(files.get("/backup.mari")).toEqual(broken));
  expect(unpackMariBundle(files.get(first)!).text).toBe("Delete me");
});

it("ignores a slow read that finishes after another chapter was chosen", async () => {
  await start();
  let complete!: (data: Uint8Array) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  row(second).click();
  await tick();
  await open(third);
  complete(chapter("Late words", "late"));
  await tick();
  expect(editor().state.doc.toString()).toBe("Same words");
  expect(JSON.parse(localStorage.getItem("mari-last-session")!).filePath).toBe(third);
});

it("keeps edits made during a save when switching and restarting", async () => {
  await start();
  let finish!: () => void;
  save.mockImplementationOnce((file, data) => new Promise(resolve => {
    finish = () => {
      files.set(file.handle, data);
      resolve();
    };
  }));
  editor().dispatch({ changes: { from: 0, insert: "Saved. " } });
  window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, code: "KeyS" }));
  await vi.waitFor(() => expect(save).toHaveBeenCalled());
  editor().dispatch({ changes: { from: 0, insert: "Unsaved. " } });
  const switching = open(second);
  finish();
  await switching;
  expect(unpackMariBundle(files.get(first)!).text).toBe("Saved. Delete me");
  expect(editor().state.doc.toString()).toBe("Same words");
  editor().dispatch({ changes: { from: 0, insert: "Before closing. " } });
  await close.mock.calls[0][0]({ preventDefault: vi.fn() });
  await unmount(page);
  await start();
  expect(editor().state.doc.toString()).toBe("Before closing. Same words");
  await open(first);
  expect(editor().state.doc.toString()).toBe("Unsaved. Saved. Delete me");
});

it("keeps a formatting-only change with its note, draft and highlight on reopen", async () => {
  files.set(first, chapter("*Delete* me", "A"));
  await start();
  expect(editor().state.doc.toString()).toBe("Delete me");
  editor().dispatch({ selection: { anchor: 7, head: 9 } });
  toggleStyle(editor(), "bold");
  await open(second);
  await open(first);
  expect(markdownSlice(editor().state)).toBe("*Delete* **me**");
  window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, code: "KeyS" }));
  await vi.waitFor(() => expect(unpackMariBundle(files.get(first)!)).toMatchObject({
    text: "*Delete* **me**", notes: { A: "A note" }, drafts: { A: "A draft" },
    highlights: [{ id: "A", from: 0, to: 15 }],
  }));
});

it("compares formatted words and saves both the replacement and the previous wording", async () => {
  files.set(first, chapter("*Delete* me", "A"));
  await start();
  editor().contentDOM.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, key: "Enter", bubbles: true }));
  await tick();
  const draft = EditorView.findFromDOM(document.querySelector(".cm-draft-slot .cm-content")!)!;
  draft.dispatch({ selection: { anchor: 0, head: draft.state.doc.length } });
  toggleStyle(draft, "bold");
  const advance = async () => {
    document.querySelector<HTMLButtonElement>(".cm-draft-slot .btn.go")!.click();
    await tick();
  };
  await advance();
  expect(document.querySelector(".cm-draft-slot .old .italic")?.textContent).toBe("Delete");
  expect(Array.from(document.querySelectorAll(".cm-draft-slot .new .bold"), el => el.textContent).join("")).toBe("A draft");
  await advance();
  expect(markdownSlice(editor().state)).toBe("**A draft**");
  window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, code: "KeyS" }));
  await vi.waitFor(() => expect(unpackMariBundle(files.get(first)!)).toMatchObject({
    text: "**A draft**", history: { A: [{ text: "*Delete* me" }] },
  }));
});

it("stops repeated undo at the current chapter and blocks page history after focus moves", async () => {
  await start();
  editor().dispatch({ changes: { from: 0, insert: "First chapter only" } });
  await open(second);
  const view = editor();
  view.focus();
  view.dispatch({ changes: { from: 0, insert: "Second edit " } });
  function press(target: HTMLElement, key = "z", code = "KeyZ", shiftKey = false) {
    return target.dispatchEvent(new KeyboardEvent("keydown", {
      key, code, ctrlKey: true, repeat: true, shiftKey, bubbles: true, cancelable: true,
    }));
  }
  function historyEvent(target: HTMLElement, inputType: string) {
    return target.dispatchEvent(new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true }));
  }
  for (let i = 0; i < 100; i++) expect(press(view.contentDOM)).toBe(false);
  expect(view.state.doc.toString()).toBe("Same words");
  expect(historyEvent(view.contentDOM, "historyRedo")).toBe(false);
  expect(view.state.doc.toString()).toBe("Second edit Same words");
  expect(historyEvent(view.contentDOM, "historyUndo")).toBe(false);
  const button = document.querySelector("button")!;
  button.focus();
  expect(press(button)).toBe(false);
  expect(press(button, "я")).toBe(false);
  expect(press(button, "Z", "KeyZ", true)).toBe(false);
  expect(press(button, "y", "KeyY")).toBe(false);
  expect(historyEvent(document.body, "historyUndo")).toBe(false);
  expect(historyEvent(button, "historyRedo")).toBe(false);
  expect(view.state.doc.toString()).toBe("Same words");
  const note = document.createElement("textarea");
  document.body.append(note);
  try {
    expect(press(note)).toBe(true);
    expect(historyEvent(note, "historyUndo")).toBe(true);
  } finally {
    note.remove();
  }
});

it("leaves vertical and diagonal touchpad movement to the browser with a whole draft selected", async () => {
  const text = "Long passage.\n".repeat(100);
  files.set(first, packMariBundle({
    text, drafts: { A: text }, history: {}, notes: {},
    highlights: [{ id: "A", from: 0, to: text.length, stateId: "rewrite" }],
  }));
  await start();
  const chapter = editor();
  const scroller = chapter.scrollDOM;
  chapter.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, key: "Enter", bubbles: true }));
  await tick();
  const draft = EditorView.findFromDOM(document.querySelector(".cm-draft-slot .cm-content")!)!;
  draft.dispatch({ selection: { anchor: 0, head: text.length } });
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  await frame();
  await frame();
  scroller.scrollTop = 500;
  for (const [deltaX, deltaY] of [[0, 31], [37, 31], [0, -31], [-37, -31]]) {
    const start = scroller.scrollTop;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX, deltaY });
    expect(draft.contentDOM.dispatchEvent(event)).toBe(true);
    expect(scroller.scrollTop).toBe(start);
    // jsdom has no native scrolling. Apply the browser's movement and
    // check that no pending layout callback rewinds it on the next frame.
    scroller.scrollTop += deltaY;
    scroller.dispatchEvent(new Event("scroll"));
    await frame();
    expect(scroller.scrollTop).toBe(start + deltaY);
    expect(draft.state.selection.main.from).toBe(0);
    expect(draft.state.selection.main.to).toBe(text.length);
  }
});

it("ends a missed mouse release when scrolling over Compare without clearing selected words", async () => {
  await start();
  const chapter = editor();
  chapter.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, key: "Enter", bubbles: true }));
  await tick();
  document.querySelector<HTMLButtonElement>(".cm-draft-slot .btn.go")!.click();
  await tick();
  const band = document.querySelector<HTMLElement>(".cm-draft-slot .old .band-text")!;
  band.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, buttons: 1 }));
  window.getSelection()!.selectAllChildren(band);
  const selected = window.getSelection()!.toString();
  expect(selected).toBe("Delete me");
  const stop = vi.fn();
  document.addEventListener("mousemove", stop);
  try {
    chapter.scrollDOM.scrollTop = 500;
    const wheel = (buttons: number, deltaY: number) =>
      band.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, buttons, deltaY }));
    expect(wheel(1, 10)).toBe(true);
    expect(stop).not.toHaveBeenCalled();
    expect(wheel(0, -150)).toBe(true);
    expect(wheel(0, 100)).toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(chapter.scrollDOM.scrollTop).toBe(500);
    expect(window.getSelection()!.toString()).toBe(selected);
  } finally {
    document.removeEventListener("mousemove", stop);
  }
});

it("edits a heading in Rewrite, compares it without hashes, and restores the formatted draft", async () => {
  files.set(first, packMariBundle({
    text: "# Old title", drafts: { A: "A new title" }, notes: {}, history: {},
    highlights: [{ id: "A", from: 0, to: 11, stateId: "rewrite" }],
  }));
  await start();
  const chapter = editor();
  chapter.dispatch({ selection: { anchor: 3 } });
  chapter.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, key: "Enter", bubbles: true }));
  await tick();
  const draft = EditorView.findFromDOM(document.querySelector(".cm-draft-slot .cm-content")!)!;
  draft.dispatch({ selection: { anchor: 2, head: 5 } });
  toggleStyle(draft, "bold");
  toggleBlockStyle(draft, "heading1");
  expect(draft.contentDOM.querySelector(".cm-chapter-title")?.textContent).toBe("A new title");
  expect(markdownSlice(draft.state)).toBe("# A **new** title");
  document.querySelector<HTMLButtonElement>(".cm-draft-slot .btn.go")!.click();
  await tick();
  for (const side of ["old", "new"]) {
    const band = document.querySelector(".cm-draft-slot ." + side + " .band-text")!;
    expect(band.textContent).not.toContain("#");
    expect(band.querySelector(".heading")).toBeTruthy();
  }
  expect(document.querySelector(".cm-draft-slot .new .bold")?.textContent).toBe("new");
  document.querySelector<HTMLButtonElement>(".cm-draft-slot .btn.go")!.click();
  await tick();
  expect(markdownSlice(chapter.state)).toBe("# A **new** title");
  expect(chapter.contentDOM.querySelector(".cm-chapter-title")?.textContent).toBe("A new title");
});
