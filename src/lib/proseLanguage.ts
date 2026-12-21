import { markdown } from "@codemirror/lang-markdown";
import { syntaxHighlighting, HighlightStyle } from "@codemirror/language";
import { hideMarkers } from "$lib/hideMarkers";
import { tags } from "@lezer/highlight";
import { Strikethrough } from "@lezer/markdown";

// Subtle, prose-first styling: markup characters recede, emphasis reads naturally.
const proseHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "600" },
  // Once the `#` characters are hidden, nothing but size separates a
  // chapter title from a scene heading.
  { tag: tags.heading1, fontWeight: "700", fontSize: "1.5em", lineHeight: "1.3" },
  { tag: tags.heading2, fontWeight: "700", fontSize: "1.25em", lineHeight: "1.35" },
  { tag: tags.heading3, fontWeight: "600", fontSize: "1.1em" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "var(--color-accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--color-accent)" },
  { tag: tags.monospace, fontFamily: "ui-monospace, monospace", color: "var(--color-text-muted)" },
  // Full-strength text: the rule down the left already says it's a quote,
  // and greying it makes quoted prose harder to read than the rest.
  { tag: tags.quote, fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "var(--color-text-muted)" },
  { tag: tags.contentSeparator, color: "var(--color-text-muted)" },
]);

/** Use identical block syntax and typography in chapters and their drafts. */
export function proseLanguage(plain = false) {
  return [
    markdown({
      extensions: [
        // A line of dashes under a paragraph is a scene break in prose.
        { remove: ["SetextHeading", "IndentedCode"] },
        // Rich editors already store inline styles independently of the text.
        plain ? Strikethrough : { remove: ["Emphasis"] },
      ],
      // Don't continue Markdown lists when a dialogue line starts with a dash.
      addKeymap: false,
    }),
    syntaxHighlighting(proseHighlightStyle),
    plain ? [] : hideMarkers(),
  ];
}
