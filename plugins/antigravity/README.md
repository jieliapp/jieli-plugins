# Jieli Sync for Google Antigravity

Sync your local Google Antigravity (CLI, Desktop 2.0, IDE) coding sessions to [Jieli](https://jieli.app), search and read prior threads, generate continuation handoff prompts, and attach `Jieli-Thread` trailers to agent-created Git commits.

## Features

- **Automatic Session Sync**: Asynchronous `SessionStart` and `Stop` hooks upload local `transcript_full.jsonl` sessions to Jieli (`provider: "antigravity"`) without blocking the agent loop.
- **Local Secret Redaction**: Common API keys, tokens, private keys, JWTs, credentials in URLs, and sensitive JSON/env values are redacted locally before upload.
- **Attachments**: Uploads local images referenced in `media` entries with SHA-256 deduplication caching.
- **Git Provenance & Change Stats**: Tracks Git tree diff statistics and commit provenance for Agent Blame.
- **Commit Trailers**: `PreToolUse` hook adds `Jieli-Thread` trailers to simple `git commit` commands (can be disabled with `"commit_trailer": false`).
- **Bundled Skills**:
  - `jieli-read` — read a known Jieli `/threads/T-...` or `/memories/T-...` link or ID.
  - `jieli-find` — search synced Jieli threads and memories, and query Git provenance / Agent Blame.
  - `handoff` — generate a paste-ready continuation prompt with the current Jieli thread ID.

## Installation

```bash
agy plugin install https://github.com/jieliapp/jieli-plugins/tree/main/plugins/antigravity
```

## Configuration

Create an API key at [jieli.app](https://jieli.app) (or your self-hosted Jieli instance) and write `~/.config/jieli/settings.json`:

```json
{
  "api_key": "your-jieli-api-key",
  "base_url": "https://jieli.app",
  "commit_trailer": true
}
```

Alternatively, export environment variables:

```bash
export JIELI_API_KEY="your-jieli-api-key"
export JIELI_BASE_URL="https://jieli.app"
```

## License

MIT
