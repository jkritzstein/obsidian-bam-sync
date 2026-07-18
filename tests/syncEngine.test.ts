import { beforeEach, describe, expect, it } from "vitest";
import { RemoteRepo, SyncEngine, SyncStateMap, VaultFS } from "../src/syncEngine";
import { gitBlobSha } from "../src/blobSha";
import { DEFAULT_EXCLUDED_FOLDERS } from "../src/pathRules";
import type { RemoteEntry, RemoteFile } from "../src/github";

// -- in-memory fakes ---------------------------------------------------------

class FakeRepo implements RemoteRepo {
  files = new Map<string, { content: string; sha: string }>();

  async seed(path: string, content: string) {
    this.files.set(path, { content, sha: await gitBlobSha(content) });
  }

  async listMarkdownFiles(): Promise<RemoteEntry[]> {
    return [...this.files.entries()]
      .filter(([path]) => /\.md$/i.test(path))
      .map(([path, f]) => ({ path, sha: f.sha }));
  }

  async getFile(path: string): Promise<RemoteFile | null> {
    const f = this.files.get(path);
    return f ? { path, sha: f.sha, content: f.content } : null;
  }

  async putFile(path: string, content: string, _message: string, sha?: string) {
    const existing = this.files.get(path);
    // GitHub semantics: updates need the current sha; creates need none.
    if (existing && existing.sha !== sha) return { conflict: true };
    if (!existing && sha) return { conflict: true };
    const newSha = await gitBlobSha(content);
    this.files.set(path, { content, sha: newSha });
    return { conflict: false, sha: newSha };
  }

  async deleteFile(path: string, _message: string, sha: string) {
    const existing = this.files.get(path);
    if (!existing) return { conflict: false };
    if (existing.sha !== sha) return { conflict: true };
    this.files.delete(path);
    return { conflict: false };
  }
}

class FakeFS implements VaultFS {
  files = new Map<string, string>();

  async listMarkdownPaths() {
    return [...this.files.keys()].filter((p) => /\.md$/i.test(p));
  }
  async read(path: string) {
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`missing local file ${path}`);
    return content;
  }
  async write(path: string, content: string) {
    this.files.set(path, content);
  }
  async remove(path: string) {
    this.files.delete(path);
  }
  async exists(path: string) {
    return this.files.has(path);
  }
}

// -- harness ------------------------------------------------------------------

let repo: FakeRepo;
let fs: FakeFS;
let state: SyncStateMap;
let engine: SyncEngine;

function makeEngine(excluded: string[] = [...DEFAULT_EXCLUDED_FOLDERS]) {
  return new SyncEngine(repo, fs, state, excluded, async () => {});
}

/// Marks a path as cleanly synced on both sides.
async function synced(path: string, content: string) {
  await repo.seed(path, content);
  fs.files.set(path, content);
  state[path] = await gitBlobSha(content);
}

beforeEach(() => {
  repo = new FakeRepo();
  fs = new FakeFS();
  state = {};
  engine = makeEngine();
});

// -- tests ---------------------------------------------------------------------

describe("fullSync", () => {
  it("pulls remote-only notes into the vault", async () => {
    await repo.seed("Songs/Lion.md", "# Lion\nroar");
    const report = await engine.fullSync();
    expect(report.pulled).toEqual(["Songs/Lion.md"]);
    expect(fs.files.get("Songs/Lion.md")).toBe("# Lion\nroar");
    expect(state["Songs/Lion.md"]).toBeDefined();
  });

  it("pushes local-only notes to the repo", async () => {
    fs.files.set("Ideas/New.md", "an idea");
    const report = await engine.fullSync();
    expect(report.pushed).toEqual(["Ideas/New.md"]);
    expect(repo.files.get("Ideas/New.md")?.content).toBe("an idea");
  });

  it("does nothing when both sides are in sync", async () => {
    await synced("Songs/Lion.md", "# Lion");
    const report = await engine.fullSync();
    expect(report.pushed).toEqual([]);
    expect(report.pulled).toEqual([]);
    expect(report.conflicts).toEqual([]);
  });

  it("pulls remote edits when local is unchanged", async () => {
    await synced("Songs/Lion.md", "v1");
    await repo.seed("Songs/Lion.md", "v2 (edited elsewhere)");
    const report = await engine.fullSync();
    expect(report.pulled).toEqual(["Songs/Lion.md"]);
    expect(fs.files.get("Songs/Lion.md")).toBe("v2 (edited elsewhere)");
  });

  it("pushes local edits when remote is unchanged", async () => {
    await synced("Songs/Lion.md", "v1");
    fs.files.set("Songs/Lion.md", "v2 local");
    const report = await engine.fullSync();
    expect(report.pushed).toEqual(["Songs/Lion.md"]);
    expect(repo.files.get("Songs/Lion.md")?.content).toBe("v2 local");
  });

  it("keeps both versions as a conflict copy when both sides diverged", async () => {
    await synced("Songs/Lion.md", "base");
    fs.files.set("Songs/Lion.md", "local edit");
    await repo.seed("Songs/Lion.md", "remote edit");

    const report = await engine.fullSync();

    expect(report.conflicts).toEqual(["Songs/Lion.md"]);
    // Local wins the canonical path…
    expect(fs.files.get("Songs/Lion.md")).toBe("local edit");
    expect(repo.files.get("Songs/Lion.md")?.content).toBe("local edit");
    // …and the remote version survives as a conflict copy on both sides.
    const copyPath = [...fs.files.keys()].find((p) => p.includes("(conflict"));
    expect(copyPath).toBeDefined();
    expect(fs.files.get(copyPath!)).toBe("remote edit");
    expect(repo.files.get(copyPath!)?.content).toBe("remote edit");
  });

  it("deletes locally when a previously synced note was removed remotely", async () => {
    await synced("Songs/Old.md", "old");
    repo.files.delete("Songs/Old.md");
    const report = await engine.fullSync();
    expect(report.deletedLocal).toEqual(["Songs/Old.md"]);
    expect(fs.files.has("Songs/Old.md")).toBe(false);
    expect(state["Songs/Old.md"]).toBeUndefined();
  });

  it("deletes remotely when a previously synced note was removed locally", async () => {
    await synced("Songs/Old.md", "old");
    fs.files.delete("Songs/Old.md");
    const report = await engine.fullSync();
    expect(report.deletedRemote).toEqual(["Songs/Old.md"]);
    expect(repo.files.has("Songs/Old.md")).toBe(false);
  });

  it("never syncs excluded folders in either direction", async () => {
    fs.files.set(".obsidian/workspace.md", "local config");
    await repo.seed(".trash/Old.md", "trashed");
    const report = await engine.fullSync();
    expect(report.pushed).toEqual([]);
    expect(report.pulled).toEqual([]);
    expect(repo.files.has(".obsidian/workspace.md")).toBe(false);
    expect(fs.files.has(".trash/Old.md")).toBe(false);
  });

  it("respects custom excluded folders", async () => {
    engine = makeEngine([...DEFAULT_EXCLUDED_FOLDERS, "Private"]);
    fs.files.set("Private/Diary.md", "secret");
    await engine.fullSync();
    expect(repo.files.has("Private/Diary.md")).toBe(false);
  });
});

describe("pushFile", () => {
  it("skips when content matches the sync state", async () => {
    await synced("Songs/Lion.md", "same");
    await engine.pushFile("Songs/Lion.md");
    expect(repo.files.get("Songs/Lion.md")?.content).toBe("same");
  });

  it("preserves a remote edit as a conflict copy when pushing over it", async () => {
    await synced("Songs/Lion.md", "base");
    await repo.seed("Songs/Lion.md", "remote edit");
    fs.files.set("Songs/Lion.md", "local edit");

    await engine.pushFile("Songs/Lion.md");

    expect(repo.files.get("Songs/Lion.md")?.content).toBe("local edit");
    const copyPath = [...fs.files.keys()].find((p) => p.includes("(conflict"));
    expect(fs.files.get(copyPath!)).toBe("remote edit");
  });
});

describe("deleteRemote", () => {
  it("restores the remote version instead of deleting newer remote content", async () => {
    await synced("Songs/Lion.md", "base");
    await repo.seed("Songs/Lion.md", "remote edit after last sync");
    fs.files.delete("Songs/Lion.md");

    const report = {
      pushed: [], pulled: [], deletedLocal: [], deletedRemote: [], conflicts: [], errors: [],
    };
    await engine.deleteRemote("Songs/Lion.md", report);

    expect(repo.files.has("Songs/Lion.md")).toBe(true);
    expect(fs.files.get("Songs/Lion.md")).toBe("remote edit after last sync");
    expect(report.conflicts).toEqual(["Songs/Lion.md"]);
  });
});

describe("renameFile", () => {
  it("moves the note remotely", async () => {
    await synced("Songs/Old Name.md", "content");
    fs.files.delete("Songs/Old Name.md");
    fs.files.set("Songs/New Name.md", "content");

    await engine.renameFile("Songs/Old Name.md", "Songs/New Name.md");

    expect(repo.files.has("Songs/Old Name.md")).toBe(false);
    expect(repo.files.get("Songs/New Name.md")?.content).toBe("content");
  });
});
