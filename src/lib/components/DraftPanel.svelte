<script lang="ts">
  import { untrack } from "svelte";
  import { EditorState } from "@codemirror/state";
  import { EditorView, keymap, placeholder } from "@codemirror/view";
  import { history as editHistory, redo, standardKeymap, undo } from "@codemirror/commands";
  import { diffWordsWithSpace } from "diff";
  import { displayProse, type DisplayRun } from "$lib/inlineMarkdown";
  import Icon from "./Icon.svelte";
  import type { ChunkVersion } from "$lib/chunkHistory";
  import { countWords } from "$lib/wordcount";
  import { HIGHLIGHT_STATES, migrateStateId } from "$lib/highlightStates";
  import { i18n, highlightLabel } from "$lib/i18n.svelte";
  import FormatBar from "./FormatBar.svelte";
  import { isBlockActive, type Block, type Inline } from "$lib/markdownFormat";
  import { proseLanguage } from "$lib/proseLanguage";
  import { richCopy } from "$lib/richCopy";
  import {
    preserveFormatSelection,
    inlineStyles,
    markdownSlice,
    readInline,
    styleActive,
    stylesChanged,
    toggleBlockStyle,
    toggleStyle,
  } from "$lib/inlineStyles";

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

  let draftText = $state(untrack(() => savedDraft ?? originalText));
  let draftBox = $state<HTMLDivElement | null>(null);
  let slotEl = $state<HTMLDivElement | null>(null);
  let draftView: EditorView | null = null;
  let resume: EditorState | undefined;

  function createDraft(markdown: string) {
    const { text, spans } = readInline(markdown);
    return EditorState.create({
      doc: text,
      extensions: [
        editHistory(),
        preserveFormatSelection,
        proseLanguage(),
        EditorView.editorAttributes.of({ class: "mari-draft" }),
        EditorView.theme({
          "&": { height: "auto", backgroundColor: "transparent" },
          ".cm-scroller": { font: "inherit", overflow: "visible", padding: "0" },
          ".cm-content": { margin: "0", maxWidth: "none", padding: "0", minHeight: "2.6em" },
          ".cm-line": { padding: "0" },
        }),
        inlineStyles(spans),
        richCopy(),
        keymap.of(standardKeymap),
        EditorView.lineWrapping,
        placeholder(i18n.t.draft.placeholder),
        EditorView.contentAttributes.of({ "aria-label": i18n.t.draft.draft, tabindex: "0" }),
        EditorView.updateListener.of((update) => {
          const changed = update.docChanged || stylesChanged(update);
          if (changed) {
            // A chapter switch can unmount us on the very next event.
            draftText = markdownSlice(update.state);
            onDraftChange?.(draftText === originalText ? null : draftText);
          }
          if (changed || update.selectionSet || update.focusChanged || update.geometryChanged) {
            positionFormatBar(update.view);
          }
        }),
        EditorView.domEventHandlers({
          scroll: (_, view) => positionFormatBar(view),
        }),
      ],
    });
  }

  // The enclosing widget is non-editable and ignores events from its children.
  // Only this editor's content is editable, with its own selection and history.
  $effect(() => {
    if (mode !== "write") {
      // Keep Esc working even when the button just pressed has disappeared.
      viewingVersion;
      const panel = slotEl;
      if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
      return;
    }
    const box = draftBox;
    if (!box) return;
    const state = resume ?? untrack(() => createDraft(draftText));
    const view = new EditorView({ parent: box, state });
    draftView = view;
    // A new state starts at the first line. focus() leaves scrolling to the chapter.
    view.focus();
    return () => {
      // Compare and history take the editor off screen, not its undo trail.
      resume = view.state;
      draftView = null;
      view.destroy();
      formatBar = null;
    };
  });

  // The editor grows with its contents, including when a font change rewraps a line.
  $effect(() => {
    if (!slotEl) return;
    const observer = new ResizeObserver(() => onResize?.());
    observer.observe(slotEl);
    return () => observer.disconnect();
  });

  let formatBar = $state<{ x: number; y: number; boundary: number } | null>(null);
  let formatActive = $state<{ inline: Inline[]; block: Block | null }>({ inline: [], block: null });

  function positionFormatBar(view: EditorView) {
    if (view.root.activeElement !== view.contentDOM || view.state.selection.main.empty) {
      formatBar = null;
      return;
    }
    view.requestMeasure({
      key: positionFormatBar,
      read() {
        const selection = window.getSelection();
        if (view.root.activeElement !== view.contentDOM || !selection?.rangeCount || selection.isCollapsed) return null;
        const rect = selection.getRangeAt(0).getBoundingClientRect();
        if (!rect.height || rect.bottom < 0 || rect.top > window.innerHeight) return null;
        const boundary = Math.max(8, view.dom.getBoundingClientRect().top);
        return { x: rect.left + rect.width / 2, y: Math.max(boundary, rect.top), boundary };
      },
      write(point) {
        formatBar = point;
        if (!point) return;
        const { state } = view;
        const line = state.doc.lineAt(state.selection.main.from).text;
        formatActive = {
          inline: (["bold", "italic", "strike"] as Inline[]).filter((kind) => styleActive(state, kind)),
          block: (["heading1", "heading2", "quote"] as Block[]).find((kind) =>
            isBlockActive(line, 0, kind),
          ) ?? null,
        };
      },
    });
  }

  function applyInline(kind: Inline) {
    if (!draftView) return;
    toggleStyle(draftView, kind);
    draftView.focus();
  }

  function applyBlock(kind: Block) {
    if (!draftView) return;
    toggleBlockStyle(draftView, kind);
    draftView.focus();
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

  /**
   * Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) over the draft.
   *
   * On the panel rather than the box so it still answers when the focus is on
   * one of the panel's own buttons, and only while the draft is on screen:
   * stepping through text nobody can see would be worse than doing nothing.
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

    if (mode !== "write" || !draftView || event.defaultPrevented) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;

    const key = editingKey(event);
    if (key !== "Z" && !(key === "Y" && !event.shiftKey)) return;
    event.preventDefault();
    event.stopPropagation();
    const command = key === "Y" || event.shiftKey ? redo : undo;
    if (command(draftView)) draftView.focus();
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

  // Diff the visible words. Split each side at both style and change boundaries.
  function buildDiff(oldText: string, newText: string) {
    const before = displayProse(oldText);
    const after = displayProse(newText);
    const parts = diffWordsWithSpace(before.text, after.text);
    function side(source: typeof before, left: boolean) {
      const runs = source.runs;
      const result: (DisplayRun & { changed: boolean })[] = [];
      let i = 0, offset = 0;
      for (const part of parts) {
        if (left ? part.added : part.removed) continue;
        let remaining = part.value.length;
        while (remaining > 0) {
          const { text, styles, block } = runs[i];
          const size = Math.min(remaining, text.length - offset);
          result.push({ text: text.slice(offset, offset + size), styles, block, changed: !!(part.added || part.removed) });
          remaining -= size;
          offset += size;
          if (offset === text.length) {
            i++;
            offset = 0;
          }
        }
      }
      return result;
    }
    return { left: side(before, true), right: side(after, false) };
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
  const originalWords = $derived(countWords(readInline(originalText).text));
  const draftWords = $derived(countWords(readInline(draftText).text));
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
  const originalRuns = $derived(displayProse(originalText).runs);
</script>

{#snippet styled(run: DisplayRun)}
  <span
    class:heading={run.block === "heading1"}
    class:subheading={run.block === "heading2"}
    class:italic={run.block === "quote" || run.styles.includes("italic")}
    class:bold={run.styles.includes("bold")}
    class:strike={run.styles.includes("strike")}>{run.text}</span>
{/snippet}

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
      <div class="was">
        {#each originalRuns as run}{@render styled(run)}{/each}
      </div>
    {/if}

    <div class="draft" bind:this={draftBox}></div>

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
            <span class:removed={run.changed}>{@render styled(run)}</span>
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
            <span class:added={run.changed}>{@render styled(run)}</span>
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
              <span class:removed={run.changed}>{@render styled(run)}</span>
            {/each}
          </div>
        </div>

        <div class="band new">
          <div class="band-label"><span>{i18n.t.draft.current}</span></div>
          <div class="band-text">
            {#each historyDiff.right as run, i (i)}
              <span class:added={run.changed}>{@render styled(run)}</span>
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
              <span class="history-item-preview">{displayProse(version.text).text.slice(0, 80)}</span>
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
    boundary={formatBar.boundary}
  />
{/if}

<style>
  .heading { font-size: 1.5em; font-weight: 700; }
  .subheading { font-size: 1.25em; font-weight: 700; }
  .italic { font-style: italic; }
  .bold { font-weight: bold; }
  .strike { text-decoration: line-through; }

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
    min-height: 2.6em;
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

  /* The chapter hides the native caret on every descendant line because
     it draws its own. The nested draft uses the native caret instead. */
  .draft :global(.mari-draft .cm-content),
  .draft :global(.mari-draft .cm-line) {
    caret-color: var(--color-text) !important;
  }

  .draft :global(.cm-editor.cm-focused) {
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
  :global(.cm-content)  .draft :global(.cm-content *)::selection,
  :global(.cm-content) .draft :global(.cm-content)::selection,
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
