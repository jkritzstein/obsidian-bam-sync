import { describe, expect, it } from "vitest";
import { conflictCopyPath, isSyncablePath, normalizeNotePath } from "../src/pathRules";

describe("normalizeNotePath", () => {
  it("accepts plain markdown paths", () => {
    expect(normalizeNotePath("Songs/Lion Heart.md")).toBe("Songs/Lion Heart.md");
    expect(normalizeNotePath("Inbox.md")).toBe("Inbox.md");
  });

  it("normalizes separators and leading slashes", () => {
    expect(normalizeNotePath("/Songs/Lion.md")).toBe("Songs/Lion.md");
    expect(normalizeNotePath("Songs\\Lion.md")).toBe("Songs/Lion.md");
  });

  it("rejects traversal and empty segments", () => {
    expect(normalizeNotePath("../secrets.md")).toBeNull();
    expect(normalizeNotePath("Songs/../.obsidian/config.md")).toBeNull();
    expect(normalizeNotePath("Songs//Lion.md")).toBeNull();
    expect(normalizeNotePath("")).toBeNull();
  });

  it("rejects non-markdown files", () => {
    expect(normalizeNotePath("Songs/demo.mp3")).toBeNull();
    expect(normalizeNotePath("Songs/Lion")).toBeNull();
  });

  it("rejects excluded folders (default and custom)", () => {
    expect(normalizeNotePath(".obsidian/workspace.md")).toBeNull();
    expect(normalizeNotePath(".trash/Old.md")).toBeNull();
    expect(normalizeNotePath("Private/Diary.md", ["Private"])).toBeNull();
    expect(normalizeNotePath("Songs/Lion.md", ["Private"])).toBe("Songs/Lion.md");
  });
});

describe("isSyncablePath", () => {
  it("mirrors normalizeNotePath", () => {
    expect(isSyncablePath("Songs/Lion.md")).toBe(true);
    expect(isSyncablePath(".obsidian/app.md")).toBe(false);
  });
});

describe("conflictCopyPath", () => {
  it("inserts a timestamped conflict suffix before .md", () => {
    const date = new Date(2026, 6, 18, 12, 4);
    expect(conflictCopyPath("Songs/Lion.md", date)).toBe("Songs/Lion (conflict 2026-07-18 1204).md");
  });
});
