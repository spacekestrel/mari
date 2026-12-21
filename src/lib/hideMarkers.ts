import { Decoration, ViewPlugin, EditorView, type DecorationSet } from "@codemirror/view";
import { draftSlotAt } from "./draftSlot";
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";

/**
 * Hides Markdown's punctuation so prose reads as prose.
 *
 * `**bold**` is drawn bold with no asterisks, `# Chapter` as a heading with
 * no hash. The characters stay in the file untouched: this only stops them
 * being drawn, so a `.mari` renamed to `.zip` still holds plain Markdown.
 *
 * The markers are hidden all the time, never revealed. That means the cursor
 * must not be able to get inside them, which is what the atomic ranges below
 * are for: arrow keys step over a hidden `**` in one go, and backspace takes
 * the whole marker rather than eating one invisible character at a time.
 * Formatting is added and removed through the bar over the selection, not by
 * typing the punctuation by hand.
 */

/** Syntax-tree nodes that are punctuation rather than prose. */
const MARKS = new Set([
  "EmphasisMark", // * and _ around italic and bold
  "StrikethroughMark", // ~~
  "HeaderMark", // # and the space after it
  "QuoteMark", // >
  "CodeMark", // `
  "LinkMark", // [ ] ( )
]);

export function isMarkerNode(name: string): boolean {
  return MARKS.has(name);
}

/**
 * Parts of a link that aren't the words you read: the address and the
 * optional title. Hiding the brackets alone left `[the docs](https://...)`
 * showing as `the docshttps://...`, with the address jammed against the text.
 */
const LINK_INNARDS = new Set(["URL", "LinkTitle"]);

/**
 * Whether this node is punctuation or plumbing rather than prose.
 *
 * The address is only hidden inside a real link. A bare `<https://example.com>`
 * autolink is nothing but its address, so hiding that would leave an empty
 * space where the link was.
 */
export function isHidden(name: string, parentName: string | null): boolean {
  if (MARKS.has(name)) return true;
  return LINK_INNARDS.has(name) && (parentName === "Link" || parentName === "Image");
}

/** How far the hidden run should reach, swallowing the space after `#` or `>`. */
export function markEnd(following: string, name: string, to: number): number {
  if (name !== "HeaderMark" && name !== "QuoteMark") return to;
  const spaces = following.match(/^ +/)?.[0].length ?? 0;
  return to + spaces;
}

/** A rule down the left of a quoted passage, the way a quote is usually set. */
const quoteLine = Decoration.line({ class: "cm-quoted" });

/**
 * A chapter title, centred the way a printed one is.
 *
 * On the line rather than the text: alignment belongs to the line box, and the
 * highlight style can only reach the words. Only in a `.mari` chapter: a `.md`
 * file is a document of some other kind, and centring its headings would be an
 * opinion nobody asked for.
 */
const titleLine = Decoration.line({ class: "cm-chapter-title" });

interface Built {
  /** Hidden punctuation. Also what the cursor treats as atomic. */
  markers: DecorationSet;
  /** Everything drawn, including the quote rule. */
  all: DecorationSet;
}

function buildDecorations(state: EditorState, view: EditorView): Built {
  const slot = draftSlotAt(state);
  const hidden: { from: number; to: number; value: Decoration }[] = [];
  const lines: { from: number; to: number; value: Decoration }[] = [];

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        // A hidden heading or quote marker at the start of the passage
        // would compete with the whole-panel replacement at that offset.
        if (slot && node.from >= slot.from && node.to <= slot.to && node.name !== "Document") return false;
        if (node.name === "ATXHeading1") {
          lines.push({
            from: state.doc.lineAt(node.from).from,
            to: state.doc.lineAt(node.from).from,
            value: titleLine,
          });
          return;
        }
        if (node.name === "Blockquote") {
          // Marked line by line: a quote can run over several lines, and the
          // rule has to reach down all of them.
          for (let pos = node.from; pos <= node.to; ) {
            const line = state.doc.lineAt(pos);
            lines.push({ from: line.from, to: line.from, value: quoteLine });
            if (line.to >= node.to) break;
            pos = line.to + 1;
          }
          return;
        }
        if (!isHidden(node.name, node.node.parent?.name ?? null)) return;
        // `#` and `>` are their own node, but the space after them isn't.
        // Leaving it draws every heading and quote one space indented.
        const end = markEnd(state.doc.sliceString(node.to, node.to + 4), node.name, node.to);
        if (end > node.from) hidden.push({ from: node.from, to: end, value: Decoration.replace({}) });
      },
    });
  }

  // Sorted rather than built in order: line decorations and replacements are
  // discovered as the tree is walked, not left to right.
  return {
    markers: Decoration.set(hidden, true),
    all: Decoration.set([...hidden, ...lines], true),
  };
}

/**
 * Markdown punctuation, hidden.
 *
 * Only worth applying to `.mari` documents. A `.md` file is Markdown that the
 * writer opened as Markdown, and hiding its syntax there would be presumptuous.
 */
export function hideMarkers(): Extension {
  const plugin = ViewPlugin.fromClass(
    class {
      built: Built;

      constructor(view: EditorView) {
        this.built = buildDecorations(view.state, view);
      }

      update(update: {
        docChanged: boolean;
        viewportChanged: boolean;
        startState: EditorState;
        view: EditorView;
        state: EditorState;
      }) {
        const before = draftSlotAt(update.startState);
        const after = draftSlotAt(update.state);
        if (update.docChanged || update.viewportChanged || before?.from !== after?.from || before?.to !== after?.to) {
          this.built = buildDecorations(update.state, update.view);
        }
      }
    },
    { decorations: (v) => v.built.all },
  );

  return [
    plugin,
    // Makes each hidden marker a single obstacle to the cursor rather than a
    // run of invisible characters to walk through one at a time. Only the
    // markers: the quote rule is a whole line, and making lines atomic would
    // stop the cursor entering them at all.
    EditorView.atomicRanges.of((view) => view.plugin(plugin)?.built.markers ?? Decoration.none),
    EditorView.theme({
      ".cm-quoted": {
        borderLeft: "3px solid var(--color-border)",
        paddingLeft: "0.85em",
        marginLeft: "1px",
      },
      ".cm-chapter-title": { textAlign: "center" },
    }),
  ];
}
