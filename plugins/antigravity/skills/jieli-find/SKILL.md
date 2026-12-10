---
name: jieli-find
description: "Search prior Jieli threads and synced project memories by keywords, repo, file, topic, or type, then optionally read a matching item."
---

# Jieli Find

## Environment

Resolve `../../scripts/jieli_helper.mjs` relative to this `SKILL.md` file and run it directly:

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find ...
```

Note: In Antigravity's terminal sandbox, reading `~/.config/jieli/settings.json` and making HTTPS requests to Jieli requires network and home-config access. If the sandboxed command fails due to network or permission errors, retry the exact command with `BypassSandbox: true`.

Do not depend on plugin `bin/` commands being on `PATH`. Do not duplicate raw `curl` calls unless you are diagnosing the helper, and do not enumerate installed helpers or choose wrapper files in this skill.

If the API key is missing, ask the user to export `JIELI_API_KEY` or write `~/.config/jieli/settings.json`. Jieli uses `https://jieli.app` by default.

## Search Procedure

1. Build the shortest useful search query from the user's clue. Keep file paths, repo names, branch names, error text, or topic words intact.
2. Search both threads and memories across all providers by default:

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find "<query>" --page-size 10
```

3. Narrow by resource type only when requested (`thread` or `memory`):

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find "<query>" --repo "<repo>" --type memory
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find "<query>" --repo "<repo>" --type thread
```

4. Do not infer `--provider` from the current agent. Pass it only when the user explicitly asks for one:

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find "<query>" --provider antigravity --page-size 10
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find "<query>" --provider codex --page-size 10
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs find "<query>" --provider claude_code --page-size 10
```

5. Add optional filters (`--repo`, `--label`, `--page`) only when explicit or strongly implied.
6. Return a compact ranked list showing resource type (`thread` or `memory`), title, repo, provider, matched snippet, and `read_url`.
7. If one result clearly answers the request, read it via `jieli-read` before answering. Otherwise ask which result to inspect.
8. If the helper fails, report the non-secret error message.

## Output

For search-only requests, return a concise ranked list. For content requests, read the selected result and summarize the match, key goals/decisions, relevant files/commands/verification, and open follow-ups. Redact secrets.

## Git provenance and Agent Blame

When the question concerns why code exists or which conversation produced a commit, query the local repository directly:

```bash
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs blame --commit <sha> --cwd <repository>
node <resolved-skill-dir>/../../scripts/jieli_helper.mjs blame --line <path>:<start>-<end> --cwd <repository>
```

Use `execution` only for a verified exact-SHA executor; `sources` describes patch-equivalent origins and may be ambiguous. Preserve conflicts. Inspect the linked intent timeline and thread before explaining a decision. Original line ranges can be disjoint: do not fill gaps or treat patch-equivalent sources as exact line matches. Report `uncommitted_lines`, `line_mapping_unavailable`, `mirror_unavailable`, `attribution_pending`, and `repo_sync_requires_pro` explicitly. Never infer a missing link from matching titles or file names.
