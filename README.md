# Jieli Plugins

Plugins for syncing AI coding sessions to [Jieli](https://jieli.app).

## Claude Code Install

Run these in your shell:

```bash
claude plugin marketplace add jieliapp/plugins
claude plugin install jieli@jieliapp
```

## Codex Install

Run these in your shell:

```bash
codex plugin marketplace add jieliapp/plugins
codex plugin add jieli@jieliapp
```

Then enable the plugin and trust its hooks with `/hooks`.

## Antigravity Install

Run in your shell to install directly from this repository:

```bash
agy plugin install https://github.com/jieliapp/jieli-plugins/tree/main/plugins/antigravity
```

For marketplace / archive distribution, `.antigravity-plugin/marketplace.json` points to the deterministic bundle `dist/jieli-antigravity.zip` (rebuilt via `npm run build:antigravity`). Validate locally with:

```bash
agy plugin validate ./plugins/antigravity --strict
agy plugin validate ./dist/jieli-antigravity.zip --strict
```

Codex title synchronization uses the installed `codex app-server` API (verified
with Codex 0.165.0). Keep `codex` on your PATH, including on Windows; no separate
`sqlite3` installation is needed. Codex resolves its own database configuration.
If metadata cannot be read, synchronization reports an error instead of replacing
the stored title with a transcript message.

## Configuration

Both plugins use `https://jieli.app` by default. Get an API key from [Jieli](https://jieli.app), or from your own Jieli instance if you self-host. For a self-hosted instance, set the base URL to its full access address, including `https://` or `http://`, and use an API key created on that same instance.

You can set environment variables before starting Claude Code or Codex:

```bash
export JIELI_API_KEY="your-jieli-api-key"
# Optional; defaults to https://jieli.app. Change this for self-hosted Jieli.
export JIELI_BASE_URL="https://jieli.app"
```

Recommended for both Claude Code and Codex: write this file, which works even after the agent is already running:

Path: `~/.config/jieli/settings.json`

```json
{
  "api_key": "your-jieli-api-key",
  "base_url": "https://jieli.app",
  "commit_trailer": true
}
```

`base_url` is optional and defaults to `https://jieli.app`. For self-hosted Jieli, replace it with your instance's URL, such as `https://jieli.example.com`. `JIELI_BASE_URL` takes precedence over this setting.

`commit_trailer` is optional and defaults to `true`. Set it to `false` to disable the automatic `Jieli-Thread` trailer added by the `PreToolUse` hook.

## Sync Existing Sessions

With Node.js 22.15+, run `npm run sync` from this repository, or download and run the standalone script without cloning:

```bash
curl -fsSLo jieli-sync.mjs https://jieli.app/jieli-sync.mjs && node jieli-sync.mjs
```

Both commands upload existing Claude Code and Codex sessions using the configuration above, prompting for missing settings; use `--help` for options (`npm run sync -- --help` in this repository).

## What It Does

- Syncs Claude Code sessions and project auto-memory to Jieli.
- Syncs local Codex sessions and attributed rollout summaries to Jieli.
- Syncs Google Antigravity (`agy`) sessions to Jieli threads.
- Uploads pasted local images as Jieli attachments.
- Adds best-effort `Jieli-Thread` trailers to simple Claude Code, Codex, and Antigravity `git commit` commands.
- Provides the `jieli-read` skill for reading known Jieli thread or memory links and ids.
- Provides the `jieli-find` skill for searching synced Jieli threads and memories by keywords, repo, file, topic, or type.
- Provides the `handoff` skill for creating a paste-ready continuation prompt for a fresh agent, including the current Jieli thread id and URL when available.
- Redacts common secrets before upload.

## Redaction

Secrets are redacted locally before anything is uploaded. Each match is replaced
with a typed marker like `[REDACTED:openai-api-key]`, so the conversation stays
readable while the secret value is gone.

Covered: vendor API keys and tokens, private keys, JWTs, `Bearer` headers,
credentials in connection URLs, and sensitive `KEY=value` assignments in
env/JSON/YAML. Base64 image data is left intact.

This is best-effort pattern matching, not a guarantee. See the patterns in
`plugins/*/scripts/jieli_node.mjs` (covered by `make test`).

## Development

```bash
make test
make validate
```

## Acknowledgements

Thanks to the [LINUX DO](https://linux.do) community for its support.
