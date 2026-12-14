import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";

/**
 * Putting the drafting panel where the passage is.
 *
 * The panel used to be a slab pinned to the right-hand edge, which meant the
 * words you were replacing and the words you were writing sat at opposite ends
 * of the window. Now the passage's own place in the column holds the draft: the
 * prose above and below closes around it, and you write where the old wording
 * stood.
 *
 * Done by handing the passage's range to CodeMirror as something to replace
 * with a piece of DOM, so the editor lays the panel out as part of the chapter
 * rather than on top of it. Nothing here knows what the panel contains — the
 * caller builds that and passes the element in.
 */

/** The passage to stand the panel in, or null to give the prose back. */
export const setDraftSlot = StateEffect.define<{
  from: number;
  to: number;
  dom: HTMLElement;
} | null>();

/**
 * The panel, as far as the editor is concerned: an opaque lump of DOM standing
 * where some text was.
 */
class SlotWidget extends WidgetType {
  constructor(readonly dom: HTMLElement) {
    super();
  }

  /**
   * Compared by the element itself. The panel is built once when it opens and
   * handed over whole, so the same element means the same panel, and CodeMirror
   * leaves it alone through every redraw — which it must, or the half-typed
   * draft inside would be thrown away and rebuilt.
   */
  eq(other: SlotWidget): boolean {
    return other.dom === this.dom;
  }

  toDOM(): HTMLElement {
    return this.dom;
  }

  /**
   * The panel handles its own typing, clicking and selecting. Without this the
   * editor would treat a click in the draft box as a click in the chapter and
   * move the cursor out from under it.
   */
  ignoreEvent(): boolean {
    return true;
  }

  /** Measured rather than guessed: the panel's height depends on the draft. */
  get estimatedHeight(): number {
    return -1;
  }

  /**
   * The element belongs to the caller, which mounts and unmounts it. Left to
   * destroy it here, the panel would be torn down on any redraw that happened
   * to replace the widget.
   */
  destroy(): void {}
}

const slotField = StateField.define<{ from: number; to: number; dom: HTMLElement } | null>({
  create() {
    return null;
  },
  update(slot, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setDraftSlot)) return effect.value;
    }
    if (!slot) return null;
    // The chapter can still be edited behind the panel, so the passage it
    // stands in has to travel with the text like any other range.
    const from = tr.changes.mapPos(slot.from, 1);
    const to = tr.changes.mapPos(slot.to, -1);
    return to > from ? { ...slot, from, to } : null;
  },
});

const slotDecorations = EditorView.decorations.compute([slotField], (state) => {
  const slot = state.field(slotField);
  if (!slot) return Decoration.none;
  return Decoration.set([
    Decoration.replace({ widget: new SlotWidget(slot.dom) }).range(slot.from, slot.to),
  ]);
});

/**
 * Keeps the cursor out of the replaced passage, so arrowing through the
 * chapter steps over the panel instead of disappearing inside it.
 */
const slotIsAtomic = EditorView.atomicRanges.of((view) => {
  const slot = view.state.field(slotField, false);
  if (!slot) return Decoration.none;
  return Decoration.set([Decoration.replace({}).range(slot.from, slot.to)]);
});

/**
 * The passage the panel is standing in, if it is open.
 *
 * Anything drawn down the side of the chapter needs this: the panel folds a
 * passage's lines into one, so a mark spanning several of them has to be drawn
 * against the single line that is left.
 */
export function draftSlotAt(state: EditorState): { from: number; to: number } | null {
  const slot = state.field(slotField, false);
  return slot ? { from: slot.from, to: slot.to } : null;
}

export function draftSlot(): Extension {
  return [
    slotField,
    slotDecorations,
    slotIsAtomic,
    EditorView.theme({
      /**
       * The panel is laid out by the editor, so it has to behave like a line of
       * prose: full width of the column, and no part of the chapter's own text
       * styling leaking into it.
       */
      ".cm-draft-slot": {
        display: "block",
        width: "100%",
        /* The chapter's line-height and indent belong to prose, not to a
           panel. Zeroed rather than normalised: the line this stands in would
           otherwise keep a text line's worth of leading around the panel, and
           the bracket drawn against that line showed it as empty space above
           and below. The panel sets its own inside. */
        lineHeight: "0",
        textIndent: "0",
        whiteSpace: "normal",
        cursor: "auto",
      },
    }),
  ];
}
