"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/main.ts
var main_exports = {};
__export(main_exports, {
  default: () => BamSyncPlugin
});
module.exports = __toCommonJS(main_exports);
var import_obsidian = require("obsidian");

// src/github.ts
var API = "https://api.github.com";
async function request(config, method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...body ? { "Content-Type": "application/json" } : {}
    },
    body: body ? JSON.stringify(body) : void 0
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
  }
  return { status: res.status, json };
}
function contentsPath(config, notePath) {
  const encoded = notePath.split("/").map(encodeURIComponent).join("/");
  return `/repos/${config.repo}/contents/${encoded}`;
}
function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}
function decodeBase64Utf8(base64) {
  const binary = atob(base64.replace(/\n/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}
var GitHubClient = class {
  constructor(config) {
    this.config = config;
  }
  /// Every Markdown blob currently on the tracked branch.
  async listMarkdownFiles() {
    const { status, json } = await request(
      this.config,
      "GET",
      `/repos/${this.config.repo}/git/trees/${encodeURIComponent(this.config.branch)}?recursive=1`
    );
    if (status === 404 || status === 409) return [];
    if (status !== 200) throw new Error(`GitHub tree fetch failed (${status})`);
    return (json.tree ?? []).filter((e) => e.type === "blob" && /\.md$/i.test(e.path)).map((e) => ({ path: e.path, sha: e.sha }));
  }
  async getFile(path) {
    const { status, json } = await request(
      this.config,
      "GET",
      `${contentsPath(this.config, path)}?ref=${encodeURIComponent(this.config.branch)}`
    );
    if (status === 404) return null;
    if (status !== 200 || json?.type !== "file") {
      throw new Error(`GitHub read failed (${status}) for ${path}`);
    }
    return { path, sha: json.sha, content: decodeBase64Utf8(json.content ?? "") };
  }
  /// Create or update. Returns the new blob sha, or `conflict` when the
  /// provided sha is stale (someone else changed the file).
  async putFile(path, content, message2, sha) {
    const { status, json } = await request(this.config, "PUT", contentsPath(this.config, path), {
      message: message2,
      content: encodeBase64Utf8(content),
      branch: this.config.branch,
      ...sha ? { sha } : {}
    });
    if (status === 409 || status === 422) return { conflict: true };
    if (status !== 200 && status !== 201) {
      throw new Error(`GitHub write failed (${status}) for ${path}: ${json?.message ?? ""}`);
    }
    return { conflict: false, sha: json?.content?.sha };
  }
  async deleteFile(path, message2, sha) {
    const { status, json } = await request(this.config, "DELETE", contentsPath(this.config, path), {
      message: message2,
      sha,
      branch: this.config.branch
    });
    if (status === 409 || status === 422) return { conflict: true };
    if (status === 404) return { conflict: false };
    if (status !== 200) {
      throw new Error(`GitHub delete failed (${status}) for ${path}: ${json?.message ?? ""}`);
    }
    return { conflict: false };
  }
};

// src/blobSha.ts
async function gitBlobSha(content) {
  const body = new TextEncoder().encode(content);
  const header = new TextEncoder().encode(`blob ${body.length}\0`);
  const combined = new Uint8Array(header.length + body.length);
  combined.set(header);
  combined.set(body, header.length);
  const digest = await crypto.subtle.digest("SHA-1", combined);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// src/pathRules.ts
var DEFAULT_EXCLUDED_FOLDERS = [".obsidian", ".trash", ".git", ".github"];
function normalizeNotePath(input, excludedFolders = DEFAULT_EXCLUDED_FOLDERS) {
  let path = String(input ?? "").trim().replace(/\\/g, "/");
  path = path.replace(/^\/+/, "");
  if (!path || path.length > 512) return null;
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  const top = segments[0].toLowerCase();
  if (excludedFolders.some((f) => f.toLowerCase() === top)) return null;
  if (!/\.md$/i.test(path)) return null;
  return path;
}
function isSyncablePath(path, excludedFolders = DEFAULT_EXCLUDED_FOLDERS) {
  return normalizeNotePath(path, excludedFolders) !== null;
}
function conflictCopyPath(path, date = /* @__PURE__ */ new Date()) {
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}${pad(date.getMinutes())}`;
  return path.replace(/\.md$/i, ` (conflict ${stamp}).md`);
}
function pad(n) {
  return String(n).padStart(2, "0");
}

// src/syncEngine.ts
var SyncEngine = class {
  constructor(github, fs, state, excludedFolders, onStateChanged) {
    this.github = github;
    this.fs = fs;
    this.state = state;
    this.excludedFolders = excludedFolders;
    this.onStateChanged = onStateChanged;
  }
  syncable(path) {
    return isSyncablePath(path, this.excludedFolders);
  }
  async saveState() {
    await this.onStateChanged(this.state);
  }
  /// Pushes one locally created/modified note. Called (debounced) from
  /// vault events and from fullSync for local-only changes.
  async pushFile(path, report) {
    if (!this.syncable(path)) return;
    const content = await this.fs.read(path);
    const localSha = await gitBlobSha(content);
    const baseSha = this.state[path];
    if (localSha === baseSha) return;
    const result = await this.github.putFile(
      path,
      content,
      `vault sync: update ${path}`,
      baseSha
    );
    if (!result.conflict) {
      this.state[path] = result.sha ?? localSha;
      await this.saveState();
      report?.pushed.push(path);
      return;
    }
    const remote = await this.github.getFile(path);
    if (remote && remote.content !== content) {
      const copyPath = conflictCopyPath(path);
      await this.fs.write(copyPath, remote.content);
      report?.conflicts.push(path);
      const copyResult = await this.github.putFile(
        copyPath,
        remote.content,
        `vault sync: conflict copy of ${path}`
      );
      if (!copyResult.conflict && copyResult.sha) this.state[copyPath] = copyResult.sha;
    }
    const retry = await this.github.putFile(
      path,
      content,
      `vault sync: update ${path} (local wins after conflict)`,
      remote?.sha
    );
    if (!retry.conflict) {
      this.state[path] = retry.sha ?? localSha;
      report?.pushed.push(path);
    } else {
      report?.errors.push(`${path}: push conflict persisted`);
    }
    await this.saveState();
  }
  /// Deletes one note remotely after a local delete.
  async deleteRemote(path, report) {
    const baseSha = this.state[path];
    if (!this.syncable(path) || !baseSha) {
      delete this.state[path];
      await this.saveState();
      return;
    }
    const result = await this.github.deleteFile(path, `vault sync: delete ${path}`, baseSha);
    if (result.conflict) {
      const remote = await this.github.getFile(path);
      if (remote) {
        await this.fs.write(path, remote.content);
        this.state[path] = remote.sha;
        report?.conflicts.push(path);
        await this.saveState();
        return;
      }
    }
    delete this.state[path];
    await this.saveState();
    report?.deletedRemote.push(path);
  }
  /// Handles a local rename: the new path is pushed as a fresh note and
  /// the old path is deleted remotely.
  async renameFile(oldPath, newPath, report) {
    await this.deleteRemote(oldPath, report);
    await this.pushFile(newPath, report);
  }
  /// Full reconciliation: startup, manual command, and interval pulls.
  async fullSync() {
    const report = {
      pushed: [],
      pulled: [],
      deletedLocal: [],
      deletedRemote: [],
      conflicts: [],
      errors: []
    };
    const remoteEntries = (await this.github.listMarkdownFiles()).filter((e) => this.syncable(e.path));
    const remoteByPath = new Map(remoteEntries.map((e) => [e.path, e]));
    const localPaths = (await this.fs.listMarkdownPaths()).filter((p) => this.syncable(p));
    const localSet = new Set(localPaths);
    for (const entry of remoteEntries) {
      try {
        await this.reconcileRemoteEntry(entry, localSet.has(entry.path), report);
      } catch (err) {
        report.errors.push(`${entry.path}: ${message(err)}`);
      }
    }
    for (const path of localPaths) {
      if (remoteByPath.has(path)) continue;
      try {
        if (this.state[path]) {
          await this.fs.remove(path);
          delete this.state[path];
          report.deletedLocal.push(path);
        } else {
          await this.pushFile(path, report);
        }
      } catch (err) {
        report.errors.push(`${path}: ${message(err)}`);
      }
    }
    for (const path of Object.keys(this.state)) {
      if (!localSet.has(path) && !remoteByPath.has(path)) delete this.state[path];
    }
    await this.saveState();
    return report;
  }
  async reconcileRemoteEntry(entry, existsLocally, report) {
    const baseSha = this.state[entry.path];
    if (!existsLocally) {
      if (baseSha) {
        await this.deleteRemote(entry.path, report);
      } else {
        const remote2 = await this.github.getFile(entry.path);
        if (!remote2) return;
        await this.fs.write(entry.path, remote2.content);
        this.state[entry.path] = remote2.sha;
        report.pulled.push(entry.path);
      }
      return;
    }
    const content = await this.fs.read(entry.path);
    const localSha = await gitBlobSha(content);
    const localChanged = localSha !== baseSha;
    const remoteChanged = entry.sha !== baseSha;
    if (!remoteChanged) {
      if (localChanged) await this.pushFile(entry.path, report);
      return;
    }
    if (!localChanged) {
      const remote2 = await this.github.getFile(entry.path);
      if (!remote2) return;
      await this.fs.write(entry.path, remote2.content);
      this.state[entry.path] = remote2.sha;
      report.pulled.push(entry.path);
      return;
    }
    if (localSha === entry.sha) {
      this.state[entry.path] = entry.sha;
      return;
    }
    const remote = await this.github.getFile(entry.path);
    if (remote) {
      const copyPath = conflictCopyPath(entry.path);
      await this.fs.write(copyPath, remote.content);
      const copyResult = await this.github.putFile(
        copyPath,
        remote.content,
        `vault sync: conflict copy of ${entry.path}`
      );
      if (!copyResult.conflict && copyResult.sha) this.state[copyPath] = copyResult.sha;
      report.conflicts.push(entry.path);
    }
    const retry = await this.github.putFile(
      entry.path,
      content,
      `vault sync: update ${entry.path} (local wins after conflict)`,
      remote?.sha ?? entry.sha
    );
    if (!retry.conflict) {
      this.state[entry.path] = retry.sha ?? localSha;
      report.pushed.push(entry.path);
    } else {
      report.errors.push(`${entry.path}: conflict resolution push failed`);
    }
  }
};
function message(err) {
  return err instanceof Error ? err.message : String(err);
}

// src/main.ts
var DEFAULT_SETTINGS = {
  repo: "",
  branch: "main",
  autoSync: true,
  pullIntervalMinutes: 15,
  excludedFolders: [...DEFAULT_EXCLUDED_FOLDERS]
};
var TOKEN_SECRET_ID = "bam-sync-github-token";
var PUSH_DEBOUNCE_MS = 4e3;
var BamSyncPlugin = class extends import_obsidian.Plugin {
  constructor() {
    super(...arguments);
    this.settings = { ...DEFAULT_SETTINGS };
    this.syncState = {};
    this.engine = null;
    /// Paths the engine itself is writing — their vault events are echoes,
    /// not user edits, and must not trigger a push.
    this.applyingRemote = /* @__PURE__ */ new Set();
    this.pendingPush = /* @__PURE__ */ new Map();
    this.syncing = false;
  }
  async onload() {
    await this.loadPluginData();
    this.addSettingTab(new BamSyncSettingTab(this));
    this.addCommand({
      id: "sync-now",
      name: "Sync vault with GitHub now",
      callback: () => void this.runFullSync(true)
    });
    this.registerEvent(this.app.vault.on("create", (file) => {
      if (file instanceof import_obsidian.TFile) this.schedulePush(file.path);
    }));
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file instanceof import_obsidian.TFile) this.schedulePush(file.path);
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (!(file instanceof import_obsidian.TFile)) return;
      if (this.applyingRemote.has(file.path)) return;
      void this.withEngine((engine) => engine.renameFile(oldPath, file.path));
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (!(file instanceof import_obsidian.TFile)) return;
      if (this.applyingRemote.has(file.path)) return;
      if (!isSyncablePath(file.path, this.settings.excludedFolders)) return;
      void this.withEngine((engine) => engine.deleteRemote(file.path));
    }));
    this.registerInterval(window.setInterval(() => {
      if (this.settings.autoSync) void this.runFullSync(false);
    }, Math.max(1, this.settings.pullIntervalMinutes) * 60 * 1e3));
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSync) void this.runFullSync(false);
    });
  }
  onunload() {
    for (const timer of this.pendingPush.values()) window.clearTimeout(timer);
  }
  // -- data ---------------------------------------------------------------
  async loadPluginData() {
    const data = await this.loadData();
    this.settings = { ...DEFAULT_SETTINGS, ...data?.settings ?? {} };
    this.syncState = data?.syncState ?? {};
  }
  async savePluginData() {
    await this.saveData({ settings: this.settings, syncState: this.syncState });
  }
  // -- token (SecretStorage when available) --------------------------------
  /// Obsidian 1.11.4+ exposes app.secretStorage; older typings don't
  /// include it, hence the cast. Null on versions without it.
  get secretStorage() {
    const storage = this.app.secretStorage;
    return storage ?? null;
  }
  async getToken() {
    const storage = this.secretStorage;
    if (storage) {
      try {
        return await storage.getSecret(TOKEN_SECRET_ID) ?? "";
      } catch {
      }
    }
    return this.settings.legacyToken ?? "";
  }
  async setToken(token) {
    const storage = this.secretStorage;
    if (storage) {
      try {
        await storage.setSecret(TOKEN_SECRET_ID, token);
        delete this.settings.legacyToken;
        await this.savePluginData();
        return;
      } catch {
      }
    }
    this.settings.legacyToken = token;
    await this.savePluginData();
  }
  // -- engine ---------------------------------------------------------------
  async buildEngine() {
    const token = await this.getToken();
    if (!token || !/^[\w.-]+\/[\w.-]+$/.test(this.settings.repo)) return null;
    const fs = {
      listMarkdownPaths: async () => this.app.vault.getMarkdownFiles().map((f) => f.path),
      read: async (path) => {
        const file = this.app.vault.getFileByPath((0, import_obsidian.normalizePath)(path));
        if (!file) throw new Error(`missing local file ${path}`);
        return this.app.vault.read(file);
      },
      write: async (path, content) => {
        const normalized = (0, import_obsidian.normalizePath)(path);
        this.applyingRemote.add(normalized);
        try {
          const existing = this.app.vault.getFileByPath(normalized);
          if (existing) {
            await this.app.vault.process(existing, () => content);
          } else {
            await this.ensureParentFolders(normalized);
            await this.app.vault.create(normalized, content);
          }
        } finally {
          window.setTimeout(() => this.applyingRemote.delete(normalized), PUSH_DEBOUNCE_MS + 1e3);
        }
      },
      remove: async (path) => {
        const normalized = (0, import_obsidian.normalizePath)(path);
        const file = this.app.vault.getFileByPath(normalized);
        if (!file) return;
        this.applyingRemote.add(normalized);
        try {
          await this.app.fileManager.trashFile(file);
        } finally {
          window.setTimeout(() => this.applyingRemote.delete(normalized), PUSH_DEBOUNCE_MS + 1e3);
        }
      },
      exists: async (path) => this.app.vault.getFileByPath((0, import_obsidian.normalizePath)(path)) !== null
    };
    return new SyncEngine(
      new GitHubClient({ token, repo: this.settings.repo, branch: this.settings.branch }),
      fs,
      this.syncState,
      this.settings.excludedFolders,
      async () => {
        await this.savePluginData();
      }
    );
  }
  async ensureParentFolders(path) {
    const parts = path.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current).catch(() => {
        });
      }
    }
  }
  async withEngine(action) {
    try {
      this.engine = this.engine ?? await this.buildEngine();
      if (!this.engine) return;
      await action(this.engine);
    } catch (err) {
      console.error("[bam-sync]", err);
    }
  }
  /// Called from the settings tab when repo/branch/token change.
  invalidateEngine() {
    this.engine = null;
  }
  // -- sync operations -------------------------------------------------------
  schedulePush(path) {
    if (!this.settings.autoSync) return;
    if (this.applyingRemote.has(path)) return;
    if (!isSyncablePath(path, this.settings.excludedFolders)) return;
    const existing = this.pendingPush.get(path);
    if (existing) window.clearTimeout(existing);
    this.pendingPush.set(
      path,
      window.setTimeout(() => {
        this.pendingPush.delete(path);
        void this.withEngine((engine) => engine.pushFile(path));
      }, PUSH_DEBOUNCE_MS)
    );
  }
  async runFullSync(interactive) {
    if (this.syncing) return;
    this.syncing = true;
    try {
      this.engine = this.engine ?? await this.buildEngine();
      if (!this.engine) {
        if (interactive) {
          new import_obsidian.Notice("BAM Sync: set the GitHub repository and token in settings first.");
        }
        return;
      }
      const report = await this.engine.fullSync();
      const changed = report.pushed.length + report.pulled.length + report.deletedLocal.length + report.deletedRemote.length;
      if (report.conflicts.length > 0) {
        new import_obsidian.Notice(
          `BAM Sync: ${report.conflicts.length} conflict(s) saved as "(conflict ...)" copies.`
        );
      }
      if (report.errors.length > 0) {
        console.error("[bam-sync] errors:", report.errors);
        if (interactive) new import_obsidian.Notice(`BAM Sync: ${report.errors.length} file(s) failed \u2014 see console.`);
      } else if (interactive) {
        new import_obsidian.Notice(changed > 0 ? `BAM Sync: synced ${changed} change(s).` : "BAM Sync: up to date.");
      }
    } catch (err) {
      console.error("[bam-sync]", err);
      if (interactive) new import_obsidian.Notice(`BAM Sync failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.syncing = false;
    }
  }
};
var BamSyncSettingTab = class extends import_obsidian.PluginSettingTab {
  constructor(plugin) {
    super(plugin.app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    new import_obsidian.Setting(containerEl).setName("GitHub repository").setDesc('Private repository holding this vault, as "owner/repo".').addText(
      (text) => text.setPlaceholder("jarradk/second-brain").setValue(this.plugin.settings.repo).onChange(async (value) => {
        this.plugin.settings.repo = value.trim();
        this.plugin.invalidateEngine();
        await this.plugin.savePluginData();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Branch").addText(
      (text) => text.setPlaceholder("main").setValue(this.plugin.settings.branch).onChange(async (value) => {
        this.plugin.settings.branch = value.trim() || "main";
        this.plugin.invalidateEngine();
        await this.plugin.savePluginData();
      })
    );
    new import_obsidian.Setting(containerEl).setName("GitHub token").setDesc(
      "Fine-grained personal access token with Contents read/write on the vault repository only. Stored in Obsidian's secret storage when available."
    ).addText((text) => {
      text.inputEl.type = "password";
      text.setPlaceholder("github_pat_...").onChange(async (value) => {
        await this.plugin.setToken(value.trim());
        this.plugin.invalidateEngine();
      });
    });
    new import_obsidian.Setting(containerEl).setName("Auto sync").setDesc("Push local edits automatically and pull on startup and on the interval below.").addToggle(
      (toggle) => toggle.setValue(this.plugin.settings.autoSync).onChange(async (value) => {
        this.plugin.settings.autoSync = value;
        await this.plugin.savePluginData();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Pull interval (minutes)").addText(
      (text) => text.setValue(String(this.plugin.settings.pullIntervalMinutes)).onChange(async (value) => {
        const minutes = Number(value);
        if (Number.isFinite(minutes) && minutes >= 1) {
          this.plugin.settings.pullIntervalMinutes = Math.floor(minutes);
          await this.plugin.savePluginData();
        }
      })
    );
    new import_obsidian.Setting(containerEl).setName("Excluded folders").setDesc("Comma-separated top-level folders that never sync.").addText(
      (text) => text.setValue(this.plugin.settings.excludedFolders.join(", ")).onChange(async (value) => {
        this.plugin.settings.excludedFolders = value.split(",").map((f) => f.trim().replace(/^\/+|\/+$/g, "")).filter(Boolean);
        await this.plugin.savePluginData();
      })
    );
    new import_obsidian.Setting(containerEl).setName("Sync now").addButton(
      (button) => button.setButtonText("Sync").setCta().onClick(() => void this.plugin.runFullSync(true))
    );
  }
};
