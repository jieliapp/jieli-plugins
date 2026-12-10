---
name: jieli-read
description: "Read a specific Jieli thread or memory from a /threads/T-<uuid> or /memories/T-<uuid> link, full URL, or raw T-<uuid> ID."
---

# Jieli Read

## Environment

Resolve `../../scripts/jieli_helper.mjs` relative to this `SKILL.md` file and run it directly:

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs read ...
```

Note: In Antigravity's terminal sandbox, reading `~/.config/jieli/settings.json` and making HTTPS requests to Jieli requires network and home-config access. If the sandboxed command fails due to network or permission errors, retry the exact command with `BypassSandbox: true`.

Do not depend on plugin `bin/` commands being on `PATH`. Do not call plugin scripts by cache path, enumerate installed helpers, or choose wrapper files in this skill.

If the API key is missing, ask the user to export `JIELI_API_KEY` or write `~/.config/jieli/settings.json`. Jieli uses `https://jieli.app` by default.

## Read Procedure

1. Pass the full URL, `/threads/T-<uuid>`, `/memories/T-<uuid>`, or raw `T-<uuid>` ID directly to `read`. If a bare ID is ambiguous across thread and memory, ask for or use the full `/threads/...` or `/memories/...` URL—never guess.
2. Start with a bounded markdown read (add `--repo "<owner/repo>"` when enforcing repository scope):

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs read "/memories/T-<uuid>" --repo "<owner/repo>" --max-chars 12000
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs read "/threads/T-<uuid>" --truncate-tool-results --max-chars 12000
```

3. For missing details, use focused 1-based inclusive line ranges:

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs read "T-<uuid>" --start-line 1 --end-line 40 --max-chars 12000
```

4. Answer the user's question first. Do not paste full transcripts or full files unless explicitly requested.
5. If full tool outputs or structured fields are needed, rerun a focused range without `--truncate-tool-results` or with `--format json`.
6. If the helper fails, report the non-secret error message.

## Output

Return a concise summary with the resource type (`thread` or `memory`), title/id, key facts or decisions, relevant files/commands/verification, and open follow-ups. Redact secrets.
