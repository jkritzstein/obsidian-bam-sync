// Path rules shared by every sync direction. Mirrors the server-side
// rules in supabase/functions/_shared/vault.ts — only normalized
// Markdown paths outside excluded folders ever leave the vault.

export const DEFAULT_EXCLUDED_FOLDERS = [".obsidian", ".trash", ".git", ".github"];

/// Normalizes a vault-relative path; returns null when it is unsafe
/// (traversal, absolute, excluded) or not a Markdown note.
export function normalizeNotePath(
  input: string,
  excludedFolders: string[] = DEFAULT_EXCLUDED_FOLDERS,
): string | null {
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

export function isSyncablePath(
  path: string,
  excludedFolders: string[] = DEFAULT_EXCLUDED_FOLDERS,
): boolean {
  return normalizeNotePath(path, excludedFolders) !== null;
}

/// Path for a conflict copy of `path`, e.g.
/// "Songs/Lion Heart.md" -> "Songs/Lion Heart (conflict 2026-07-18 1204).md"
export function conflictCopyPath(path: string, date: Date = new Date()): string {
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}${pad(date.getMinutes())}`;
  return path.replace(/\.md$/i, ` (conflict ${stamp}).md`);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
