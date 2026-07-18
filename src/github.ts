// Minimal GitHub Contents/Trees client for the private vault repo.
// Uses fetch (available on Obsidian desktop and mobile) and a
// fine-grained PAT with Contents read/write on the single vault repo.

export interface GitHubConfig {
  token: string;
  repo: string; // "owner/repo"
  branch: string;
}

export interface RemoteEntry {
  path: string;
  sha: string;
}

export interface RemoteFile extends RemoteEntry {
  content: string;
}

const API = "https://api.github.com";

async function request(
  config: GitHubConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    // no body
  }
  return { status: res.status, json };
}

function contentsPath(config: GitHubConfig, notePath: string): string {
  const encoded = notePath.split("/").map(encodeURIComponent).join("/");
  return `/repos/${config.repo}/contents/${encoded}`;
}

export function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64.replace(/\n/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export class GitHubClient {
  constructor(private config: GitHubConfig) {}

  /// Every Markdown blob currently on the tracked branch.
  async listMarkdownFiles(): Promise<RemoteEntry[]> {
    const { status, json } = await request(
      this.config,
      "GET",
      `/repos/${this.config.repo}/git/trees/${encodeURIComponent(this.config.branch)}?recursive=1`,
    );
    // 404 = branch not created yet; 409 = repository has no commits at
    // all. Both mean "nothing remote yet" — the first push creates the
    // branch via the Contents API.
    if (status === 404 || status === 409) return [];
    if (status !== 200) throw new Error(`GitHub tree fetch failed (${status})`);
    return (json.tree ?? [])
      .filter((e: any) => e.type === "blob" && /\.md$/i.test(e.path))
      .map((e: any) => ({ path: e.path, sha: e.sha }));
  }

  async getFile(path: string): Promise<RemoteFile | null> {
    const { status, json } = await request(
      this.config,
      "GET",
      `${contentsPath(this.config, path)}?ref=${encodeURIComponent(this.config.branch)}`,
    );
    if (status === 404) return null;
    if (status !== 200 || json?.type !== "file") {
      throw new Error(`GitHub read failed (${status}) for ${path}`);
    }
    return { path, sha: json.sha, content: decodeBase64Utf8(json.content ?? "") };
  }

  /// Create or update. Returns the new blob sha, or `conflict` when the
  /// provided sha is stale (someone else changed the file).
  async putFile(
    path: string,
    content: string,
    message: string,
    sha?: string,
  ): Promise<{ conflict: boolean; sha?: string }> {
    const { status, json } = await request(this.config, "PUT", contentsPath(this.config, path), {
      message,
      content: encodeBase64Utf8(content),
      branch: this.config.branch,
      ...(sha ? { sha } : {}),
    });
    if (status === 409 || status === 422) return { conflict: true };
    if (status !== 200 && status !== 201) {
      throw new Error(`GitHub write failed (${status}) for ${path}: ${json?.message ?? ""}`);
    }
    return { conflict: false, sha: json?.content?.sha };
  }

  async deleteFile(
    path: string,
    message: string,
    sha: string,
  ): Promise<{ conflict: boolean }> {
    const { status, json } = await request(this.config, "DELETE", contentsPath(this.config, path), {
      message,
      sha,
      branch: this.config.branch,
    });
    if (status === 409 || status === 422) return { conflict: true };
    if (status === 404) return { conflict: false }; // already gone
    if (status !== 200) {
      throw new Error(`GitHub delete failed (${status}) for ${path}: ${json?.message ?? ""}`);
    }
    return { conflict: false };
  }
}
