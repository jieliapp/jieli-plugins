import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  close,
  createMockJieliServer,
  listen,
  makeTempDir,
  runNode,
} from "../../test_helpers/runtime.mjs";

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function initGitRepo(dir, remoteUrl) {
  mkdirSync(dir, { recursive: true });
  const run = (args) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  };
  run(["init"]);
  run(["config", "user.name", "Test"]);
  run(["config", "user.email", "test@example.com"]);
  writeFileSync(join(dir, "README.md"), "repo\n");
  run(["add", "."]);
  run(["commit", "-m", "init"]);
  if (remoteUrl) run(["remote", "add", "origin", remoteUrl]);
}

test("A2/A7 Codex rollout summaries enforce strict repo attribution, skip global summaries and conflicts, strip local paths, and backfill once evidence arrives", async () => {
  const tmp = makeTempDir("jieli-codex-mem-");
  const home = join(tmp, "home");
  const codexHome = join(home, ".codex");
  const memoriesDir = join(codexHome, "memories");
  const summariesDir = join(memoriesDir, "rollout_summaries");
  mkdirSync(summariesDir, { recursive: true });

  const repoA = join(tmp, "repo-a");
  const repoB = join(tmp, "repo-b");
  initGitRepo(repoA, "https://github.com/example/alpha.git");
  initGitRepo(repoB, "https://github.com/example/beta.git");

  // Global summary files that MUST NEVER be uploaded.
  writeFileSync(join(memoriesDir, "MEMORY.md"), "# Global aggregated memory across repos\n");
  writeFileSync(join(memoriesDir, "memory_summary.md"), "# Global memory summary\n");
  writeFileSync(join(memoriesDir, "raw_memories.md"), "# Raw memories\n");

  // Pre-seed codex-sessions.json for sess-match (alpha) and sess-conflict (beta).
  mkdirSync(join(home, ".jieli"), { recursive: true });
  writeFileSync(
    join(home, ".jieli", "codex-sessions.json"),
    JSON.stringify({
      "sess-match": { provider_thread_id: "T-sess-match", repo: "example/alpha" },
      "sess-conflict": { provider_thread_id: "T-sess-conflict", repo: "example/beta" },
    }),
  );

  // 1. Thread repo + cwd both match repoA -> MUST upload with kind session_summary & stripped paths.
  writeFileSync(
    join(summariesDir, "match-thread-and-cwd.md"),
    `thread_id: sess-match\nupdated_at: 2026-11-26T09:00:00Z\nrollout_path: /Users/private/.codex/sessions/rollout-1.jsonl\ncwd: ${repoA}\ngit_branch: main\n\n# Alpha Rollout Summary\n\nFixed port 18080 timeout.\n`,
  );
  // 2. No session mapping, cwd uniquely matches repoA -> MUST upload.
  writeFileSync(
    join(summariesDir, "match-cwd-only.md"),
    `thread_id: unknown-sess\nupdated_at: 2026-11-26T09:05:00Z\nrollout_path: /Users/private/.codex/sessions/rollout-2.jsonl\ncwd: ${repoA}\n\n# CWD Only Summary\n\nConfigured sqlite WAL mode.\n`,
  );
  // 3. Summary belonging to repoB -> MUST skip when hook runs in repoA.
  writeFileSync(
    join(summariesDir, "other-repo.md"),
    `thread_id: other-sess\ncwd: ${repoB}\n\n# Beta Repo Summary\n\nDiscusses example/alpha too, still belongs to beta.\n`,
  );
  // 4. Conflict: thread_id says beta, cwd says alpha -> MUST skip!
  writeFileSync(
    join(summariesDir, "conflict.md"),
    `thread_id: sess-conflict\ncwd: ${repoA}\n\n# Conflicting Evidence\n\nShould not upload.\n`,
  );
  // 5. Missing evidence: unknown thread_id and missing cwd -> MUST skip initially, then auto-upload when session evidence arrives!
  writeFileSync(
    join(summariesDir, "delayed-evidence.md"),
    `thread_id: sess-delayed\nupdated_at: 2026-11-26T09:10:00Z\n\n# Delayed Evidence Summary\n\nUnchanged body waiting for repo evidence.\n`,
  );
  // 6. Escaping symlink -> MUST skip!
  const outsideFile = join(tmp, "secret.md");
  writeFileSync(outsideFile, "OUTSIDE SECRET CONTENT");
  symlinkSync(outsideFile, join(summariesDir, "escape.md"));

  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");

  try {
    const mappingPath = join(home, ".jieli", "codex-sessions.json");
    const mappings = JSON.parse(readFileSync(mappingPath, "utf8"));
    for (const entry of Object.values(mappings)) entry.base_url = baseUrl;
    writeFileSync(mappingPath, JSON.stringify(mappings));
    const env = {
      ...process.env,
      HOME: home,
      CODEX_HOME: codexHome,
      JIELI_API_KEY: "jieli_codex_key_12345678901234567890",
      JIELI_BASE_URL: baseUrl,
      JIELI_DEVICE_ID: "codex-dev-1",
    };

    const res1 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "active-1", cwd: repoA, transcript_path: join(tmp, "missing.jsonl") }),
    });
    assert.equal(res1.status, 0, res1.stderr);

    const paths1 = state.memoryUploads.map((u) => u.body.relative_path).sort();
    assert.deepEqual(paths1, [
      "rollout_summaries/match-cwd-only.md",
      "rollout_summaries/match-thread-and-cwd.md",
    ]);
    for (const upload of state.memoryUploads) {
      assert.equal(upload.body.provider, "codex");
      assert.equal(upload.body.repo, "example/alpha");
      assert.equal(upload.body.kind, "session_summary");
      assert.doesNotMatch(upload.body.content, /\/Users\/private\//);
      assert.doesNotMatch(upload.body.content, /rollout_path:/);
      assert.doesNotMatch(upload.body.content, /cwd:/);
    }

    // Now supply session repo evidence for sess-delayed WITHOUT modifying delayed-evidence.md.
    writeFileSync(
      join(home, ".jieli", "codex-sessions.json"),
      JSON.stringify({
        "sess-match": { provider_thread_id: "T-sess-match", base_url: baseUrl, repo: "example/alpha" },
        "sess-conflict": { provider_thread_id: "T-sess-conflict", base_url: baseUrl, repo: "example/beta" },
        "sess-delayed": { provider_thread_id: "T-sess-delayed", base_url: baseUrl, repo: "example/alpha" },
      }),
    );

    const res2 = await runNode([syncScript, "--trigger", "sessionstart", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "active-2", cwd: repoA, transcript_path: join(tmp, "missing.jsonl") }),
    });
    assert.equal(res2.status, 0, res2.stderr);
    assert.equal(state.memoryUploads.length, 3);
    assert.equal(state.memoryUploads[2].body.relative_path, "rollout_summaries/delayed-evidence.md");
    assert.equal(state.memoryUploads[2].body.origin_provider_thread_id, "T-sess-delayed");
  } finally {
    await close(server);
  }
});

test("Codex hook uses the transcript's tracking remote even after checkout changes", async () => {
  const home = makeTempDir("jieli-codex-remote-");
  const repo = join(home, "repo");
  initGitRepo(repo, "https://private.example/org/private");
  for (const args of [["remote", "add", "github", "https://github.com/org/public"], ["branch", "public/main"], ["config", "branch.public/main.remote", "github"], ["config", "branch.public/main.merge", "refs/heads/main"]]) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const transcript = join(home, "session.jsonl");
  writeFileSync(transcript, [
    { type: "session_meta", payload: { id: "repo-session", cwd: repo, git: { branch: "public/main" } } },
    { type: "event_msg", payload: { type: "user_message", message: "public checkout" } },
  ].map(entry => JSON.stringify(entry)).join("\n"));
  const summaries = join(home, ".codex", "memories", "rollout_summaries");
  mkdirSync(summaries, { recursive: true });
  writeFileSync(join(summaries, "known.md"), `thread_id: repo-session\ncwd: ${repo}\n\nKnown origin`);
  writeFileSync(join(summaries, "unknown.md"), `thread_id: unknown\ncwd: ${repo}\n\nNo branch evidence`);

  const { server, state } = createMockJieliServer({ uploadResponse: { success: true, data: { repo_url: "https://github.com/org/public" } } });
  const baseUrl = await listen(server);
  try {
    const result = await runNode([join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "sessionstart", "--jieli-hook"], {
      env: { ...process.env, HOME: home, CODEX_HOME: join(home, ".codex"), JIELI_BASE_URL: baseUrl, JIELI_API_KEY: "local-test-key" },
      input: JSON.stringify({ cwd: repo, transcript_path: transcript, session_id: "repo-session" }),
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(state.uploads[0]?.body.repo_url, "https://github.com/org/public");
    assert.deepEqual(state.memoryUploads.map(({ body }) => [body.relative_path, body.repo]), [["rollout_summaries/known.md", "org/public"]]);
  } finally {
    await close(server);
  }
});

test("A6 Codex jieli_helper unified find and read work across threads and memories", async () => {
  const home = makeTempDir("jieli-codex-cli-");
  const helperScript = join(pluginRoot, "scripts", "jieli_helper.mjs");
  const { server, state } = createMockJieliServer({
    unifiedFindResponse: {
      success: true,
      data: {
        items: [
          {
            type: "memory",
            kind: "session_summary",
            id: "T-codex-mem-1",
            title: "WAL Mode Notes",
            provider: "codex",
            repo: "example/alpha",
            relative_path: "rollout_summaries/match.md",
            updated_at: "2026-11-26T10:00:00Z",
            snippet: "Configured sqlite WAL mode",
            url: "/memories/T-codex-mem-1",
          },
        ],
        total: 1,
        page: 1,
        page_size: 10,
        has_more: false,
      },
    },
    unifiedReadBody: "# WAL Mode Notes\n\nline 2\nline 3\n",
  });
  const baseUrl = await listen(server);
  try {
    const env = { ...process.env, HOME: home, JIELI_API_KEY: "jieli_codex_cli", JIELI_BASE_URL: baseUrl };

    const findRes = await runNode([helperScript, "find", "WAL", "--repo", "example/alpha"], { env });
    assert.equal(findRes.status, 0, findRes.stderr);
    assert.match(findRes.stdout, /\[memory:session_summary\] WAL Mode Notes/);
    assert.match(findRes.stdout, /\/memories\/T-codex-mem-1/);

    const readRes = await runNode([helperScript, "read", "T-codex-mem-1", "--start-line", "1", "--end-line", "1"], { env });
    assert.equal(readRes.status, 0, readRes.stderr);
    assert.equal(readRes.stdout, "# WAL Mode Notes\n");
    assert.equal(state.unifiedReads[0].url.searchParams.get("id"), "T-codex-mem-1");
  } finally {
    await close(server);
  }
});

test("Codex rollout summary parser handles unknown keys, strips bulleted/bolded path headers, and isolates cross-host same-slug repos", async () => {
  const tmp = makeTempDir("jieli-codex-sec-");
  const home = join(tmp, "home");
  const codexHome = join(home, ".codex");
  const summariesDir = join(codexHome, "memories", "rollout_summaries");
  mkdirSync(summariesDir, { recursive: true });

  const ghRepo = join(tmp, "gh-alpha");
  const glRepo = join(tmp, "gl-alpha");
  initGitRepo(ghRepo, "https://github.com/example/alpha.git");
  initGitRepo(glRepo, "https://gitlab.com/example/alpha.git");

  mkdirSync(join(home, ".jieli"), { recursive: true });
  writeFileSync(
    join(home, ".jieli", "codex-sessions.json"),
    JSON.stringify({
      "sess-gh": {
        provider_thread_id: "T-sess-gh",
        repo: "example/alpha",
        canonical_repo_key: "github.com/example/alpha",
      },
    }),
  );

  // Unknown key before cwd must NOT break header parsing -> cross-host conflict detected & skipped!
  writeFileSync(
    join(summariesDir, "cross-host-conflict.md"),
    `thread_id: sess-gh\nsummary_version: 2\ncwd: ${glRepo}\n\n# Cross-Host Conflict\nMust be skipped.\n`,
  );

  // Bulleted & bolded local path headers must be parsed and stripped before upload.
  writeFileSync(
    join(summariesDir, "formatted-headers.md"),
    `- **thread_id**: sess-gh\n- **rollout_path**: /Users/secret/.codex/rollout.jsonl\n- **cwd**: ${ghRepo}\n\n# Clean Summary\n\n- **cwd**: /Users/secret/inline\nActual summary insight.\n`,
  );

  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");
  try {
    const mappingPath = join(home, ".jieli", "codex-sessions.json");
    const mappings = JSON.parse(readFileSync(mappingPath, "utf8"));
    mappings["sess-gh"].base_url = baseUrl;
    writeFileSync(mappingPath, JSON.stringify(mappings));
    const env = {
      ...process.env,
      HOME: home,
      CODEX_HOME: codexHome,
      JIELI_API_KEY: "jieli_codex_sec_12345678901234567890",
      JIELI_BASE_URL: baseUrl,
      JIELI_DEVICE_ID: "codex-sec",
    };

    const res = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s-1", cwd: ghRepo }),
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(
      state.memoryUploads.map((u) => u.body.relative_path),
      ["rollout_summaries/formatted-headers.md"],
    );
    const body = state.memoryUploads[0].body.content;
    assert.doesNotMatch(body, /\/Users\/secret\//);
    assert.match(body, /Actual summary insight/);
  } finally {
    await close(server);
  }
});

test("Codex oversized rollout summary logs once per file change with size, limit, and previous_version_kept status", async () => {
  const { MAX_MEMORY_FILE_BYTES } = await import("../../../scripts/memory-common.mjs");
  const tmp = makeTempDir("jieli-codex-oversize-");
  const home = join(tmp, "home");
  const codexHome = join(home, ".codex");
  const summariesDir = join(codexHome, "memories", "rollout_summaries");
  const repoDir = join(tmp, "repo");
  mkdirSync(summariesDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  initGitRepo(repoDir, "https://github.com/example/widget.git");

  const summaryFile = join(summariesDir, "2026-11-29-summary.md");
  writeFileSync(
    summaryFile,
    [
      "thread_id: 019a0000-0000-7000-8000-000000000099",
      `cwd: ${repoDir}`,
      "updated_at: 2026-11-29T10:00:00Z",
      "",
      "# Small initial summary",
      "",
      "Valid content.",
    ].join("\n"),
  );

  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");
  const hookLogPath = join(home, ".jieli", "hooks.log");
  try {
    const env = {
      ...process.env,
      HOME: home,
      CODEX_HOME: codexHome,
      JIELI_API_KEY: "jieli_codex_big_12345678901234567890",
      JIELI_BASE_URL: baseUrl,
      JIELI_DEVICE_ID: "dev-codex-big",
    };

    const r1 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s1", cwd: repoDir }),
    });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(state.memoryUploads.length, 1);

    // Grow file beyond 512 KiB
    const bigSize = MAX_MEMORY_FILE_BYTES + 64;
    writeFileSync(summaryFile, "z".repeat(bigSize));
    const r2 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s2", cwd: repoDir }),
    });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(state.memoryUploads.length, 1);

    const log2 = readFileSync(hookLogPath, "utf8");
    assert.equal((log2.match(/2026-11-29-summary\.md: file_too_large/g) || []).length, 1);
    assert.match(log2, new RegExp(`2026-11-29-summary\\.md: file_too_large \\(${bigSize} bytes > ${MAX_MEMORY_FILE_BYTES} bytes limit, previous_version_kept\\)`));

    // Unchanged rerun must not log again
    const r3 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s3", cwd: repoDir }),
    });
    assert.equal(r3.status, 0, r3.stderr);
    const log3 = readFileSync(hookLogPath, "utf8");
    assert.equal((log3.match(/2026-11-29-summary\.md: file_too_large/g) || []).length, 1);
  } finally {
    await close(server);
  }
});
