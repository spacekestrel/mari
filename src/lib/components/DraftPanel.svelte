<script lang="ts">
  import { tick, untrack } from "svelte";
  import { diffWordsWithSpace } from "diff";
  import Icon from "./Icon.svelte";
  import type { ChunkVersion } from "$lib/chunkHistory";
  import { countWords } from "$lib/wordcount";
  import { HIGHLIGHT_STATES, migrateStateId } from "$lib/highlightStates";
  import { i18n, highlightLabel } from "$lib/i18n.svelte";
  import {
    createDraftHistory,
    recordDraftEdit,
    redoDraft,
    undoDraft,
    type DraftHistory,
  } from "$lib/draftHistory";
  import FormatBar from "./FormatBar.svelte";
  import {
    isBlockActive,
    isInlineActive,
    toggleBlock,
    toggleInline,
    type Block,
    type Edit,
    type Inline,
  } from "$lib/markdownFormat";

  interface Props {
    originalText: string; // the chunk's current live text
    history: ChunkVersion[];
    // "write" opens straight into drafting (Tweak/Rewrite/Expand/Unsure);
    // "history" opens straight into the version list with no drafting offered
    // (Good/Cut: the mark means "decided," but past history still browsable).
    startMode: "write" | "history";
    /**
     * `keepState` says what the passage should be left marked as: null clears
     * it, a state id re-marks it, and "keep" leaves whatever is already there.
     */
    onReplace: (newText: string, keepState: string | null | "keep") => void;
    onClose: () => void;
    /**
     * Called when the panel changes height. The editor lays the panel out as
     * part of the chapter, so when it grows the editor has to be told, or the
     * prose below goes on sitting where the shorter panel used to end.
     */
    onResize?: () => void;
    /**
     * What the passage is marked as. The panel wears its colour down its edge,
     * so there is no doubt which passage is open while the prose behind it is
     * scrolled away. Empty for a passage opened by its bracket, which has no
     * mark left to show.
     */
    stateId?: string;
    /**
     * A rewrite left part-written last time this passage was open, if there
     * was one. The box opens on this instead of the passage's own words, so
     * coming back to a chapter puts you where you stopped.
     */
    savedDraft?: string | null;
    /**
     * Called as the draft changes, with null once it matches the passage
     * again. The caller keeps it with the chapter, so leaving the file and
     * coming back doesn't lose it.
     */
    onDraftChange?: (text: string | null) => void;
  }

  let {
    originalText,
    history,
    startMode,
    onReplace,
    onClose,
    onResize,
    stateId = "",
    savedDraft = null,
    onDraftChange,
  }: Props = $props();

  /** The colour of the mark the open passage carries, if it still carries one. */
  const edgeColor = $derived(
    HIGHLIGHT_STATES.find((state) => state.id === migrateStateId(stateId))?.solid,
  );

  /** The mark's name, for the rail. Absent on a passage opened by its bracket. */
  const markLabel = $derived(
    edgeColor
      ? (() => {
          const state = HIGHLIGHT_STATES.find((s) => s.id === migrateStateId(stateId));
          return state ? highlightLabel(state.id, state.label) : null;
        })()
      : null,
  );

  /**
   * Whether the words being replaced are unfolded above the draft.
   *
   * Closed to begin with. In place means the old wording is no longer on the
   * page, and most of the time that is the point — but checking what you are
   * replacing should never cost more than one click.
   */
  let showWas = $state(false);

  type Mode = "write" | "compare" | "history";
  // Deliberate one-time snapshots. This component is fully remounted for
  // each chunk (the caller always passes through draftPanel=null in between),
  // so props changing later shouldn't retroactively reset in-progress state.
  let mode = $state<Mode>(untrack(() => startMode));
  let viewingVersion = $state<ChunkVersion | null>(null);

  /**
   * Whether two wordings are on screen side by side, which is the only time
   * the panel wants more room than the prose column gives it.
   */
  const sideBySide = $derived(mode === "compare" || (mode === "history" && viewingVersion !== null));

  /**
   * The draft and its undo trail, held as one thing: the trail is the draft's
   * own, and keeping them together is what lets Ctrl+Z still work after a trip
   * through Compare, which takes the box off screen and builds a new one.
   *
   * The caret starts at the end of the text, which is where a writer reading
   * the passage back would carry on from.
   */
  let edits = $state<DraftHistory>(
    untrack(() => {
      const start = savedDraft ?? originalText;
      return createDraftHistory({ text: start, from: start.length, to: start.length });
    }),
  );
  const draftText = $derived(edits.present.text);

  /** The box itself, so undo can put the caret back where the words changed. */
  let draftBox = $state<HTMLTextAreaElement | null>(null);

  /** The panel itself, which takes the focus when there is no box to type in. */
  let slotEl = $state<HTMLDivElement | null>(null);

  /**
   * Puts the caret in the box whenever the draft comes on screen: opening the
   * panel, and coming back from Compare with Keep tweaking. Both are the
   * writer asking to write, so the box should be ready for them.
   *
   * It is also what keeps Ctrl+Z within reach. The panel only hears a key
   * while the focus is somewhere inside it, and Keep tweaking removes the very
   * button that was clicked, which left the focus on the page body, and the
   * draft with no undo, in exactly the place it was most wanted.
   *
   * Reads `edits` untracked: the caret is restored to where it last stood, and
   * this must not run again on every keystroke and fight for it.
   */
  $effect(() => {
    if (mode !== "write") {
      // Comparing and the version list have no box to type in, so the panel
      // itself takes the focus. Without it nothing inside the panel is
      // focused, and the panel never hears Esc.
      const panel = slotEl;
      if (panel && !panel.contains(document.activeElement)) panel.focus();
      return;
    }
    const box = draftBox;
    if (!box || box === document.activeElement) return;
    const { from, to } = untrack(() => edits.present);
    box.focus();
    box.setSelectionRange(from, to);
  });

  /**
   * Hands the draft back to the caller to keep with the chapter.
   *
   * Debounced, because this runs on every keystroke and the caller marks the
   * chapter unsaved on each one. Null once the draft matches the passage
   * again: there is nothing to come back to, and keeping an identical copy
   * would show the chapter as having work in it when it has none.
   */
  let reportTimeout: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const text = draftText;
    if (!onDraftChange) return;
    clearTimeout(reportTimeout);
    reportTimeout = setTimeout(() => {
      onDraftChange(text === originalText ? null : text);
    }, 400);
    return () => clearTimeout(reportTimeout);
  });

  /**
   * The box is as tall as the words in it.
   *
   * It stands where a paragraph stood, so it should read like one: a passage
   * of seventy words wants seventy words of room, not a short box with the
   * rest of them scrolled out of sight. Height is cleared before it is
   * measured, because a box already stretched to fit reports its current
   * height rather than what its contents need.
   */
  function fitHeight() {
    const box = draftBox;
    if (box) {
      box.style.height = "auto";
      box.style.height = `${box.scrollHeight}px`;
    }
    onResize?.();
  }

  // Anything that changes how much room the panel wants: the draft itself,
  // the mode, and unfolding the old wording above it.
  $effect(() => {
    draftText;
    mode;
    showWas;
    tick().then(fitHeight);
  });

  function handleDraftInput(event: Event) {
    const box = event.currentTarget as HTMLTextAreaElement;
    edits = recordDraftEdit(
      edits,
      { text: box.value, from: box.selectionStart, to: box.selectionEnd },
      Date.now(),
    );
    // The words under the selection changed, so what the buttons should read
    // as applied may have changed with them.
    refreshFormatState();
  }

  /**
   * Bold, italic and the rest, over a selection in the draft.
   *
   * The same bar the chapter itself uses, and the same rules behind it: a
   * rewrite is Markdown exactly as the prose is, so formatting it is the same
   * job. Kept to the bar rather than given keys of its own, because that is
   * how formatting works everywhere else in Mari.
   *
   * It follows the selected words the way the chapter's own does, which takes
   * some doing over a textarea (see selectionPoint below).
   */
  let formatBar = $state<{ x: number; y: number } | null>(null);
  let formatActive = $state<{ inline: Inline[]; block: Block | null }>({ inline: [], block: null });

  function refreshFormatState() {
    const box = draftBox;
    if (!box) return;
    const text = box.value;
    const from = box.selectionStart;
    const to = box.selectionEnd;
    formatActive = {
      inline: (["bold", "italic", "strike"] as Inline[]).filter((kind) =>
        isInlineActive(text, from, to, kind),
      ),
      block:
        (["heading1", "heading2", "quote"] as Block[]).find((kind) =>
          isBlockActive(text, from, kind),
        ) ?? null,
    };
  }

  /**
   * Everything that decides where a character lands, so the hidden copy below
   * breaks its lines in exactly the same places as the real box.
   */
  const MIRRORED_STYLES = [
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "font-variant",
    "letter-spacing",
    "word-spacing",
    "line-height",
    "text-indent",
    "text-transform",
    "padding-top",
    "padding-right",
    "padding-bottom",
    "padding-left",
    "border-top-width",
    "border-right-width",
    "border-bottom-width",
    "border-left-width",
  ];

  /**
   * Where the selected words sit on screen.
   *
   * A textarea draws its own text and will not say where any of it ended up:
   * there is no range to measure, the way there is over the chapter. So the
   * draft is laid out a second time in a hidden copy of the box, styled down
   * to the font and the wrapping, and the position is read off that.
   *
   * Without this the bar had nowhere to go but a fixed spot at the top of the
   * panel, which sat on the title and the close button and told the writer
   * nothing about which words it was going to act on.
   */
  function selectionPoint(box: HTMLTextAreaElement): { x: number; y: number } | null {
    const style = getComputedStyle(box);
    const mirror = document.createElement("div");
    for (const property of MIRRORED_STYLES) {
      mirror.style.setProperty(property, style.getPropertyValue(property));
    }
    mirror.style.position = "absolute";
    mirror.style.top = "0";
    mirror.style.left = "0";
    mirror.style.visibility = "hidden";
    mirror.style.pointerEvents = "none";
    mirror.style.whiteSpace = "pre-wrap";
    mirror.style.overflowWrap = "break-word";
    mirror.style.boxSizing = "border-box";
    // clientWidth leaves out the border and any scrollbar, which is exactly
    // the width the real text is being wrapped into.
    mirror.style.width = `${box.clientWidth}px`;

    mirror.textContent = box.value.slice(0, box.selectionStart);
    const marker = document.createElement("span");
    // A selection running to the very end has nothing after it to give the
    // span a height, so it is stood up by a single character instead.
    marker.textContent = box.value.slice(box.selectionStart, box.selectionEnd) || ".";
    mirror.appendChild(marker);

    document.body.appendChild(mirror);
    const markerBox = marker.getBoundingClientRect();
    const mirrorBox = mirror.getBoundingClientRect();
    document.body.removeChild(mirror);
    if (markerBox.height === 0) return null;

    const rect = box.getBoundingClientRect();
    return {
      // The first line of a selection spanning several, which is where the
      // writer's eye is and what the chapter's own bar follows.
      x: rect.left + (markerBox.left - mirrorBox.left) + Math.min(markerBox.width, box.clientWidth) / 2,
      y: rect.top + (markerBox.top - mirrorBox.top) - box.scrollTop,
    };
  }

  function showFormatBar() {
    const box = draftBox;
    if (!box || box.selectionStart === box.selectionEnd) {
      formatBar = null;
      return;
    }
    refreshFormatState();

    const point = selectionPoint(box);
    const rect = box.getBoundingClientRect();
    if (!point) {
      formatBar = null;
      return;
    }
    // Selections scrolled out of the box keep the bar at the nearest edge
    // rather than letting it wander off over the rest of the app.
    formatBar = {
      x: point.x,
      y: Math.min(Math.max(point.y, rect.top), rect.bottom),
    };
  }

  /** Deferred: the box hasn't finished moving its selection while the event runs. */
  function showFormatBarSoon() {
    setTimeout(showFormatBar, 0);
  }

  /**
   * Writes a formatting change into the draft through the undo trail, so one
   * Ctrl+Z takes the formatting off again rather than it being the one change
   * in the box that cannot be undone.
   */
  function applyFormatEdit(edit: Edit) {
    const box = draftBox;
    if (!box) return;
    const next = box.value.slice(0, edit.from) + edit.insert + box.value.slice(edit.to);
    edits = recordDraftEdit(edits, { text: next, from: edit.selectFrom, to: edit.selectTo }, Date.now());

    tick().then(() => {
      draftBox?.focus();
      draftBox?.setSelectionRange(edit.selectFrom, edit.selectTo);
      // The same words stay selected, so the bar stays up and can be pressed
      // again, turning italic back off without reselecting.
      showFormatBar();
    });
  }

  function applyInline(kind: Inline) {
    const box = draftBox;
    if (!box) return;
    const edit = toggleInline(box.value, box.selectionStart, box.selectionEnd, kind);
    if (edit) applyFormatEdit(edit);
  }

  function applyBlock(kind: Block) {
    const box = draftBox;
    if (!box) return;
    applyFormatEdit(toggleBlock(box.value, box.selectionStart, kind, box.selectionEnd));
  }

  /**
   * Which editing key was pressed, named so it works on any keyboard.
   *
   * A Latin letter is taken from the character the key produces: on a German
   * keyboard the Z key sits where Y is on a US one, and going by position
   * would turn its undo into a redo. A layout that produces no Latin letter at
   * all (Cyrillic reports Ctrl+Z as "я") is taken from the key's position
   * instead, which is the only thing left to go on.
   */
  function editingKey(event: KeyboardEvent): string | null {
    if (/^[a-z]$/i.test(event.key)) return event.key.toUpperCase();
    return /^Key([A-Z])$/.exec(event.code)?.[1] ?? null;
  }

  /** Moves the draft to another step and puts the caret back with it. */
  async function goToStep(next: DraftHistory | null) {
    if (!next) return;
    edits = next;
    // The box's contents are written by Svelte, so the caret can only be set
    // once that has happened.
    await tick();
    draftBox?.focus();
    draftBox?.setSelectionRange(next.present.from, next.present.to);
  }

  /**
   * Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) over the draft.
   *
   * On the panel rather than the box so it still answers when the focus is on
   * one of the panel's own buttons, and only while the draft is on screen:
   * stepping through text nobody can see would be worse than doing nothing.
   *
   * The key is always taken, never passed on: the textarea's own undo is
   * half-working here, and letting both run would leave the box showing one
   * thing and the trail holding another.
   */
  function handlePanelKeydown(event: KeyboardEvent) {
    /**
     * Escape shuts the panel, in whichever mode it is open — the same thing
     * the X does, and the same key that backs out of everything else in Mari.
     *
     * Stopped here so it goes no further: Escape also leaves focus mode, and
     * one press should do one thing.
     */
    if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (mode !== "write") return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;

    const key = editingKey(event);
    if (key === "Z") {
      event.preventDefault();
      goToStep(event.shiftKey ? redoDraft(edits) : undoDraft(edits));
    } else if (key === "Y" && !event.shiftKey) {
      event.preventDefault();
      goToStep(redoDraft(edits));
    }
  }

  function handleSaveDraft() {
    mode = "compare";
  }

  function handleKeepTweaking() {
    mode = "write";
  }

  /**
   * Replacing means the writer is satisfied, so the mark that asked for the
   * rewrite has done its job and goes. Unless they say otherwise here: a
   * rewrite that still needs another look shouldn't lose its place.
   */
  let keepState = $state<string | null>(null);

  function handleReplace() {
    onReplace(draftText, keepState);
  }

  function handleRestoreVersion(version: ChunkVersion) {
    // Restoring an older wording isn't finishing a rewrite. Whatever mark the
    // passage carries is about where it stands, so it stays as it is.
    onReplace(version.text, "keep");
  }

  function formatTimestamp(iso: string): string {
    try {
      return new Date(iso).toLocaleString(i18n.tag, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
    } catch {
      // Deliberately silent: an unparseable timestamp is shown raw rather than
      // hiding a version the writer might want.
      return iso;
    }
  }

  interface DiffRun {
    text: string;
    changed: boolean;
  }

  function buildDiff(oldText: string, newText: string): { left: DiffRun[]; right: DiffRun[] } {
    const parts = diffWordsWithSpace(oldText, newText);
    const left: DiffRun[] = [];
    const right: DiffRun[] = [];
    for (const part of parts) {
      if (part.removed) left.push({ text: part.value, changed: true });
      else if (part.added) right.push({ text: part.value, changed: true });
      else {
        left.push({ text: part.value, changed: false });
        right.push({ text: part.value, changed: false });
      }
    }
    return { left, right };
  }

  const compareDiff = $derived(mode === "compare" ? buildDiff(originalText, draftText) : null);

  /**
   * How much longer or shorter the rewrite came out.
   *
   * Length is the thing a writer is usually trying to change when they open
   * this panel, whether tightening a flabby paragraph or filling out a thin
   * one, and reading two columns of prose side by side will not tell you
   * whether you managed it.
   */
  const originalWords = $derived(countWords(originalText));
  const draftWords = $derived(countWords(draftText));
  const wordDelta = $derived(draftWords - originalWords);

  const draftLengthNote = $derived(
    wordDelta === 0
      ? i18n.t.draft.sameLength
      : wordDelta > 0
        ? i18n.t.draft.longerBy(wordDelta)
        : i18n.t.draft.shorterBy(-wordDelta),
  );
  const historyDiff = $derived(viewingVersion ? buildDiff(viewingVersion.text, originalText) : null);

  const historyDesc = $derived([...history].reverse());

  /**
   * The mark a wording was carrying when it was retired, for the strip down
   * the side of its row.
   *
   * Run through the rename map first: a version recorded before "Keep" became
   * "Good" still names the old one, and would otherwise show no colour at all
   * rather than the green it was given.
   */
  function versionState(version: ChunkVersion) {
    if (!version.stateId) return undefined;
    const id = migrateStateId(version.stateId);
    return HIGHLIGHT_STATES.find((state) => state.id === id);
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="slot"
  class:wide={sideBySide}
  bind:this={slotEl}
  tabindex="-1"
  style={edgeColor ? `--mark: ${edgeColor}` : ""}
  onkeydown={handlePanelKeydown}
>
  <div class="rail">
    {#if markLabel}
      <span class="mark-chip"><span class="mark-dot"></span>{markLabel}</span>
    {/if}
    {#if mode === "write"}
      <button
        class="ghost"
        aria-expanded={showWas}
        onclick={() => (showWas = !showWas)}
        title={i18n.t.draft.original}
      >
        {i18n.t.draft.original} · {i18n.t.draft.wordCount(originalWords)}
      </button>
    {:else}
      <span>{mode === "compare" ? i18n.t.draft.compare : i18n.t.draft.history}</span>
    {/if}
    <span class="spacer"></span>
    <button class="ghost" onclick={onClose} aria-label={i18n.t.draft.close} title={i18n.t.draft.close}>
      Esc
    </button>
  </div>

  {#if mode === "write"}
    <!-- The words being replaced, folded away until asked for: in place means
         they are no longer on the page, and sometimes you need to see them. -->
    {#if showWas}
      <div class="was">{originalText}</div>
    {/if}

    <!-- Not `bind:value`: every change has to go through the undo trail, so
         the box reads from it rather than writing straight past it. -->
    <textarea
      class="draft"
      bind:this={draftBox}
      value={draftText}
      oninput={handleDraftInput}
      onmouseup={showFormatBarSoon}
      onkeyup={showFormatBarSoon}
      placeholder={i18n.t.draft.placeholder}
    ></textarea>

    <div class="rail foot">
      <span class="tally">{i18n.t.draft.wordCount(draftWords)} · {draftLengthNote}</span>
      <span class="acts">
        {#if history.length > 0}
          <button class="ghost" onclick={() => (mode = "history")}>
            <Icon name="history" size={13} />
            {i18n.t.draft.earlierVersions(history.length)}
          </button>
        {/if}
        <button class="btn go" onclick={handleSaveDraft}>{i18n.t.draft.compare}</button>
      </span>
    </div>
  {:else if mode === "compare" && compareDiff}
    <div class="bands">
      <div class="band old">
        <div class="band-label">
          <span>{i18n.t.draft.original}</span>
          <span class="n">{i18n.t.draft.wordCount(originalWords)}</span>
        </div>
        <div class="band-text">
          {#each compareDiff.left as run, i (i)}
            <span class:removed={run.changed}>{run.text}</span>
          {/each}
        </div>
      </div>

      <div class="band new">
        <div class="band-label">
          <span>{i18n.t.draft.draft}</span>
          <span class="n">{i18n.t.draft.wordCount(draftWords)} · {draftLengthNote}</span>
        </div>
        <div class="band-text">
          {#each compareDiff.right as run, i (i)}
            <span class:added={run.changed}>{run.text}</span>
          {/each}
        </div>
      </div>
    </div>

    <div class="afterwards">
      <span class="after-label">{i18n.t.draft.afterwards}</span>
      <button class="chip" class:chosen={keepState === null} onclick={() => (keepState = null)}>
        {i18n.t.draft.noMark}
      </button>
      {#each HIGHLIGHT_STATES.filter((state) => state.id !== "cut") as state (state.id)}
        <button
          class="chip"
          class:chosen={keepState === state.id}
          onclick={() => (keepState = state.id)}
          title={i18n.t.draft.leaveMarked(highlightLabel(state.id, state.label))}
        >
          <span class="chip-dot" style="background: {state.solid}"></span>
          {highlightLabel(state.id, state.label)}
        </button>
      {/each}
    </div>

    <div class="rail foot">
      <span class="acts">
        <button class="btn" onclick={handleKeepTweaking}>{i18n.t.draft.keepTweaking}</button>
        <button class="btn go" onclick={handleReplace}>{i18n.t.draft.replace}</button>
      </span>
    </div>
  {:else if mode === "history"}
    {#if viewingVersion && historyDiff}
      <button class="ghost back" onclick={() => (viewingVersion = null)}>&larr; {i18n.t.draft.backToList}</button>

      <div class="bands">
        <div class="band old">
          <div class="band-label">
            <span>
              {viewingVersion.kind === "moved" ? i18n.t.draft.beforeMove : i18n.t.draft.selectedVersion}
            </span>
            <span class="n">{formatTimestamp(viewingVersion.createdAt)}</span>
          </div>
          <div class="band-text">
            {#each historyDiff.left as run, i (i)}
              <span class:removed={run.changed}>{run.text}</span>
            {/each}
          </div>
        </div>

        <div class="band new">
          <div class="band-label"><span>{i18n.t.draft.current}</span></div>
          <div class="band-text">
            {#each historyDiff.right as run, i (i)}
              <span class:added={run.changed}>{run.text}</span>
            {/each}
          </div>
        </div>
      </div>

      <!--
        Only where drafting is on offer at all. A passage marked Good, OK for
        now or Cut is a decision, and the panel opens on its history to be read
        rather than acted on: putting an earlier wording back is a rewrite, and
        those marks don't get one. Reached from a drafting mark, the button
        stands, because there the writer asked to change the passage.
      -->
      {#if viewingVersion.kind === "draft" && startMode === "write"}
        <div class="rail foot">
          <span class="acts">
            <button class="btn go" onclick={() => viewingVersion && handleRestoreVersion(viewingVersion)}>
              {i18n.t.draft.restoreVersion}
            </button>
          </span>
        </div>
      {/if}
    {:else}
      {#if startMode === "write"}
        <button class="ghost back" onclick={() => (mode = "write")}>&larr; {i18n.t.draft.backToDraft}</button>
      {/if}
      <ul class="history-list">
        {#each historyDesc as version (version.id)}
          {@const state = versionState(version)}
          <li>
            <button
              class="history-item"
              style={state ? `border-left-color: ${state.solid}` : ""}
              title={state ? highlightLabel(state.id, state.label) : undefined}
              onclick={() => (viewingVersion = version)}
            >
              <span class="history-item-meta">
                <span class="badge" class:moved={version.kind === "moved"}>
                  {version.kind === "moved" ? i18n.t.draft.movedBadge : i18n.t.draft.draftBadge}
                </span>
                <span class="history-item-date">{formatTimestamp(version.createdAt)}</span>
              </span>
              <span class="history-item-preview">{version.text.slice(0, 80)}</span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

{#if mode === "write" && formatBar}
  <FormatBar
    x={formatBar.x}
    y={formatBar.y}
    active={formatActive}
    onInline={applyInline}
    onBlock={applyBlock}
    boundary={draftBox?.getBoundingClientRect().top ?? 8}
  />
{/if}

<style>
  /**
   * The passage's own place in the column, now holding the draft.
   *
   * No card and no shadow: the editor has already laid this out where the
   * words were, so lifting it off the page would undo the whole point. What
   * marks it as live is the mark's colour down the spine and a wash so faint
   * it reads as the paper being warm rather than as a box.
   */
  .slot:focus {
    outline: none;
  }

  /* The host zeroes line-height so the editor's line adds no leading around
     the panel; the panel puts a normal one back for its own contents. */
  .slot {
    line-height: normal;
  }

  .slot {
    --mark: var(--color-border);
    position: relative;
    border-radius: var(--radius);
    /* No spine of its own: the passage already carries the mark's colour as a
       bracket out in the margin, and a second coloured line an inch inside it
       only said the same thing twice. What marks the panel as live is the
       wash, faint enough to read as warm paper rather than as a box. */
    /* Over the paper rather than see-through. The passage's own highlight is
       painted on the line underneath, and that line is only as wide as the
       text column, so a see-through wash showed it as a darker band down the
       middle with paler edges once the panel grew wider than the column. */
    background: color-mix(in srgb, var(--mark) 6%, var(--color-bg));
    /* Padding either side, pulled back out again by the margin, so the words
       inside line up with the prose above and below while the wash runs a
       little wider than the column.
       
       No vertical margin: the bracket in the margin is drawn against the whole
       line this panel sits in, so any space outside the wash showed up as a
       bracket taller than the panel. The breathing room goes inside instead,
       where the wash and the bracket both end at the same place. */
    margin: 0 calc(var(--space-3) * -1);
    padding: 2px var(--space-3);
    font-family: var(--font-ui);
  }

  /**
   * Room to compare in.
   *
   * Half a sixty-character column each leaves both wordings too narrow to read
   * as prose, so the panel reaches into the empty space either side of the
   * column while two of them are on screen. The same amount each way, so it
   * stays centred on the page like the prose it stands in. Only as far as the
   * editor says is free to the right, which is the narrower side because the
   * minimap is there, so a narrow window gets no extra width rather than a
   * panel running under something.
   */
  .slot.wide {
    /* Margin only. Adding the room to the padding as well would push the
       panel's edges out and leave the two wordings at their old width, sitting
       in a strip of blank paper; left out, the room falls to the content box
       and the columns take it. */
    margin-inline: calc((var(--space-3) + min(14rem, var(--prose-bleed, 0px))) * -1);
  }

  /**
   * No bracket while comparing. It marks where the passage is, which is worth
   * having while you write over it, but next to two wordings spread wider than
   * the chapter it reads as a stray line rather than a marker.
   *
   * Written against the line the panel stands in, which is the only place the
   * relationship exists: the bracket is drawn by the editor in the margin, far
   * outside anything this component owns.
   */
  :global(.cm-worked:has(.slot.wide))::before {
    display: none;
  }

  /* Hairline rails top and bottom are the only chrome. */
  .rail {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
    padding: 7px 0;
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--color-text-muted);
  }

  .rail.foot {
    margin-top: 9px;
    padding-top: 9px;
    padding-bottom: 10px;
    border-top: 1px solid var(--color-border);
  }

  .rail .spacer {
    margin-left: auto;
  }

  .mark-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--color-text);
  }

  .mark-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--mark);
    flex-shrink: 0;
  }

  /* Quiet by default, because none of these is the thing you came here to do. */
  .ghost {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font: inherit;
    font-size: 0.7rem;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    border: none;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
    padding: 2px 5px;
    border-radius: 5px;
  }

  .ghost:hover {
    color: var(--color-text);
    background: var(--color-hover);
  }

  .ghost[aria-expanded="true"] {
    color: var(--color-text);
  }

  .ghost.back {
    margin: var(--space-2) 0 0;
  }

  /**
   * The draft, set as the chapter is set. No border and no background: the
   * writer is working on prose, not filling in a field, and a box around it
   * would say otherwise.
   */
  .draft {
    display: block;
    width: 100%;
    /* Enough for a line or two when the passage is a fragment; everything
       taller comes from fitHeight measuring the words. */
    min-height: 2.6em;
    overflow: hidden;
    resize: none;
    border: none;
    background: transparent;
    padding: 0;
    color: var(--color-text);
    font-family: var(--font-prose);
    font-weight: var(--font-prose-weight);
    /* The chapter's own size, not the page's: the editor sets its text a
       little larger than the rest of the app, and this stands in its place. */
    font-size: 1em;
    line-height: 1.75;
  }

  .draft:focus {
    outline: none;
  }

  /**
   * The chapter's own selection colour, in the panel too.
   *
   * The editor paints its own selection, so the warm wash over the prose
   * belongs to a layer Mari draws. The panel's text has a real selection
   * instead, and CodeMirror's own styling claims it: it sets anything focused
   * inside the editor to `background-color: highlight !important`, the
   * system's colour, which is where the blue came from. Reasonable for a
   * stray form control in a widget; wrong for the box you write your prose in.
   *
   * Written through `.cm-content` with !important purely to outrank that rule.
   * A plainer selector loses to it however it is spelled.
   */
  :global(.cm-content) .draft::selection,
  :global(.cm-content) .draft:focus::selection,
  :global(.cm-content) .slot .was::selection,
  :global(.cm-content) .slot .band-text::selection {
    background: var(--color-selection) !important;
  }

  /* The wording being replaced, when it has been asked for. */
  .was {
    padding: 0 0 var(--space-2);
    margin-bottom: var(--space-2);
    border-bottom: 1px dashed var(--color-border);
    color: var(--color-text-muted);
    font-family: var(--font-prose);
    font-weight: var(--font-prose-weight);
    font-size: 0.95em;
    line-height: 1.7;
    text-decoration: line-through;
    text-decoration-color: rgba(235, 87, 87, 0.5);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .tally {
    text-transform: none;
    letter-spacing: 0;
    font-size: 0.73rem;
    font-variant-numeric: tabular-nums;
  }

  .acts {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .btn {
    padding: 5px 13px;
    border-radius: 6px;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text);
    font-family: var(--font-ui);
    font-size: 0.8rem;
    text-transform: none;
    letter-spacing: 0;
    cursor: pointer;
  }

  .btn:hover {
    background: var(--color-hover);
  }

  .btn.go {
    background: var(--color-action);
    border-color: var(--color-action);
    color: #fff;
  }

  .btn.go:hover {
    background: var(--color-action-hover);
    border-color: var(--color-action-hover);
  }

  /**
   * Comparing, in the same place. Stacked rather than two columns: the column
   * is about sixty characters wide, and splitting it leaves each version too
   * narrow to read as prose.
   */
  .band-label {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 2px var(--space-2);
    margin-bottom: 3px;
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--color-text-muted);
  }

  .band-label .n {
    text-transform: none;
    letter-spacing: 0;
    white-space: nowrap;
  }

  .band-text {
    font-family: var(--font-prose);
    font-weight: var(--font-prose-weight);
    font-size: 0.97em;
    line-height: 1.7;
    white-space: pre-wrap;
    /* A pasted URL, or typing with no spaces, used to run off the side. */
    overflow-wrap: anywhere;
  }

  .band.old .band-text {
    color: var(--color-text-muted);
  }

  .band-text .removed {
    background: rgba(235, 87, 87, 0.22);
    text-decoration: line-through;
    text-decoration-color: rgba(235, 87, 87, 0.6);
  }

  .band-text .added {
    background: rgba(92, 184, 92, 0.22);
  }

  /* The two wordings side by side, so a change can be read across rather than
     scrolled between. Wraps to stacked when the column is too narrow to give
     each of them room to read as prose. */
  .bands {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2) var(--space-3);
    padding-top: var(--space-2);
  }

  .band {
    flex: 1 1 14rem;
    min-width: 0;
  }

  .afterwards {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px;
    padding: var(--space-3) 0 0;
  }

  .after-label {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--color-text-muted);
    margin-right: 3px;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border: 1px solid transparent;
    border-radius: 999px;
    background: none;
    color: var(--color-text-muted);
    font-family: var(--font-ui);
    font-size: 0.74rem;
    cursor: pointer;
  }

  .chip:hover {
    background: var(--color-hover);
  }

  .chip.chosen {
    border-color: var(--color-border);
    background: var(--color-surface);
    color: var(--color-text);
  }

  .chip-dot {
    flex-shrink: 0;
    width: 7px;
    height: 7px;
    border-radius: 50%;
  }

  /* Earlier wordings. */
  .history-list {
    list-style: none;
    margin: var(--space-2) 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .history-item {
    width: 100%;
    text-align: left;
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--color-border);
    /* The strip saying what the passage was marked as when this wording was
       retired. Always this wide, coloured or not, so the rows line up. */
    border-left-width: 3px;
    border-radius: var(--radius);
    background: var(--color-bg);
    font-family: var(--font-ui);
    cursor: pointer;
  }

  .history-item:hover {
    border-color: var(--color-accent);
  }

  .history-item-meta {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .badge {
    font-size: 0.68rem;
    text-transform: uppercase;
    letter-spacing: 0.03em;
    padding: 1px 6px;
    border-radius: 4px;
    background: var(--color-hover);
    color: var(--color-text-muted);
  }

  .badge.moved {
    color: #26c6da;
  }

  .history-item-date {
    font-size: 0.75rem;
    color: var(--color-text-muted);
  }

  .history-item-preview {
    font-size: 0.85rem;
    color: var(--color-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
