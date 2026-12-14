import { describe, expect, it } from "vitest";
import { fingerprint, readChapter, resolveSetAside, type SetAsideWork } from "./setAside";
import { packMariBundle, unpackMariBundle } from "./mariBundle";

const bytes = (...values: number[]) => new Uint8Array(values);

describe("fingerprint", () => {
  it("is the same for the same bytes", () => {
    expect(fingerprint(bytes(1, 2, 3))).toBe(fingerprint(bytes(1, 2, 3)));
  });

  it("changes when a single byte changes", () => {
    expect(fingerprint(bytes(1, 2, 3))).not.toBe(fingerprint(bytes(1, 2, 4)));
  });

  it("changes when the length changes", () => {
    expect(fingerprint(bytes(1, 2, 3))).not.toBe(fingerprint(bytes(1, 2, 3, 0)));
  });

  it("tells apart the same bytes in a different order", () => {
    expect(fingerprint(bytes(1, 2))).not.toBe(fingerprint(bytes(2, 1)));
  });

  it("handles an empty file", () => {
    expect(fingerprint(bytes())).toBe(fingerprint(bytes()));
    expect(fingerprint(bytes())).not.toBe(fingerprint(bytes(0)));
  });

  it("stays inside 32 bits however long the file is", () => {
    const long = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(fingerprint(long)).toMatch(/^[0-9a-z]+-[0-9a-z]+$/);
  });
});

describe("readChapter", () => {
  const chapter = (text: string) => packMariBundle({ text, highlights: [], notes: {}, history: {} });
  const disk = chapter("The chapter is still here.");

  it("shows the file without destroying a draft inside an empty copy", () => {
    const damaged = packMariBundle({
      text: "", highlights: [{ from: 0, to: 1629, id: "old", stateId: "rewrite" }],
      notes: {}, history: {}, drafts: { old: "Not lost" },
    });
    const waiting = { bytes: damaged, base: fingerprint(disk) };
    const result = readChapter(disk, waiting);
    expect(result.source).toBe("recovery");
    expect(result.bundle.text).toBe("The chapter is still here.");
    expect(unpackMariBundle(waiting.bytes).drafts.old).toBe("Not lost");
  });

  it("does not let a broken zip hide the manuscript", () => {
    const result = readChapter(disk, { bytes: bytes(1, 2, 3), base: fingerprint(disk) });
    expect(result.source).toBe("recovery");
    expect(result.bundle.text).toBe("The chapter is still here.");
  });

  it("restores a real edit, including a blank chapter with notes", () => {
    const result = readChapter(disk, { bytes: chapter("A rewrite."), base: fingerprint(disk) });
    expect(result.bundle.text).toBe("A rewrite.");
    const blank = chapter("");
    const notes = packMariBundle({ text: "", notes: { a: "Idea" }, highlights: [], history: {} });
    expect(readChapter(blank, { bytes: notes, base: fingerprint(blank) }).bundle.notes.a).toBe("Idea");
  });
});

describe("resolveSetAside", () => {
  const disk = bytes(10, 20, 30);
  const unsaved = bytes(10, 20, 30, 40);

  it("opens the file when nothing was set aside", () => {
    expect(resolveSetAside(disk, undefined)).toEqual({
      bytes: disk,
      restored: false,
      dropped: false,
    });
  });

  it("puts unsaved changes back when the file is untouched", () => {
    const waiting: SetAsideWork = { bytes: unsaved, base: fingerprint(disk) };
    expect(resolveSetAside(disk, waiting)).toEqual({
      bytes: unsaved,
      restored: true,
      dropped: false,
    });
  });

  it("drops them when the file has changed underneath", () => {
    // What a pull from another machine does.
    const waiting: SetAsideWork = { bytes: unsaved, base: fingerprint(bytes(1, 1, 1)) };
    expect(resolveSetAside(disk, waiting)).toEqual({
      bytes: disk,
      restored: false,
      dropped: true,
    });
  });

  it("drops work that never recorded what it was based on", () => {
    // Set aside by an older Mari. It cannot be shown to match, so it can't be
    // trusted over the file.
    const waiting: SetAsideWork = { bytes: unsaved, base: null };
    expect(resolveSetAside(disk, waiting)).toEqual({
      bytes: disk,
      restored: false,
      dropped: true,
    });
  });
});
