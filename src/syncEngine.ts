// Two-way sync between the local vault and the private GitHub repo.
//
// The engine tracks, per path, the blob SHA both sides agreed on at the
// last sync ("sync state"). Comparing local blob SHA and remote blob
// SHA against that baseline classifies every file as unchanged, locally
// changed, remotely changed, or diverged. Diverged notes are never
// merged or overwritten: the remote version is saved as a
// "(conflict ...)" copy next to the local note, and the local version
// wins the canonical path.

import type { RemoteEntry, RemoteFile } from "./github";
import { gitBlobSha } from "./blobSha";
import { conflictCopyPath, isSyncablePath } from "./pathRules";

/// The subset of GitHubClient the engine needs — also implemented by
/// the in-memory fake in tests.
export interface RemoteRepo {
  listMarkdownFiles(): Promise<RemoteEntry[]>;
  getFile(path: string): Promise<RemoteFile | null>;
  putFile(
    path: string,
    content: string,
    message: string,
    sha?: string,
  ): Promise<{ conflict: boolean; sha?: string }>;
  deleteFile(path: string, message: string, sha: string): Promise<{ conflict: boolean }>;
}

/// Filesystem access the engine needs — implemented by the plugin with
/// Obsidian's Vault API, and by tests with an in-memory fake.
export interface VaultFS {
  listMarkdownPaths(): Promise<string[]>;
  read(path: string): Promise<string>;
  /// Create or overwrite. Implementations must mark the write as
  /// engine-originated so vault events don't echo it back as a push.
  write(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
}

export type SyncStateMap = Record<string, string>; // path -> last synced blob sha

export interface SyncReport {
  pushed: string[];
  pulled: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  conflicts: string[];
  errors: string[];
}

export class SyncEngine {
  constructor(
    private github: RemoteRepo,
    private fs: VaultFS,
    private state: SyncStateMap,
    private excludedFolders: string[],
    private onStateChanged: (state: SyncStateMap) => Promise<void>,
  ) {}

  private syncable(path: string): boolean {
    return isSyncablePath(path, this.excludedFolders);
  }

  private async saveState(): Promise<void> {
    await this.onStateChanged(this.state);
  }

  /// Pushes one locally created/modified note. Called (debounced) from
  /// vault events and from fullSync for local-only changes.
  async pushFile(path: string, report?: SyncReport): Promise<void> {
    if (!this.syncable(path)) return;
    const content = await this.fs.read(path);
    const localSha = await gitBlobSha(content);
    const baseSha = this.state[path];
    if (localSha === baseSha) return; // already in sync

    const result = await this.github.putFile(
      path,
      content,
      `vault sync: update ${path}`,
      baseSha,
    );
    if (!result.conflict) {
      this.state[path] = result.sha ?? localSha;
      await this.saveState();
      report?.pushed.push(path);
      return;
    }

    // Remote moved past our baseline. Preserve the remote version as a
    // conflict copy, then let the local version win the canonical path.
    const remote = await this.github.getFile(path);
    if (remote && remote.content !== content) {
      const copyPath = conflictCopyPath(path);
      await this.fs.write(copyPath, remote.content);
      report?.conflicts.push(path);
      // The conflict copy is a fresh local note; push it too.
      const copyResult = await this.github.putFile(
        copyPath,
        remote.content,
        `vault sync: conflict copy of ${path}`,
      );
      if (!copyResult.conflict && copyResult.sha) this.state[copyPath] = copyResult.sha;
    }
    const retry = await this.github.putFile(
      path,
      content,
      `vault sync: update ${path} (local wins after conflict)`,
      remote?.sha,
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
  async deleteRemote(path: string, report?: SyncReport): Promise<void> {
    const baseSha = this.state[path];
    if (!this.syncable(path) || !baseSha) {
      delete this.state[path];
      await this.saveState();
      return;
    }
    const result = await this.github.deleteFile(path, `vault sync: delete ${path}`, baseSha);
    if (result.conflict) {
      // Remote changed since last sync — restore it locally instead of
      // deleting someone's newer content.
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
  async renameFile(oldPath: string, newPath: string, report?: SyncReport): Promise<void> {
    await this.deleteRemote(oldPath, report);
    await this.pushFile(newPath, report);
  }

  /// Full reconciliation: startup, manual command, and interval pulls.
  async fullSync(): Promise<SyncReport> {
    const report: SyncReport = {
      pushed: [],
      pulled: [],
      deletedLocal: [],
      deletedRemote: [],
      conflicts: [],
      errors: [],
    };

    const remoteEntries = (await this.github.listMarkdownFiles())
      .filter((e) => this.syncable(e.path));
    const remoteByPath = new Map<string, RemoteEntry>(remoteEntries.map((e) => [e.path, e]));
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
          // Was synced before and is gone remotely -> remote deletion.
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

    // State entries with neither a local nor a remote file are stale.
    for (const path of Object.keys(this.state)) {
      if (!localSet.has(path) && !remoteByPath.has(path)) delete this.state[path];
    }

    await this.saveState();
    return report;
  }

  private async reconcileRemoteEntry(
    entry: RemoteEntry,
    existsLocally: boolean,
    report: SyncReport,
  ): Promise<void> {
    const baseSha = this.state[entry.path];

    if (!existsLocally) {
      if (baseSha) {
        // Synced before, missing locally -> local deletion wins.
        await this.deleteRemote(entry.path, report);
      } else {
        const remote = await this.github.getFile(entry.path);
        if (!remote) return;
        await this.fs.write(entry.path, remote.content);
        this.state[entry.path] = remote.sha;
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
      const remote = await this.github.getFile(entry.path);
      if (!remote) return;
      await this.fs.write(entry.path, remote.content);
      this.state[entry.path] = remote.sha;
      report.pulled.push(entry.path);
      return;
    }
    if (localSha === entry.sha) {
      // Both sides ended up identical (e.g. re-linked vault).
      this.state[entry.path] = entry.sha;
      return;
    }

    // Diverged: remote version becomes a conflict copy, local wins.
    const remote = await this.github.getFile(entry.path);
    if (remote) {
      const copyPath = conflictCopyPath(entry.path);
      await this.fs.write(copyPath, remote.content);
      const copyResult = await this.github.putFile(
        copyPath,
        remote.content,
        `vault sync: conflict copy of ${entry.path}`,
      );
      if (!copyResult.conflict && copyResult.sha) this.state[copyPath] = copyResult.sha;
      report.conflicts.push(entry.path);
    }
    const retry = await this.github.putFile(
      entry.path,
      content,
      `vault sync: update ${entry.path} (local wins after conflict)`,
      remote?.sha ?? entry.sha,
    );
    if (!retry.conflict) {
      this.state[entry.path] = retry.sha ?? localSha;
      report.pushed.push(entry.path);
    } else {
      report.errors.push(`${entry.path}: conflict resolution push failed`);
    }
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
