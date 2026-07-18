# BAM Sync (Obsidian plugin)

Syncs this vault two-way with a **private GitHub repository**, which feeds
the BAM assistant's vault index (Supabase). Obsidian stays the source of
truth for your own edits; BAM can search everything and can only change
notes after you approve a review card on your iPhone.

```
Obsidian vault  <-- this plugin -->  private GitHub repo
                                          |  push webhook
                                          v
                                   Supabase index (vault-sync fn)
                                          |
                                   BAM chat read tools
                                          |
                          approval card on iPhone -> vault-write fn
                                          |
                                   commit back to the repo
```

## What syncs

- Markdown notes (`.md`) only.
- Excluded always: `.obsidian/`, `.trash/`, `.git/`, `.github/` (plus any
  folders you add in settings). Plugin data and secrets never leave the vault.
- Binary attachments (audio, images) are not synced in v1.

## Sync behavior

- **Your edits** push automatically a few seconds after you stop typing
  (debounced), once you've enabled Auto sync — that toggle is your one-time
  consent.
- **Remote changes** (BAM-approved edits, edits from another device) pull on
  startup, on the interval you set, and via the "Sync vault with GitHub now"
  command.
- **Conflicts are never merged or overwritten.** If a note changed on both
  sides, your local version keeps the note's path and the other version is
  saved next to it as `Name (conflict YYYY-MM-DD HHMM).md` — on both sides.
- Renames move the note in the repo; deletes remove it from the repo (the
  Git history keeps every prior version).
- Local deletes respect your "Deleted files" preference via Obsidian's trash.

## Setup

### 1. Create the private repository

1. On GitHub, create a **private** repository (e.g. `you/second-brain`).
   Leave it empty (no README) so the first sync is clean.
2. Create a **fine-grained personal access token**:
   Settings → Developer settings → Fine-grained tokens → Generate new token.
   - Repository access: **Only select repositories** → the vault repo.
   - Permissions: **Contents: Read and write**. Nothing else.

### 2. Install the plugin

1. Build it: `npm install && npm run build` in this folder.
2. Copy `manifest.json` and `main.js` into
   `<your vault>/.obsidian/plugins/bam-sync/`.
3. Enable **BAM Sync** in Settings → Community plugins.
4. In the plugin settings, set the repository (`owner/repo`), branch,
   and paste the token (stored in Obsidian's secret storage when available).
5. Run **Sync vault with GitHub now**. The first run uploads the whole
   vault — give it a minute for large vaults.
6. Repeat steps 2–4 on any other device (e.g. Obsidian on the iPhone) that
   should open and sync notes. `obsidian://` links from BAM open the note in
   whichever Obsidian app is installed on that device.

### 3. Connect the repo to BAM (Supabase side)

Set these Edge Function secrets on the Supabase project
(`supabase secrets set ...`):

| Secret | Value |
|---|---|
| `VAULT_GITHUB_TOKEN` | the fine-grained PAT from step 1 |
| `VAULT_GITHUB_REPO` | `owner/repo` |
| `VAULT_GITHUB_BRANCH` | `main` (or your branch) |
| `VAULT_WEBHOOK_SECRET` | a long random string you generate |
| `OPENAI_API_KEY` | (already set) enables semantic search embeddings |

Then deploy and backfill:

```bash
supabase db push                             # vault tables + hybrid search
supabase functions deploy vault-sync vault-write bam-assistant

# initial index backfill (authenticated with the webhook secret):
curl -X POST "https://<project>.supabase.co/functions/v1/vault-sync" \
  -H "x-vault-admin-secret: $VAULT_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"action":"reindex"}'
# add "force":true to also re-embed unchanged notes
```

### 4. Add the GitHub webhook

In the vault repo: Settings → Webhooks → Add webhook.

- Payload URL: `https://<project>.supabase.co/functions/v1/vault-sync`
- Content type: `application/json`
- Secret: the same `VAULT_WEBHOOK_SECRET`
- Events: **Just the push event**

GitHub's "ping" should return `{"ok":true,"pong":true}`. After that, every
push (from this plugin or an approved BAM edit) re-indexes only the changed
notes.

## Development

```bash
npm install
npm run dev     # esbuild watch
npm run build   # type-check + production bundle
npm test        # vitest (sync engine + path rules)
```
