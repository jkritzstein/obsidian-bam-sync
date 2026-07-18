// BAM Sync — keeps this vault mirrored in a private GitHub repository
// so the BAM assistant can search it (via the Supabase index fed by the
// repo's push webhook) and propose approval-gated edits back.
//
// Obsidian remains the source of truth for your own edits: local
// changes push automatically (debounced), remote changes pull on
// startup / interval / manual sync, and diverged notes become
// "(conflict ...)" copies instead of being overwritten.

import { Notice, Plugin, PluginSettingTab, Setting, TFile, normalizePath } from "obsidian";
import { GitHubClient } from "./github";
import { SyncEngine, SyncStateMap, VaultFS } from "./syncEngine";
import { DEFAULT_EXCLUDED_FOLDERS, isSyncablePath } from "./pathRules";

interface BamSyncSettings {
  repo: string; // "owner/repo"
  branch: string;
  autoSync: boolean;
  pullIntervalMinutes: number;
  excludedFolders: string[];
  /// Fallback token storage for Obsidian versions without SecretStorage.
  legacyToken?: string;
}

interface BamSyncData {
  settings: BamSyncSettings;
  syncState: SyncStateMap;
}

const DEFAULT_SETTINGS: BamSyncSettings = {
  repo: "",
  branch: "main",
  autoSync: true,
  pullIntervalMinutes: 15,
  excludedFolders: [...DEFAULT_EXCLUDED_FOLDERS],
};

const TOKEN_SECRET_ID = "bam-sync-github-token";
const PUSH_DEBOUNCE_MS = 4000;

export default class BamSyncPlugin extends Plugin {
  settings: BamSyncSettings = { ...DEFAULT_SETTINGS };
  private syncState: SyncStateMap = {};
  private engine: SyncEngine | null = null;
  /// Paths the engine itself is writing — their vault events are echoes,
  /// not user edits, and must not trigger a push.
  private applyingRemote = new Set<string>();
  private pendingPush = new Map<string, number>();
  private syncing = false;

  async onload() {
    await this.loadPluginData();
    this.addSettingTab(new BamSyncSettingTab(this));

    this.addCommand({
      id: "sync-now",
      name: "Sync vault with GitHub now",
      callback: () => void this.runFullSync(true),
    });

    this.registerEvent(this.app.vault.on("create", (file) => {
      if (file instanceof TFile) this.schedulePush(file.path);
    }));
    this.registerEvent(this.app.vault.on("modify", (file) => {
      if (file instanceof TFile) this.schedulePush(file.path);
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (!(file instanceof TFile)) return;
      if (this.applyingRemote.has(file.path)) return;
      void this.withEngine((engine) => engine.renameFile(oldPath, file.path));
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (!(file instanceof TFile)) return;
      if (this.applyingRemote.has(file.path)) return;
      if (!isSyncablePath(file.path, this.settings.excludedFolders)) return;
      void this.withEngine((engine) => engine.deleteRemote(file.path));
    }));

    this.registerInterval(window.setInterval(() => {
      if (this.settings.autoSync) void this.runFullSync(false);
    }, Math.max(1, this.settings.pullIntervalMinutes) * 60 * 1000));

    // Initial reconcile once the workspace is ready.
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.autoSync) void this.runFullSync(false);
    });
  }

  onunload() {
    for (const timer of this.pendingPush.values()) window.clearTimeout(timer);
  }

  // -- data ---------------------------------------------------------------

  private async loadPluginData() {
    const data = (await this.loadData()) as BamSyncData | null;
    this.settings = { ...DEFAULT_SETTINGS, ...(data?.settings ?? {}) };
    this.syncState = data?.syncState ?? {};
  }

  async savePluginData() {
    await this.saveData({ settings: this.settings, syncState: this.syncState } as BamSyncData);
  }

  // -- token (SecretStorage when available) --------------------------------

  /// Obsidian 1.11.4+ exposes app.secretStorage; older typings don't
  /// include it, hence the cast. Null on versions without it.
  private get secretStorage():
    | { getSecret(id: string): Promise<string | null>; setSecret(id: string, secret: string): Promise<void> }
    | null {
    const storage = (this.app as unknown as { secretStorage?: unknown }).secretStorage;
    return (storage ?? null) as
      | { getSecret(id: string): Promise<string | null>; setSecret(id: string, secret: string): Promise<void> }
      | null;
  }

  async getToken(): Promise<string> {
    const storage = this.secretStorage;
    if (storage) {
      try {
        return (await storage.getSecret(TOKEN_SECRET_ID)) ?? "";
      } catch {
        // fall through to legacy storage
      }
    }
    return this.settings.legacyToken ?? "";
  }

  async setToken(token: string): Promise<void> {
    const storage = this.secretStorage;
    if (storage) {
      try {
        await storage.setSecret(TOKEN_SECRET_ID, token);
        delete this.settings.legacyToken;
        await this.savePluginData();
        return;
      } catch {
        // fall through to legacy storage
      }
    }
    this.settings.legacyToken = token;
    await this.savePluginData();
  }

  // -- engine ---------------------------------------------------------------

  private async buildEngine(): Promise<SyncEngine | null> {
    const token = await this.getToken();
    if (!token || !/^[\w.-]+\/[\w.-]+$/.test(this.settings.repo)) return null;

    const fs: VaultFS = {
      listMarkdownPaths: async () =>
        this.app.vault.getMarkdownFiles().map((f) => f.path),
      read: async (path) => {
        const file = this.app.vault.getFileByPath(normalizePath(path));
        if (!file) throw new Error(`missing local file ${path}`);
        return this.app.vault.read(file);
      },
      write: async (path, content) => {
        const normalized = normalizePath(path);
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
          // Leave a grace period so the create/modify event (delivered
          // async) is still suppressed.
          window.setTimeout(() => this.applyingRemote.delete(normalized), PUSH_DEBOUNCE_MS + 1000);
        }
      },
      remove: async (path) => {
        const normalized = normalizePath(path);
        const file = this.app.vault.getFileByPath(normalized);
        if (!file) return;
        this.applyingRemote.add(normalized);
        try {
          // Respects the user's "deleted files" preference (trash vs
          // permanent) instead of hard-deleting.
          await this.app.fileManager.trashFile(file);
        } finally {
          window.setTimeout(() => this.applyingRemote.delete(normalized), PUSH_DEBOUNCE_MS + 1000);
        }
      },
      exists: async (path) => this.app.vault.getFileByPath(normalizePath(path)) !== null,
    };

    return new SyncEngine(
      new GitHubClient({ token, repo: this.settings.repo, branch: this.settings.branch }),
      fs,
      this.syncState,
      this.settings.excludedFolders,
      async () => {
        await this.savePluginData();
      },
    );
  }

  private async ensureParentFolders(path: string) {
    const parts = path.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(current)) {
        await this.app.vault.createFolder(current).catch(() => {});
      }
    }
  }

  private async withEngine(action: (engine: SyncEngine) => Promise<void>) {
    try {
      this.engine = this.engine ?? (await this.buildEngine());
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

  private schedulePush(path: string) {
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
      }, PUSH_DEBOUNCE_MS),
    );
  }

  async runFullSync(interactive: boolean) {
    if (this.syncing) return;
    this.syncing = true;
    try {
      this.engine = this.engine ?? (await this.buildEngine());
      if (!this.engine) {
        if (interactive) {
          new Notice("BAM Sync: set the GitHub repository and token in settings first.");
        }
        return;
      }
      const report = await this.engine.fullSync();
      const changed = report.pushed.length + report.pulled.length +
        report.deletedLocal.length + report.deletedRemote.length;
      if (report.conflicts.length > 0) {
        new Notice(
          `BAM Sync: ${report.conflicts.length} conflict(s) saved as "(conflict ...)" copies.`,
        );
      }
      if (report.errors.length > 0) {
        console.error("[bam-sync] errors:", report.errors);
        if (interactive) new Notice(`BAM Sync: ${report.errors.length} file(s) failed — see console.`);
      } else if (interactive) {
        new Notice(changed > 0 ? `BAM Sync: synced ${changed} change(s).` : "BAM Sync: up to date.");
      }
    } catch (err) {
      console.error("[bam-sync]", err);
      if (interactive) new Notice(`BAM Sync failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.syncing = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

class BamSyncSettingTab extends PluginSettingTab {
  constructor(private plugin: BamSyncPlugin) {
    super(plugin.app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("GitHub repository")
      .setDesc('Private repository holding this vault, as "owner/repo".')
      .addText((text) =>
        text
          .setPlaceholder("jarradk/second-brain")
          .setValue(this.plugin.settings.repo)
          .onChange(async (value) => {
            this.plugin.settings.repo = value.trim();
            this.plugin.invalidateEngine();
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("Branch")
      .addText((text) =>
        text
          .setPlaceholder("main")
          .setValue(this.plugin.settings.branch)
          .onChange(async (value) => {
            this.plugin.settings.branch = value.trim() || "main";
            this.plugin.invalidateEngine();
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("GitHub token")
      .setDesc(
        "Fine-grained personal access token with Contents read/write on the vault repository only. Stored in Obsidian's secret storage when available.",
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("github_pat_...").onChange(async (value) => {
          await this.plugin.setToken(value.trim());
          this.plugin.invalidateEngine();
        });
      });

    new Setting(containerEl)
      .setName("Auto sync")
      .setDesc("Push local edits automatically and pull on startup and on the interval below.")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoSync).onChange(async (value) => {
          this.plugin.settings.autoSync = value;
          await this.plugin.savePluginData();
        })
      );

    new Setting(containerEl)
      .setName("Pull interval (minutes)")
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.pullIntervalMinutes))
          .onChange(async (value) => {
            const minutes = Number(value);
            if (Number.isFinite(minutes) && minutes >= 1) {
              this.plugin.settings.pullIntervalMinutes = Math.floor(minutes);
              await this.plugin.savePluginData();
            }
          })
      );

    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc("Comma-separated top-level folders that never sync.")
      .addText((text) =>
        text
          .setValue(this.plugin.settings.excludedFolders.join(", "))
          .onChange(async (value) => {
            this.plugin.settings.excludedFolders = value
              .split(",")
              .map((f) => f.trim().replace(/^\/+|\/+$/g, ""))
              .filter(Boolean);
            await this.plugin.savePluginData();
          })
      );

    new Setting(containerEl)
      .setName("Sync now")
      .addButton((button) =>
        button.setButtonText("Sync").setCta().onClick(() => void this.plugin.runFullSync(true))
      );
  }
}
