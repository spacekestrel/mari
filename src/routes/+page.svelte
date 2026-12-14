<script lang="ts">
  import { onMount } from "svelte";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import ContextMenu from "$lib/components/ContextMenu.svelte";
  import Editor, { type HighlightRange } from "$lib/components/Editor.svelte";
  import FileMenu from "$lib/components/FileMenu.svelte";
  import Icon from "$lib/components/Icon.svelte";
  import { i18n } from "$lib/i18n.svelte";
  import { failureReason } from "$lib/failureReason";
  import { fileBeatsEmptyCopy, fingerprint, resolveSetAside, type SetAsideWork } from "$lib/setAside";
  import { sampleChapter } from "$lib/sampleChapter";
  import MarkdownHelp from "$lib/components/MarkdownHelp.svelte";
  import Preview from "$lib/components/Preview.svelte";
  import Sidebar from "$lib/components/Sidebar.svelte";
  import { appNews } from "$lib/appNews.svelte";
  import TitleBar from "$lib/components/TitleBar.svelte";
  import { basename, getFileSystemAdapter, type FsEntry, type OpenedFile } from "$lib/platform";
  import { isTauriDesktop } from "$lib/platform/os";
  import { getLastSession, updateLastSession } from "$lib/platform/lastSession";
  import { countChars, countWords } from "$lib/wordcount";
  import { deletePreference } from "$lib/deletePreference.svelte";
  import { paragraphStyle } from "$lib/paragraphStyle.svelte";
  import { sidebarWidth } from "$lib/sidebarWidth.svelte";
  import { canDrop, pathAfterMove, isWithin, remapWithin, forgetWithin } from "$lib/treeMove";
  import { renameProblem, renamedPath } from "$lib/renameEntry";
  import { expandedFolders } from "$lib/expandedFolders.svelte";
  import { enterFullscreen, exitFullscreen } from "$lib/platform/fullscreen";
  import type { ChunkVersion } from "$lib/chunkHistory";
  import { inferWorked, type StoredWorked } from "$lib/workedMarks";
  import {
    packMariBundle,
    unpackMariBundle,
    isMariFile,
    MARI_EXTENSION,
    MARI_FORMAT_VERSION,
    emptySynopsis,
    type MariManifest,
    type MariCut,
    type MariSynopsis,
  } from "$lib/mariBundle";
  import { docxToMarkdown, markdownToDocx, isDocxFile, DOCX_EXTENSION } from "$lib/docx";

  let file = $state<OpenedFile | null>(null);
  // $state because the editor is now conditionally rendered: this reference
  // comes and goes with it, and callers need to see that.
  let editorRef = $state<Editor | undefined>();
  let text = $state("");
  let dirty = $state(false);
  let distractionFree = $state(false);
  let statusMessage = $state("");

  let openedFolder = $state<FsEntry | null>(null);
  let sidebarVisible = $state(true);
  let sidebarRefreshKey = $state(0);
  let activePath = $state<string | null>(null);
  let previewMode = $state(false);
  let pendingDelete = $state<{ entry: FsEntry; parent: FsEntry } | null>(null);
  let treeContextMenu = $state<{ entry: FsEntry; parent: FsEntry; x: number; y: number } | null>(null);
  /** The sidebar row currently showing a box with its own name in it. */
  let renamingPath = $state<string | null>(null);
  // Seeds a freshly-(re)constructed Editor instance's initial decorations; see
  // the comment on Editor's `initialHighlights` prop for why this exists.
  let currentHighlights = $state<HighlightRange[]>([]);
  // Seeds a freshly-(re)constructed Editor instance's chunk draft/version
  // history, same rationale as currentHighlights above.
  let currentChunkHistory = $state<Record<string, ChunkVersion[]>>({});
  // Seeds a freshly-(re)constructed Editor instance's per-chunk notes.
  let currentChunkNotes = $state<Record<string, string>>({});
  // ...and the rewrites it had part-written but not yet put in.
  let currentChunkDrafts = $state<Record<string, string>>({});
  // Set while a `.mari` bundle is the open document. Carries the parts this
  // build doesn't recognise so saving preserves them rather than stripping
  // whatever a newer version wrote.
  let activeBundle = $state<{ manifest: MariManifest; unknownParts: Record<string, Uint8Array> } | null>(null);
  // What the open chapter is about. Lives in the bundle, so plain files have none.
  let currentSynopsis = $state<MariSynopsis>(emptySynopsis());
  /**
   * False until a document is actually opened or started. On a first run there
   * is nothing to edit yet, and showing a blank page that isn't a file (no
   * name, nowhere on disk) invites writing into something that can't be saved.
   */
  let documentOpen = $state(false);
  // Passages cut out of the prose but kept against the file.
  let currentCuts = $state<MariCut[]>([]);
  // Passages already reworked, which carry a bracket in the margin. Seeds a
  // freshly-built Editor, same as currentHighlights above.
  let currentWorked = $state<StoredWorked[]>([]);

  const runningInTauri = isTauriDesktop();

  // Focus mode goes real fullscreen: Tauri's setFullscreen on desktop, the
  // browser's own Fullscreen API on the web build (like pressing F11). Must be
  // called synchronously from the triggering click/keydown, not from a $effect.
  // The Fullscreen API only grants requests made within the original user
  // gesture's call stack, and effects run a tick after the DOM update.
  function setFocusMode(value: boolean) {
    distractionFree = value;
    if (value) {
      enterFullscreen();
    } else {
      exitFullscreen();
    }
  }

  onMount(async () => {
    // Not awaited: the session is what the writer is waiting for, and the
    // news card can arrive a moment later or not at all.
    appNews.refresh();
    await restoreLastSession();
  });

  // If the browser's own UI is used to exit fullscreen (not our button/Escape),
  // keep distractionFree in sync rather than leaving stale hidden chrome.
  onMount(() => {
    function handleFullscreenChange() {
      if (!document.fullscreenElement && distractionFree) {
        distractionFree = false;
      }
    }
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  });

  /**
   * Keeps unsaved work on the way out rather than asking about it. The window
   * closes either way: everything not yet saved is put by, and comes back
   * next launch exactly as it was.
   *
   * Registering this listener makes Tauri route every close through JS,
   * including the titlebar's X, which calls `close()`, and the wrapper then
   * calls `destroy()` itself when the event isn't prevented, which is why the
   * window needs `core:window:allow-destroy`.
   */
  onMount(() => {
    if (!runningInTauri) return;
    let unlisten: (() => void) | undefined;
    let disposed = false;

    import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const off = await getCurrentWindow().onCloseRequested(() => {
        // Synchronous on purpose: the window closes as soon as this returns.
        rememberPlace();
        if (hasUnsavedWork() && activePath && isMariFile(displayName)) {
          setAside.set(activePath, { bytes: buildBundle(), base: activeBase });
        }
        persistSetAside();
      });
      if (disposed) off();
      else unlisten = off;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  /**
   * True if the open chapter has work in it that disk doesn't have. `dirty`
   * alone isn't enough: the editor debounces its content sync, and a synopsis
   * or plan still being typed hasn't been handed over yet, so settle both
   * before deciding.
   *
   * Strictly this chapter. It used to count chapters set aside elsewhere as
   * well, which meant one unsaved chapter anywhere made every other chapter
   * look unsaved on the way out: the saved one was filed away too, restored on
   * the next launch as work in progress, and opened with the unsaved dot
   * showing. Those other chapters are already safe either way, written out by
   * the `persistSetAside` that follows this whatever it answers.
   */
  function hasUnsavedWork(): boolean {
    editorRef?.flushChapterHeader();
    const latest = editorRef?.getValue();
    if (latest !== undefined && latest !== text) {
      text = latest;
      dirty = true;
    }
    return dirty;
  }

  /**
   * Plain `.md` / `.txt` files carry no marks, notes or history; those live
   * inside `.mari` files. Opening one therefore clears whatever the previous
   * document had rather than loading anything.
   */
  function resetDocumentExtras() {
    activeBundle = null;
    currentHighlights = [];
    editorRef?.setPendingHighlights([]);
    currentChunkNotes = {};
    editorRef?.setPendingChunkNotes({});
    currentChunkDrafts = {};
    editorRef?.setPendingChunkDrafts({});
    currentChunkHistory = {};
    editorRef?.setPendingChunkHistory({});
    currentSynopsis = emptySynopsis();
    currentCuts = [];
    currentWorked = [];
    editorRef?.setPendingWorked([]);
  }

  /**
   * Opens a file from the project tree. `.mari` entries are zips, so they're
   * read as bytes and unpacked; anything else is plain text.
   */
  async function openEntry(entry: FsEntry) {
    const adapter = await getFileSystemAdapter();
    if (isMariFile(entry.name)) {
      // The file is always read, even when there are changes waiting: whether
      // those changes still apply depends on what the file says now.
      const disk = await adapter.readBinaryFile(entry);
      const waiting = setAside.get(entry.path);
      let { bytes, restored, dropped } = resolveSetAside(disk, waiting);
      // An empty unsaved copy must not hide a chapter that still has words.
      // Thrown away here so the next open doesn't pick it up again.
      if (restored && fileBeatsEmptyCopy(unpackMariBundle(bytes).text, unpackMariBundle(disk).text)) {
        bytes = disk;
        restored = false;
        dropped = false;
        setAside.delete(entry.path);
        persistSetAside();
      }
      activeBase = fingerprint(disk);
      if (dropped) {
        // The file moved on under the unsaved copy, pulled from another
        // machine, most likely. Say so: the alternative is the writer saving
        // an old chapter over a newer one without ever being told.
        setAside.delete(entry.path);
        persistSetAside();
        flash(i18n.t.status.fileChangedElsewhere(entry.name), 6000);
      }
      // Both routes: the prop covers the first chapter after launch, when
      // there's no editor yet; the setter covers every switch after that.
      initialPlace = places.get(entry.path) ?? null;
      editorRef?.setPendingPosition(initialPlace);
      adoptBundle(unpackMariBundle(bytes), entry.name, entry.handle);
      activePath = entry.path;
      if (restored) dirty = true;
      return;
    }
    // Word files are zips too, so they're read as bytes and converted to the
    // Markdown the editor works in. Saving converts back the same way.
    if (isDocxFile(entry.name)) {
      const bytes = await adapter.readBinaryFile(entry);
      const prose = docxToMarkdown(bytes);
      file = { name: entry.name, content: prose, handle: entry.handle };
      text = prose;
      documentOpen = true;
      dirty = false;
      activePath = entry.path;
      resetDocumentExtras();
      return;
    }
    const opened = await adapter.readFile(entry);
    file = opened;
    text = opened.content;
    documentOpen = true;
    dirty = false;
    activePath = entry.path;
    resetDocumentExtras();
  }

  // Marks, notes and history are written when the `.mari` bundle is saved, so
  // these only keep the in-memory copy that the bundle is built from.
  function handleChunkNoteChange(chunkId: string, note: string | null) {
    const next = { ...currentChunkNotes };
    if (note) next[chunkId] = note;
    else delete next[chunkId];
    currentChunkNotes = next;
    dirty = true;
  }

  // A rewrite in progress is work like any other, so the chapter counts as
  // changed while one is sitting in the box unfinished.
  function handleChunkDraftChange(chunkId: string, text: string | null) {
    const next = { ...currentChunkDrafts };
    if (text) next[chunkId] = text;
    else delete next[chunkId];
    currentChunkDrafts = next;
    dirty = true;
  }

  function handleChunkHistoryChange(chunkId: string, version: ChunkVersion) {
    currentChunkHistory = {
      ...currentChunkHistory,
      [chunkId]: [...(currentChunkHistory[chunkId] ?? []), version],
    };
    dirty = true;
  }

  // A bracket appearing is a change to the file, same as a highlight: the
  // writer has recorded something they'll want back next time they open it.
  function handleWorkedChange(worked: StoredWorked[]) {
    currentWorked = worked;
    dirty = true;
  }

  function handleHighlightsChange(highlights: HighlightRange[]) {
    currentHighlights = highlights;
    dirty = true;
  }

  async function restoreLastSession() {
    const adapter = await getFileSystemAdapter();
    // Browsers can't silently regain access to files across restarts, so there
    // is never anything to restore there.
    const last = adapter.kind === "tauri" ? getLastSession() : null;
    // Nothing to come back to, so this is a first run: open the sample chapter
    // rather than an empty screen. Everything Mari is for is in it already.
    if (!last) {
      openSample();
      return;
    }

    if (last.folderPath) {
      openedFolder = { name: basename(last.folderPath), path: last.folderPath, kind: "directory", handle: last.folderPath };
      sidebarVisible = true;
    }

    if (last.filePath) {
      try {
        const entry: FsEntry = { name: basename(last.filePath), path: last.filePath, kind: "file", handle: last.filePath };
        await openEntry(entry);
      } catch (error) {
        // Renamed, moved or deleted since last time. Starting empty is the
        // right outcome, but say so rather than looking like a lost document.
        console.warn("Couldn't reopen last file", error);
        flash(i18n.t.status.couldntReopen(basename(last.filePath)), 4000);
        updateLastSession({ filePath: undefined });
      }
    }

    // A remembered folder but no file in it, or the file has gone. Still
    // better to land on something readable than on nothing.
    if (!documentOpen) openSample();
  }

  const displayName = $derived(file?.name ?? i18n.t.document.untitled);
  const wordCount = $derived(countWords(text));
  const charCount = $derived(countChars(text));
  const showSidebar = $derived(openedFolder !== null && sidebarVisible && !distractionFree);

  /**
   * How far right the prose sits in focus mode.
   *
   * Focus mode drops the chapter list, so the text is suddenly centred in the
   * whole window rather than in the space beside the sidebar, and it visibly
   * jumps left by half the sidebar's width on the way in. Shifting it back by
   * exactly that much means entering focus mode takes the chrome away and
   * leaves the writing where it was.
   *
   * Zero when there was no sidebar to lose, because then nothing moved.
   */
  const focusNudge = $derived(
    distractionFree && openedFolder !== null && sidebarVisible
      ? Math.round(sidebarWidth.current / 2)
      : 0,
  );
  // Preview renders Markdown as formatted text. That's a Markdown editor's
  // feature, not a writing one: a `.mari` chapter is prose, so it doesn't
  // offer it even though its content is stored as Markdown.
  const canPreview = $derived(/\.(md|markdown)$/i.test(displayName));
  const baseName = $derived(displayName.replace(/\.(mari|md|markdown|txt)$/i, ""));
  const showPreview = $derived(previewMode && canPreview);

  let flashTimer: ReturnType<typeof setTimeout> | undefined;

  function flash(message: string, ms = 2000) {
    statusMessage = message;
    // Without clearing the old one, a second message inherits the first's
    // remaining time and can vanish almost immediately.
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => (statusMessage = ""), ms);
  }

  /**
   * Says what went wrong and why. Every filesystem call here can fail for
   * reasons only the OS knows (no permission, no disk, file held open), and
   * "Couldn't save" on its own leaves the writer with nowhere to go.
   */
  function reportFailure(what: string, error: unknown) {
    // The full thing goes to the console; the status bar gets one short line.
    console.error(what, error);
    const short = failureReason(error);
    flash(short ? i18n.t.status.failure(what, short) : what, 5000);
  }

  function onChange(next: string) {
    text = next;
    dirty = true;
  }

  /**
   * Leaving a chapter with unsaved changes neither asks nor saves: the changes
   * are set aside under that chapter's path and put back when you return to
   * it. Nothing reaches disk until you save. The only case that still has to
   * ask is a document that has never been saved, which has no path to set
   * anything aside under.
   */
  let discardPrompt = $state<{ action: string; answer: (ok: boolean) => void } | null>(null);

  /**
   * Unsaved chapters, as the bytes their file would have had. Written to the
   * app's own storage as well as held here, so closing the window (or losing
   * it to a crash) doesn't take them with it. They come back on next launch
   * exactly as they were, still unsaved, and the file on disk is never touched.
   */
  const SET_ASIDE_KEY = "mari-unsaved-chapters";
  const setAside = new Map<string, SetAsideWork>(loadSetAside());

  /**
   * Fingerprint of the open chapter as it stands on disk, so work put aside
   * records which version of the file it was made against.
   */
  let activeBase: string | null = null;

  function loadSetAside(): [string, SetAsideWork][] {
    if (typeof localStorage === "undefined") return [];
    try {
      const stored = JSON.parse(localStorage.getItem(SET_ASIDE_KEY) ?? "{}");
      return Object.entries(stored as Record<string, unknown>).map(([path, held]) => {
        // Older versions stored the bytes alone, with no note of the file they
        // were based on. Read them, but they can't be vouched for.
        const encoded = typeof held === "string" ? held : (held as { bytes: string }).bytes;
        const base = typeof held === "string" ? null : ((held as { base: string | null }).base ?? null);
        return [path, { bytes: Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)), base }];
      });
    } catch {
      // Deliberately silent: unreadable backups only mean chapters open from
      // their files instead, which is what would have happened anyway.
      return [];
    }
  }

  /**
   * Where you were in each chapter, so returning to one puts you back at the
   * paragraph you left rather than the top. Kept alongside the unsaved work
   * and for the same reason: coming back to a novel at line one is a small
   * daily tax.
   */
  const PLACES_KEY = "mari-places";
  const places = new Map<string, { cursor: number; top: number }>(loadPlaces());
  /** Handed to a freshly built editor, which has no other way to be told. */
  let initialPlace = $state<{ cursor: number; top: number } | null>(null);

  function loadPlaces(): [string, { cursor: number; top: number }][] {
    if (typeof localStorage === "undefined") return [];
    try {
      const stored = JSON.parse(localStorage.getItem(PLACES_KEY) ?? "{}");
      return Object.entries(stored as Record<string, { cursor: number; top: number }>);
    } catch {
      // Deliberately silent: the worst case is opening at the top.
      return [];
    }
  }

  /**
   * Kept as the writer moves rather than only on the way out: the app doesn't
   * always get a tidy shutdown (a crash, or being killed), and a reading
   * place that only survives a polite close isn't much use.
   */
  let rememberTimer: ReturnType<typeof setTimeout> | undefined;
  function rememberPlaceSoon() {
    clearTimeout(rememberTimer);
    rememberTimer = setTimeout(rememberPlace, 400);
  }

  /** Notes where the writer is now, before the document is swapped out. */
  function rememberPlace() {
    if (!activePath) return;
    const where = editorRef?.getViewPosition();
    if (!where) return;
    places.set(activePath, where);
    persistPlaces();
  }

  function persistPlaces() {
    try {
      localStorage.setItem(PLACES_KEY, JSON.stringify(Object.fromEntries(places)));
    } catch {
      // Not worth telling anyone about: it only means opening at the top.
    }
  }

  function persistSetAside() {
    if (typeof localStorage === "undefined") return;
    try {
      const stored: Record<string, { bytes: string; base: string | null }> = {};
      for (const [path, work] of setAside) {
        let binary = "";
        for (const byte of work.bytes) binary += String.fromCharCode(byte);
        stored[path] = { bytes: btoa(binary), base: work.base };
      }
      localStorage.setItem(SET_ASIDE_KEY, JSON.stringify(stored));
    } catch (error) {
      // Out of room, most likely. The chapter is still held in memory for this
      // session; say so rather than let the writer assume it's safe.
      reportFailure(i18n.t.status.couldntKeepUnsaved, error);
    }
  }

  async function confirmDiscardIfDirty(action: string): Promise<boolean> {
    rememberPlace();
    // The stored words can be empty while the page still shows the chapter.
    // Save what is on the screen, the same way closing the window does.
    if (!hasUnsavedWork()) return true;

    if (!activePath) {
      return new Promise((resolve) => {
        discardPrompt = { action, answer: resolve };
      });
    }

    if (isMariFile(displayName)) {
      setAside.set(activePath, { bytes: buildBundle(), base: activeBase });
      persistSetAside();
    }
    return true;
  }

  function answerDiscard(ok: boolean) {
    // Cleared first: the waiting caller may open another prompt immediately.
    const pending = discardPrompt;
    discardPrompt = null;
    pending?.answer(ok);
  }

  async function handleNew() {
    if (!(await confirmDiscardIfDirty("start a new file"))) return;
    file = null;
    text = "";
    // Asked for outright, so there's a document even though it has no file yet.
    documentOpen = true;
    dirty = false;
    activePath = null;
    // Everything the old chapter carried goes with it. Listing these by hand
    // here is how cuts and the synopsis previously leaked into the new file.
    resetDocumentExtras();
    updateLastSession({ filePath: undefined });
  }

  /**
   * Opens the built-in chapter, already marked up.
   *
   * Deliberately not written to disk first: it belongs to nobody, so it can be
   * read, pulled apart and abandoned without leaving anything behind. Saving it
   * asks where to put it, the same as any chapter that has never been saved.
   */
  function openSample() {
    const sample = sampleChapter(i18n.current);
    resetDocumentExtras();
    file = { name: sample.fileName, content: sample.text, handle: null };
    text = sample.text;
    activeBundle = { manifest: { format: "mari", version: MARI_FORMAT_VERSION }, unknownParts: {} };
    currentHighlights = sample.highlights;
    editorRef?.setPendingHighlights(sample.highlights);
    currentChunkNotes = sample.notes;
    editorRef?.setPendingChunkNotes(sample.notes);
    currentChunkHistory = sample.history;
    editorRef?.setPendingChunkHistory(sample.history);
    // Worked out the same way an older file's are, so the sample shows a
    // bracket wherever a real chapter in the same state would.
    const sampleWorked = inferWorked(sample.text, sample.highlights, sample.history);
    currentWorked = sampleWorked;
    editorRef?.setPendingWorked(sampleWorked);
    currentSynopsis = sample.synopsis;
    currentCuts = sample.cuts;
    documentOpen = true;
    dirty = false;
    activePath = null;
    activeBase = null;
    updateLastSession({ filePath: undefined });
  }

  /** Every format Mari can open, in the order a writer is likely to want them. */
  const OPENABLE = ["mari", "docx", "md", "markdown", "txt"];

  /**
   * Opens any file Mari understands. Everything is read as bytes and decided
   * by extension: `.mari` and `.docx` are zips, the rest is text. One picker
   * rather than one per format: the writer knows which file they want, not
   * which of Mari's internal shapes it happens to be.
   */
  async function handleOpen() {
    if (!(await confirmDiscardIfDirty("open another file"))) return;
    try {
      const adapter = await getFileSystemAdapter();
      const picked = await adapter.openBinary(OPENABLE);
      if (!picked) return;
      const path = typeof picked.handle === "string" ? picked.handle : null;

      if (isMariFile(picked.name)) {
        adoptBundle(unpackMariBundle(picked.data), picked.name, picked.handle);
      } else {
        const prose = isDocxFile(picked.name)
          ? docxToMarkdown(picked.data)
          : new TextDecoder().decode(picked.data);
        file = { name: picked.name, content: prose, handle: picked.handle };
        text = prose;
        documentOpen = true;
        dirty = false;
        resetDocumentExtras();
      }
      activePath = path;
      if (path) updateLastSession({ filePath: path });
    } catch (error) {
      reportFailure(i18n.t.status.couldntOpenFile, error);
    }
  }

  async function handleOpenFolder() {
    try {
      const adapter = await getFileSystemAdapter();
      const folder = await adapter.openFolder();
      if (!folder) return;
      openedFolder = folder;
      sidebarVisible = true;
      updateLastSession({ folderPath: folder.path });
    } catch (error) {
      reportFailure(i18n.t.status.couldntOpenFolder, error);
    }
  }

  async function loadChildren(entry: FsEntry): Promise<FsEntry[]> {
    const adapter = await getFileSystemAdapter();
    return adapter.readDir(entry);
  }

  async function handleSelectFile(entry: FsEntry) {
    if (!(await confirmDiscardIfDirty("open this file"))) return;
    try {
      await openEntry(entry);
      updateLastSession({ filePath: entry.path });
    } catch (error) {
      reportFailure(i18n.t.status.couldntOpenFile, error);
    }
  }

  async function handleCreateFile(dir: FsEntry, rawName: string) {
    // New files are `.mari` unless an extension was typed explicitly.
    const name = /\.[^./\\]+$/.test(rawName) ? rawName : `${rawName}${MARI_EXTENSION}`;
    const adapter = await getFileSystemAdapter();
    let created: FsEntry;
    try {
      created = await adapter.createFile(dir, name);
      // A zero-byte file isn't a readable zip, so a new `.mari` gets an empty
      // but valid bundle written into it straight away. Otherwise it would
      // fail to open the first time it was clicked.
      if (isMariFile(name)) {
        const empty = packMariBundle({ text: "", highlights: [], notes: {}, history: {} });
        await adapter.saveBinary({ name, content: "", handle: created.handle }, empty);
      } else if (isDocxFile(name)) {
        // Same reasoning: an empty `.docx` still has to be a valid Word file.
        await adapter.saveBinary({ name, content: "", handle: created.handle }, markdownToDocx(""));
      }
    } catch (error) {
      reportFailure(i18n.t.status.couldntCreateFile, error);
      return;
    }
    sidebarRefreshKey++;

    if (!(await confirmDiscardIfDirty("open the new file"))) return;
    try {
      await openEntry(created);
      updateLastSession({ filePath: created.path });
    } catch (error) {
      reportFailure(i18n.t.status.couldntOpenFile, error);
    }
  }

  /**
   * Moves a file or folder into another folder, dragged in the tree.
   *
   * The move itself is one call. The work is everything filed *by path*: the
   * open document, the unsaved chapters put by for later, the reading places,
   * and which folders were expanded. None of those follow a rename on their
   * own, and a missed one strands unsaved work under a name nothing points at.
   */
  async function handleMoveEntry(source: FsEntry, targetDir: FsEntry, sourceParent: FsEntry) {
    if (!canDrop(source, targetDir)) return;

    const adapter = await getFileSystemAdapter();
    const from = source.path;
    try {
      const moved = await adapter.moveEntry(source, targetDir, sourceParent);
      const to = moved.path;

      // Unsaved chapters and reading places are keyed by path; re-file them
      // before anything can look them up under the old name.
      // The open document keeps its identity: same text, same unsaved state,
      // just a different address on disk.
      pathChanged(from, to);
      sidebarRefreshKey++;
      flash(i18n.t.status.movedTo(targetDir.name));
    } catch (error) {
      reportFailure(i18n.t.status.couldntMove(source.name), error);
    }
  }

  /** Re-files every key under a moved path, in place. */
  /**
   * Gives a file or folder a new name where it stands.
   *
   * The same bookkeeping a move needs: unsaved chapters, reading places and
   * which folders are open are all filed by path, and the open document has to
   * follow its file rather than be left pointing at a name nothing answers to.
   */
  async function handleRenameEntry(entry: FsEntry, name: string, parent: FsEntry) {
    const problem = renameProblem(entry.name, name);
    // Typing the same name back, or clicking away without changing it, is a
    // writer saying never mind. Nothing to report.
    if (problem === "unchanged" || problem === "empty") return;
    if (problem) {
      flash(
        problem === "taken"
          ? i18n.t.sidebar.renameProblemTaken
          : problem === "reserved"
            ? i18n.t.sidebar.renameProblemReserved
            : i18n.t.sidebar.renameProblemForbidden,
        5000,
      );
      return;
    }

    const adapter = await getFileSystemAdapter();
    const from = entry.path;
    const to = renamedPath(from, name.trim());
    try {
      await adapter.renameEntry(entry, name.trim(), parent);

      pathChanged(from, to);
      sidebarRefreshKey++;
    } catch (error) {
      reportFailure(i18n.t.status.couldntRename(entry.name), error);
    }
  }

  /**
   * Everything Mari files by path, re-filed after a move or a rename.
   *
   * Unsaved chapters, reading places and which folders were open are all kept
   * under the path they belong to, and the open document has to follow its
   * file rather than be left pointing at a name nothing answers to. Written
   * once because it was written twice and a third caller forgot it entirely.
   */
  function pathChanged(from: string, to: string) {
    remapWithin(setAside, from, to);
    persistSetAside();
    remapWithin(places, from, to);
    persistPlaces();
    expandedFolders.rename(from, to);

    if (activePath && isWithin(activePath, from)) {
      const next = pathAfterMove(activePath, from, to);
      activePath = next;
      if (file) file = { ...file, name: basename(next), handle: next };
      updateLastSession({ filePath: next });
    }
  }

  /**
   * The same stores, when the file behind a path has gone for good.
   *
   * Without this they kept entries for deleted chapters indefinitely, text and
   * all: on this machine nineteen of forty-four remembered entries pointed at
   * files that no longer existed, and eighty kilobytes of it was the unsaved
   * text of chapters that had been deleted.
   */
  function pathGone(path: string) {
    forgetWithin(setAside, path);
    persistSetAside();
    forgetWithin(places, path);
    persistPlaces();
    expandedFolders.forget(path);
  }

  async function handleCreateFolder(dir: FsEntry, name: string) {
    const adapter = await getFileSystemAdapter();
    try {
      await adapter.createFolder(dir, name);
      sidebarRefreshKey++;
    } catch (error) {
      reportFailure(i18n.t.status.couldntCreateFolder, error);
    }
  }

  async function performDelete(entry: FsEntry, parent: FsEntry) {
    const adapter = await getFileSystemAdapter();
    try {
      await adapter.deleteEntry(entry, parent);
      // Nothing filed under that path means anything now. Deleting a folder
      // takes its contents with it, so this reaches underneath as well.
      pathGone(entry.path);
      sidebarRefreshKey++;
      // Close the open chapter completely, including when a folder holding it
      // is deleted. Clearing only the stored words left the page up, and the
      // next click saved that empty chapter against the following one.
      if (activePath && isWithin(activePath, entry.path)) {
        resetDocumentExtras();
        file = null;
        text = "";
        dirty = false;
        activePath = null;
        documentOpen = false;
        updateLastSession({ filePath: undefined });
      }
    } catch (error) {
      reportFailure(i18n.t.status.couldntDelete, error);
    }
  }

  function handleDeleteEntry(entry: FsEntry, parent: FsEntry) {
    if (deletePreference.skipConfirm) {
      performDelete(entry, parent);
      return;
    }
    pendingDelete = { entry, parent };
  }

  function handleTreeContextMenu(entry: FsEntry, parent: FsEntry, x: number, y: number) {
    treeContextMenu = { entry, parent, x, y };
  }

  function confirmPendingDelete(dontAskAgain: boolean) {
    if (!pendingDelete) return;
    const { entry, parent } = pendingDelete;
    pendingDelete = null;
    if (dontAskAgain) deletePreference.set(true);
    performDelete(entry, parent);
  }

  /** Guards against a save triggering itself; see saveThrough. */
  let savingThrough = false;

  /**
   * Writes the file now rather than waiting for Ctrl+S. Everything in the
   * chapter header behaves this way: cutting a passage takes it out of the
   * prose, and a synopsis or plan is a decision, not a draft. None of it
   * should be sitting only in memory when the app closes.
   */
  async function saveThrough() {
    // A document that's never been saved has nowhere to write yet, and a Save
    // As dialog mid-thought would be worse than waiting for the next save.
    if (!file || !isMariFile(file.name)) return;

    // Saving flushes the header's open box, which reports the change, which
    // lands back here. The save already in flight will pick it up, since it
    // flushes before it packs, so the nested call has nothing left to do.
    if (savingThrough) return;

    savingThrough = true;
    try {
      // handleSave reports its own failure and leaves the document dirty when
      // it fails, so a cut that didn't reach disk still shows as unsaved.
      await handleSave();
    } finally {
      savingThrough = false;
    }
  }

  async function persistCuts(next: MariCut[]) {
    currentCuts = next;
    dirty = true;
    await saveThrough();
  }

  async function persistChapter(next: MariSynopsis) {
    currentSynopsis = next;
    dirty = true;
    await saveThrough();
  }

  /** The current document packed as a `.mari` zip. */
  function buildBundle(): Uint8Array {
    // A synopsis or plan still being typed hasn't reached `currentSynopsis`
    // yet. Ctrl+S doesn't move focus, so without this the box's contents would
    // be dropped and the file written out without them.
    editorRef?.flushChapterHeader();
    return packMariBundle({
      text,
      highlights: editorRef?.flushHighlights() ?? currentHighlights,
      notes: currentChunkNotes,
      drafts: currentChunkDrafts,
      history: currentChunkHistory,
      synopsis: currentSynopsis,
      cuts: currentCuts,
      // Read from the editor rather than the copy held here: the brackets move
      // with every edit above them, and only the editor knows where they are now.
      worked: editorRef?.flushWorked() ?? currentWorked,
      manifest: activeBundle?.manifest,
      unknownParts: activeBundle?.unknownParts,
    });
  }

  function adoptBundle(bundle: ReturnType<typeof unpackMariBundle>, name: string, handle: unknown) {
    file = { name, content: bundle.text, handle };
    text = bundle.text;
    activeBundle = { manifest: bundle.manifest, unknownParts: bundle.unknownParts };
    // A bundle carries its own metadata, so nothing is read from a sidecar.
    currentHighlights = bundle.highlights;
    editorRef?.setPendingHighlights(bundle.highlights);
    currentChunkNotes = bundle.notes;
    editorRef?.setPendingChunkNotes(bundle.notes);
    currentChunkDrafts = bundle.drafts;
    editorRef?.setPendingChunkDrafts(bundle.drafts);
    currentChunkHistory = bundle.history;
    editorRef?.setPendingChunkHistory(bundle.history);
    currentSynopsis = bundle.synopsis;
    currentCuts = bundle.cuts;
    /**
     * A chapter saved before brackets existed carries none. Where the file
     * still says enough to place one (a highlight left on a passage that has
     * earlier wordings under the same id), the bracket is worked out on
     * opening, so an old chapter isn't left blank for work that was done.
     *
     * Only when the file has no brackets of its own. Once it has been saved
     * since, what it says is the truth and nothing is second-guessed.
     */
    const worked = bundle.worked.length > 0
      ? bundle.worked
      : inferWorked(bundle.text, bundle.highlights, bundle.history);
    currentWorked = worked;
    editorRef?.setPendingWorked(worked);
    documentOpen = true;
    dirty = false;
    activePath = typeof handle === "string" ? handle : null;
  }
  async function handleSaveAsMari(): Promise<boolean> {
    text = editorRef?.getValue() ?? text;
    try {
      const adapter = await getFileSystemAdapter();
      const saved = await adapter.saveBinaryAs(buildBundle(), `${baseName}${MARI_EXTENSION}`);
      if (!saved) return false; // dialog dismissed, not a failure
      activeBundle ??= { manifest: { format: "mari", version: MARI_FORMAT_VERSION }, unknownParts: {} };
      file = { ...saved, content: text };
      activePath = typeof saved.handle === "string" ? saved.handle : activePath;
      if (typeof saved.handle === "string") updateLastSession({ filePath: saved.handle });
      dirty = false;
      sidebarRefreshKey++;
      flash(i18n.t.status.saved);
      return true;
    } catch (error) {
      reportFailure(i18n.t.status.couldntSave, error);
      return false;
    }
  }

  /** True if the document reached disk. Reports its own failure either way. */
  async function handleSave(): Promise<boolean> {
    // Editor debounces its content sync for typing performance, so `text` can lag
    // behind by up to ~200ms; pull the true current content directly for saving.
    text = editorRef?.getValue() ?? text;

    // New documents are `.mari`, so an unsaved one goes straight to the bundle
    // path rather than being written out as plain text under a .mari name. The
    // sample chapter has a name but no file behind it, which is the same case:
    // there is nowhere to write, so ask.
    if (!file || file.handle == null) return handleSaveAsMari();

    try {
      const adapter = await getFileSystemAdapter();

      if (isMariFile(file.name)) {
        activeBundle ??= { manifest: { format: "mari", version: MARI_FORMAT_VERSION }, unknownParts: {} };
        const written = buildBundle();
        await adapter.saveBinary(file, written);
        // What is on disk is now this, so work put aside from here on is
        // measured against it rather than whatever was there when it opened.
        activeBase = fingerprint(written);
        file = { ...file, content: text };
        if (activePath) {
          setAside.delete(activePath);
          persistSetAside();
        }
        dirty = false;
        flash(i18n.t.status.saved);
        return true;
      }

      // A Word file saves back as Word. Like plain text it can only hold the
      // prose, so say so rather than letting the highlights quietly vanish.
      if (isDocxFile(file.name)) {
        const kept = editorRef?.flushHighlights() ?? [];
        await adapter.saveBinary(file, markdownToDocx(text));
        file = { ...file, content: text };
        dirty = false;
        flash(kept.length > 0 ? i18n.t.status.savedHighlightsNeedMari : i18n.t.status.saved);
        return true;
      }

      // Plain text file: the prose is saved, the extras aren't, so say so
      // rather than letting marks quietly vanish when the document is reopened.
      const marks = editorRef?.flushHighlights() ?? [];
      await adapter.save(file, text);
      file = { ...file, content: text };
      dirty = false;
      flash(marks.length > 0 ? i18n.t.status.savedMarksNeedMari : i18n.t.status.saved);
      return true;
    } catch (error) {
      // The document stays dirty, so the unsaved dot remains and the close
      // guard still fires. Nothing here pretends the write happened.
      reportFailure(i18n.t.status.couldntSave, error);
      return false;
    }
  }

  /** Plain-text export; the marks and notes stay behind. */
  /**
   * Writes a copy in whichever format was chosen in the dialog. The open
   * document is left alone: this is a copy going somewhere, not a move.
   *
   * Only `.mari` carries the highlights, notes, plan and drawer, so exporting
   * to anything else says what stayed behind rather than losing it quietly.
   */
  async function handleSaveAs() {
    text = editorRef?.getValue() ?? text;
    try {
      const adapter = await getFileSystemAdapter();
      const target = await adapter.chooseSaveTarget(OPENABLE, `${baseName}${MARI_EXTENSION}`);
      if (!target) return; // dialog dismissed, not a failure

      let data: Uint8Array;
      if (isMariFile(target.name)) {
        data = buildBundle();
      } else if (isDocxFile(target.name)) {
        data = markdownToDocx(text);
      } else {
        data = new TextEncoder().encode(text);
      }

      await adapter.saveBinary({ name: target.name, content: text, handle: target.handle }, data);
      const kept = isMariFile(target.name) || (editorRef?.flushHighlights() ?? []).length === 0;
      flash(kept ? i18n.t.status.exported : i18n.t.status.exportedHighlightsStay);
      sidebarRefreshKey++;
    } catch (error) {
      reportFailure(i18n.t.status.couldntExport, error);
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && distractionFree) {
      setFocusMode(false);
      return;
    }

    // F11 is what fullscreen is everywhere else, so it toggles focus mode
    // both ways. Prevented because the webview would otherwise take the key
    // and go fullscreen on its own, leaving the toolbar showing.
    if (e.code === "F11" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      setFocusMode(!distractionFree);
      return;
    }

    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;

    // Matched on the physical key rather than the character it produces. A
    // non-Latin layout reports Ctrl+S as "ы", and even on a Latin one holding
    // Shift reports "S" rather than "s", so Ctrl+Shift+S and Ctrl+Shift+O
    // matched nothing at all. `code` names the key by where it sits.
    switch (e.code) {
      case "KeyS":
        e.preventDefault();
        if (e.shiftKey) handleSaveAs();
        else handleSave();
        break;
      case "KeyO":
        e.preventDefault();
        if (e.shiftKey) handleOpenFolder();
        else handleOpen();
        break;
      case "KeyN":
        e.preventDefault();
        handleNew();
        break;
      case "KeyV":
        // Only the Shift version is ours; plain Ctrl+V must stay paste.
        if (!e.shiftKey || !canPreview) break;
        e.preventDefault();
        previewMode = !previewMode;
        break;
    }
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div class="shell">
  {#if runningInTauri && !distractionFree}
    <TitleBar
      onNew={handleNew}
      onOpenFile={handleOpen}
      onOpenFolder={handleOpenFolder}
      onSave={handleSave}
      onExportAs={handleSaveAs}
    />
  {/if}
  <div
    class="app"
    class:distraction-free={distractionFree}
    style="--focus-nudge: {focusNudge}px"
  >
  <header class="toolbar">
    <div class="toolbar-group">
      {#if !runningInTauri}
        <FileMenu
          onNew={handleNew}
          onOpenFile={handleOpen}
          onOpenFolder={handleOpenFolder}
          onSave={handleSave}
          onExportAs={handleSaveAs}
        />
      {/if}
      {#if openedFolder}
        <button
          class="icon-btn"
          onclick={() => (sidebarVisible = !sidebarVisible)}
          title={i18n.t.toolbar.toggleSidebar}
          aria-label={i18n.t.toolbar.toggleSidebar}
        >
          <Icon name="sidebar" />
        </button>
      {/if}
    </div>

    <div class="filename">
      {#if documentOpen}
        <span class="dot" class:visible={dirty}></span>
        {displayName}
      {/if}
    </div>

    <div class="toolbar-group">
      <span class="status">{statusMessage}</span>
      {#if documentOpen}
        <button
          class="icon-btn"
          class:active={paragraphStyle.current === "book"}
          onclick={() => paragraphStyle.toggle()}
          title={paragraphStyle.current === "book" ? i18n.t.toolbar.bookLayout : i18n.t.toolbar.spacedLayout}
          aria-label={i18n.t.toolbar.paragraphLayout}
          aria-pressed={paragraphStyle.current === "book"}
        >
          <Icon name={paragraphStyle.current === "book" ? "paragraph-book" : "paragraph-spaced"} />
        </button>
      {/if}
      {#if canPreview}
        <button
          class="icon-btn"
          onclick={() => (previewMode = !previewMode)}
          title={previewMode ? i18n.t.toolbar.edit : i18n.t.toolbar.preview}
          aria-label={i18n.t.toolbar.togglePreview}
        >
          <Icon name={previewMode ? "pencil" : "article"} />
        </button>
        <MarkdownHelp />
      {/if}
    </div>
  </header>

  <div class="body">
    {#if showSidebar && openedFolder}
      <Sidebar
        folder={openedFolder}
        {activePath}
        {loadChildren}
        onSelectFile={handleSelectFile}
        onCreateFile={handleCreateFile}
        onCreateFolder={handleCreateFolder}
        onContextMenu={handleTreeContextMenu}
        onMove={handleMoveEntry}
        onRename={handleRenameEntry}
        {renamingPath}
        onRenamingPathChange={(path) => (renamingPath = path)}
        refreshKey={sidebarRefreshKey}
      />
    {/if}
    <main class="editor-wrap">
      {#if !documentOpen}
        <div class="nothing-open">
          <p>{i18n.t.document.nothingOpen}</p>
          <p class="hint">{i18n.t.document.nothingOpenHint}</p>
        </div>
      {:else}
      <div class="pane" class:hidden={showPreview}>
        <Editor
          value={text}
          {onChange}
          onHighlightsChange={handleHighlightsChange}
          initialHighlights={currentHighlights}
          initialChunkHistory={currentChunkHistory}
          onChunkHistoryChange={handleChunkHistoryChange}
          initialChunkNotes={currentChunkNotes}
          onChunkNoteChange={handleChunkNoteChange}
          initialChunkDrafts={currentChunkDrafts}
          onChunkDraftChange={handleChunkDraftChange}
          initialWorked={currentWorked}
          onWorkedChange={handleWorkedChange}
          focusMode={distractionFree}
          plain={!isMariFile(displayName)}
          initialPosition={initialPlace}
          onPlaceChange={rememberPlaceSoon}
          cuts={currentCuts}
          onCutsChange={persistCuts}
          chapter={currentSynopsis}
          onChapterChange={persistChapter}
          bind:this={editorRef}
        />
      </div>
      {#if canPreview}
        <div class="pane" class:hidden={!showPreview}>
          <Preview {text} />
        </div>
      {/if}
      {/if}
      <button
        class="focus-fab"
        onclick={() => setFocusMode(!distractionFree)}
        title={distractionFree ? i18n.t.toolbar.showToolbar : i18n.t.toolbar.focusMode}
        aria-label={i18n.t.toolbar.toggleFocusMode}
      >
        <Icon name={distractionFree ? "minimize" : "maximize"} />
      </button>
    </main>
  </div>


  <footer class="status-bar">
    {#if documentOpen}
      <span>{i18n.t.document.words(wordCount)}</span>
      <span>{i18n.t.document.characters(charCount)}</span>
    {/if}
  </footer>
  </div>

  {#if discardPrompt}
    <ConfirmDialog
      title={i18n.t.dialog.discardTitle}
      message={i18n.t.dialog.discardMessage(displayName)}
      confirmLabel={i18n.t.dialog.discard}
      showDontAskAgain={false}
      onConfirm={() => answerDiscard(true)}
      onCancel={() => answerDiscard(false)}
    />
  {/if}

  {#if pendingDelete}
    <ConfirmDialog
      title={i18n.t.dialog.deleteTitle(pendingDelete.entry.name)}
      message={pendingDelete.entry.kind === "directory"
        ? i18n.t.dialog.deleteFolderMessage
        : i18n.t.dialog.deleteFileMessage}
      onConfirm={confirmPendingDelete}
      onCancel={() => (pendingDelete = null)}
    />
  {/if}

  {#if treeContextMenu}
    <ContextMenu
      x={treeContextMenu.x}
      y={treeContextMenu.y}
      items={[
        {
          label: i18n.t.sidebar.rename,
          icon: "pencil",
          shortcut: "F2",
          onClick: () => (renamingPath = treeContextMenu!.entry.path),
        },
        {
          label: i18n.t.dialog.delete,
          icon: "trash",
          danger: true,
          onClick: () => handleDeleteEntry(treeContextMenu!.entry, treeContextMenu!.parent),
        },
      ]}
      onDismiss={() => (treeContextMenu = null)}
    />
  {/if}
</div>

<style>
  .shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }

  .app {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
  }

  .toolbar {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    padding: var(--space-2) var(--space-4);
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface);
    gap: var(--space-4);
    flex-shrink: 0;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }

  .toolbar-group {
    display: flex;
    align-items: center;
    gap: var(--space-1);
  }

  .toolbar-group:last-child {
    justify-self: end;
  }

  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    padding: 0;
    border: none;
    background: transparent;
    border-radius: var(--radius);
    color: var(--color-text-muted);
    cursor: pointer;
    transition: background-color 0.12s ease, color 0.12s ease;
  }

  .icon-btn:hover {
    background: var(--color-hover);
    color: var(--color-text);
  }

  .filename {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    color: var(--color-text-muted);
    font-size: 0.8rem;
    letter-spacing: 0.01em;
    white-space: nowrap;
  }

  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-accent);
    opacity: 0;
    transition: opacity 0.15s ease;
  }

  .dot.visible {
    opacity: 1;
  }

  .status {
    font-size: 0.75rem;
    color: var(--color-text-muted);
    min-width: 2.5rem;
    text-align: right;
  }

  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }

  .editor-wrap {
    position: relative;
    flex: 1;
    min-width: 0;
    height: 100%;
  }

  .pane {
    height: 100%;
  }

  .pane.hidden {
    display: none;
  }

  .focus-fab {
    position: absolute;
    bottom: 20px;
    right: 20px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 38px;
    height: 38px;
    padding: 0;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    border-radius: 50%;
    color: var(--color-text-muted);
    cursor: pointer;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.1);
    transition: background-color 0.12s ease, color 0.12s ease;
    z-index: 10;
  }

  .focus-fab:hover {
    background: var(--color-hover);
    color: var(--color-text);
  }

  .nothing-open {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 100%;
    color: var(--color-text-muted);
    font-size: 0.9rem;
    user-select: none;
  }

  .nothing-open p {
    margin: 0;
  }

  .nothing-open .hint {
    font-size: 0.82rem;
    opacity: 0.75;
  }

  .status-bar {
    display: flex;
    gap: var(--space-4);
    justify-content: flex-end;
    padding: var(--space-2) var(--space-4);
    font-size: 0.75rem;
    color: var(--color-text-muted);
    border-top: 1px solid var(--color-border);
    background: var(--color-surface);
    flex-shrink: 0;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }

  /* Focus mode is meant to read like the browser's own F11: real fullscreen,
     nothing on screen but the prose. The focus button goes too; Esc is the
     way back out, same as F11 fullscreen anywhere else. */
  /* Padding rather than a transform: CodeMirror works out where a click
     landed from real layout, and moving the content with a transform would
     put the cursor somewhere other than where the pointer was.

     Twice the nudge, because the prose is centred in whatever room is left:
     adding 2n on the left moves the middle by n. */
  .distraction-free :global(.cm-scroller) {
    padding-left: calc(var(--prose-gutter, 1rem) + var(--focus-nudge, 0px) * 2);
  }

  .distraction-free .toolbar,
  .distraction-free .status-bar,
  .distraction-free .focus-fab {
    display: none;
  }
</style>
