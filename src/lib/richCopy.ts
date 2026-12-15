import { renderMarkdown } from "./markdownHtml";
import { copyText } from "./clipboard";
import { htmlToMarkdown } from "./htmlToMarkdown";
import { hasInlineStyles, markdownSlice, pasteInline } from "./inlineStyles";
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

// An exact round trip, even for leading spaces and selections that cut
// through a styled word. Other apps still get ordinary text and HTML.
const MARI_MARKDOWN = "application/x-mari-markdown";

function writeBothFlavours(event: ClipboardEvent, view: EditorView): boolean {
  const { state } = view;
  const ranges = state.selection.ranges.filter((r) => !r.empty);
  if (!ranges.length || !event.clipboardData) return false;

  const markdown = ranges.map((r) => markdownSlice(state, r.from, r.to)).join(state.lineBreak);
  const html = renderMarkdown(markdown);
  if (!html) return false;

  const plain = ranges.map((r) => state.sliceDoc(r.from, r.to)).join(state.lineBreak);
  event.clipboardData.setData("text/plain", plain);
  event.clipboardData.setData("text/html", html);
  try {
    event.clipboardData.setData(MARI_MARKDOWN, markdown);
  } catch {
    // Some webviews only accept the two standard formats.
  }
  event.preventDefault();
  return true;
}

/**
 * Takes the formatted version of what was pasted, when there is one.
 *
 * Word, Google Docs and web pages all put HTML on the clipboard next to the
 * plain text. Letting the default paste happen takes the plain version and
 * throws the formatting away, so a bold sentence from Word arrives flat.
 */
function pasteAsMarkdown(event: ClipboardEvent, view: EditorView): boolean {
  const data = event.clipboardData;
  if (!data || view.state.readOnly) return false;
  const rich = hasInlineStyles(view.state);
  let markdown = data.getData(MARI_MARKDOWN);
  if (!markdown) {
    const html = data.getData("text/html");
    // Let CodeMirror paste plain text literally, including typed asterisks.
    if (!html) return false;
    markdown = htmlToMarkdown(html, rich);
    if (!markdown) return false;

    // In a source file, keep the original spelling of Markdown and code.
    // In a rich editor the same words can have very different formatting.
    if (!rich) {
      const plain = data.getData("text/plain");
      const words = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, "").toLowerCase();
      if (plain && words(plain) === words(markdown)) return false;
    }
  }

  event.preventDefault();
  if (rich) pasteInline(view, markdown);
  else view.dispatch(view.state.replaceSelection(markdown), { userEvent: "input.paste", scrollIntoView: true });
  return true;
}

/**
 * Puts a passage on the clipboard in both flavours, for the copy buttons.
 *
 * The editor's own Ctrl+C goes through the handlers above, which can write
 * straight into the copy event. A button has no event to write into, so it has
 * to ask the clipboard directly — and the plain-text call every button used
 * before wrote only the Markdown. Pasting a chapter into anywhere that shows
 * formatted text put literal asterisks on the page.
 */
export async function copyRichText(markdown: string): Promise<void> {
  const html = renderMarkdown(markdown);
  if (!html) {
    await copyText(markdown);
    return;
  }

  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([markdown], { type: "text/plain" }),
          "text/html": new Blob([html], { type: "text/html" }),
        }),
      ]);
      return;
    }
  } catch {
    // Falls through. WebKitGTK, which is what the app runs on, refuses this
    // call outside a few narrow conditions — the same reason copyText has a
    // fallback of its own.
  }

  await copyBothViaEvent(markdown, html);
}

/**
 * The old way, which still carries both flavours.
 *
 * A copy event is the one place both can be set without asking permission, so
 * one is provoked: an off-screen box is selected to give the command something
 * to act on, and the event it fires is answered with the real pair. The box's
 * own contents never reach the clipboard.
 */
function copyBothViaEvent(markdown: string, html: string): Promise<void> {
  return new Promise((resolve) => {
    const onCopy = (event: ClipboardEvent) => {
      event.clipboardData?.setData("text/plain", markdown);
      event.clipboardData?.setData("text/html", html);
      event.preventDefault();
    };

    const scratch = document.createElement("textarea");
    scratch.value = markdown;
    scratch.style.position = "fixed";
    scratch.style.top = "-9999px";
    scratch.style.opacity = "0";
    scratch.setAttribute("readonly", "");
    document.body.appendChild(scratch);
    scratch.select();

    document.addEventListener("copy", onCopy, true);
    try {
      document.execCommand("copy");
    } finally {
      document.removeEventListener("copy", onCopy, true);
      scratch.remove();
      resolve();
    }
  });
}

export function richCopy(): Extension {
  return EditorView.domEventHandlers({
    copy: (event, view) => writeBothFlavours(event, view),
    cut: (event, view) => {
      if (!writeBothFlavours(event, view)) return false;
      // preventDefault above stops the browser removing the text, so the cut
      // has to be made here or it would behave as a copy.
      if (!view.state.readOnly) {
        view.dispatch(view.state.replaceSelection(""), { userEvent: "delete.cut", scrollIntoView: true });
      }
      return true;
    },
    paste: (event, view) => pasteAsMarkdown(event, view),
  });
}
