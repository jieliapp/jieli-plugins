import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as runtime from "../scripts/jieli_node.mjs";
import {
  close,
  createMockJieliServer,
  decodeHandoffContext,
  listen,
  makeTempDir,
  runNode,
  withEnv,
  writeJsonl,
} from "../../test_helpers/runtime.mjs";

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(pluginRoot));

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

test("manifest, hooks.json, and runtime entrypoints follow Antigravity plugin contracts", () => {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, "plugin.json"), "utf8"));
  assert.equal(manifest.name, "jieli");
  assert.ok(manifest.version);
  assert.equal(manifest.logo, "assets/logo.png");
  assert.equal(existsSync(join(pluginRoot, manifest.logo)), true);

  const hooks = JSON.parse(readFileSync(join(pluginRoot, "hooks.json"), "utf8"));
  assert.ok(hooks["jieli-sync"]);
  assert.ok(Array.isArray(hooks["jieli-sync"].SessionStart));
  assert.ok(Array.isArray(hooks["jieli-sync"].PreInvocation));
  assert.ok(Array.isArray(hooks["jieli-sync"].PreToolUse));
  assert.ok(Array.isArray(hooks["jieli-sync"].Stop));
  assert.equal(hooks["jieli-sync"].PreToolUse[0].matcher, "run_command");

  const hooksRaw = readFileSync(join(pluginRoot, "hooks.json"), "utf8");
  assert.doesNotMatch(hooksRaw, /\bpython(?:3)?\b|\bpy -3\b/);
  assert.doesNotMatch(readFileSync(join(pluginRoot, "scripts", "jieli_node.mjs"), "utf8"), /AbortSignal\.timeout/);
});

test("marketplace manifest sha256 matches built dist/jieli-antigravity.zip", () => {
  const marketplacePath = join(repoRoot, ".antigravity-plugin", "marketplace.json");
  const zipPath = join(repoRoot, "dist", "jieli-antigravity.zip");
  const manifest = JSON.parse(readFileSync(join(pluginRoot, "plugin.json"), "utf8"));
  const marketplace = JSON.parse(readFileSync(marketplacePath, "utf8"));
  const entry = marketplace.plugins.find((p) => p.name === "jieli");
  assert.ok(entry);
  assert.equal(entry.version, manifest.version);
  assert.ok(entry.source?.url?.startsWith("https://"));
  const digest = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
  assert.equal(entry.source.sha256, digest);
});

test("helper command runtime contract resolves env and settings.json", async () => {
  const tmp = makeTempDir();
  mkdirSync(join(tmp, ".config", "jieli"), { recursive: true });
  writeFileSync(
    join(tmp, ".config", "jieli", "settings.json"),
    JSON.stringify({ api_key: "jieli_from_settings", base_url: "https://self.example.test/" }),
    "utf8",
  );

  await withEnv({ HOME: tmp, JIELI_API_KEY: undefined, JIELI_BASE_URL: undefined }, async () => {
    const readCmd = runtime.createCommandRuntime("read-thread", ["T-1", "--format=json", "--max-chars", "200"]);
    assert.equal(readCmd.baseUrl, "https://self.example.test");
    assert.equal(readCmd.apiKey, "jieli_from_settings");
    assert.deepEqual(readCmd.opts._, ["T-1"]);

    const findCmd = runtime.createCommandRuntime("find-threads", ["agy hooks", "--provider", "antigravity"]);
    assert.equal(findCmd.opts.provider, "antigravity");

    const ctx = Buffer.from(JSON.stringify({ session_id: "agy-1", transcript_path: "/tmp/t.jsonl", cwd: "/repo" }), "utf8").toString("base64");
    const handoffCmd = runtime.createCommandRuntime("handoff-info", ["--context-b64", ctx]);
    assert.equal(handoffCmd.apiKey, "");
    assert.equal(handoffCmd.handoffContextB64, ctx);
  });
});

test("redaction covers secrets, database URLs, JSON keys, and invisible tag chars", () => {
  const fakeJieliKey = "jieli_uTN9dHsMCoOgMPBLRnQq_1JkfimaKU2ZfP";
  const text = [
    "key sk-ant-abcdefghijklmnopqrstuvwxyz123456",
    "postgresql://user:pg-secret@localhost:5432/db",
    "https://user:pass@example.com/path?access_token=abc&ok=1#frag",
    `token ${fakeJieliKey}`,
    "sk-\u{E0000}ant-secret-value",
  ].join("\n");

  const redacted = runtime.redactText(text);
  for (const secret of ["sk-ant-abcdefghijklmnopqrstuvwxyz123456", "pg-secret", "user:pass", fakeJieliKey]) {
    assert.doesNotMatch(redacted, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(redacted, /\[REDACTED:openai-api-key\]/);
  assert.match(redacted, /\[REDACTED:url-userinfo\]/);
  assert.match(redacted, /\[REDACTED:jieli-api-key\]/);

  const json = runtime.redactJson({
    password: "secret-password",
    nested: { apiKey: "secret-api-key" },
    image: { type: "base64", data: "sk-ant-not-redacted-in-image" },
  });
  assert.equal(json.password, "[REDACTED:password]");
  assert.equal(json.nested.apiKey, "[REDACTED:apikey]");
  assert.equal(json.image.data, "sk-ant-not-redacted-in-image");
  assert.equal(runtime.isSecretFilePath(".env.local"), true);
  assert.equal(runtime.isSecretFilePath(".env.example"), false);
});

test("parses AGY transcript_full.jsonl with XML stripping, thinking, FIFO tool pairing, media upload, and redaction", async () => {
  const tmp = makeTempDir();
  const logsDir = join(tmp, "logs");
  mkdirSync(logsDir, { recursive: true });
  const compactPath = join(logsDir, "transcript.jsonl");
  const fullPath = join(logsDir, "transcript_full.jsonl");
  const imgPath = join(tmp, "shot.png");
  writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  writeJsonl(compactPath, [{ step_index: 0, type: "USER_INPUT", content: "truncated" }]);
  writeJsonl(fullPath, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-19T14:30:00Z",
      content:
        "<USER_REQUEST>\nCheck token jieli_uTN9dHsMCoOgMPBLRnQq_1JkfimaKU2ZfP\n</USER_REQUEST>\n" +
        "<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-19T22:30:00+08:00.\n</ADDITIONAL_METADATA>\n" +
        "<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>",
      media: [{ mime_type: "image/png", uri: imgPath }],
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-19T14:30:01Z",
      model: "gemini-4-neon-high",
      input_tokens: 1200,
      cache_read_tokens: 300,
      output_tokens: 150,
      thinking: "Inspecting with Authorization: Bearer secret-token-123",
      tool_calls: [
        { name: "read_file", args: { Path: "/repo/README.md" } },
        { name: "run_command", args: { CommandLine: "echo hi && exit 0" } },
      ],
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-19T14:30:02Z",
      content: "Created At: 2026-11-19T22:30:02+08:00\nCompleted At: 2026-11-19T22:30:02+08:00\n1: # Hello",
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-11-19T14:30:03Z",
      content:
        "Created At: 2026-11-19T22:30:03+08:00\nCompleted At: 2026-11-19T22:30:03+08:00\n" +
        "A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine.\n\n" +
        "Created At: 2026-11-19T22:30:03+08:00\nCompleted At: 2026-11-19T22:30:03+08:00\n" +
        "Command exited with code 0.\n\nCommand output:\nhi\r\n",
    },
    {
      step_index: 4,
      source: "SYSTEM",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-19T14:30:04Z",
      content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.",
    },
    {
      step_index: 5,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-19T14:30:05Z",
      model: "gemini-4-neon-high",
      content: "All done!",
    },
  ]);

  const uploadedImages = [];
  // Pass compactPath to verify automatic upgrade to sibling transcript_full.jsonl
  const parsed = await runtime.parseTranscript(compactPath, "conv-1", async (path, mime) => {
    uploadedImages.push({ path, mime });
    return "https://jieli.app/attachments/shot.png";
  });

  assert.equal(parsed.model, "gemini-4-neon-high");
  assert.equal(uploadedImages.length, 1);
  assert.equal(uploadedImages[0].mime, "image/png");
  // Step 4 (SYSTEM) is skipped -> 5 messages
  assert.equal(parsed.messages.length, 5);

  // User message has XML stripped, secret redacted, and image attached
  const userMsg = parsed.messages[0];
  assert.equal(userMsg.role, "user");
  assert.ok(Array.isArray(userMsg.content));
  assert.equal(userMsg.content[0].text, "Check token [REDACTED:jieli-api-key]");
  assert.deepEqual(userMsg.content[1], {
    type: "image",
    source: { url: "https://jieli.app/attachments/shot.png", type: "image/png" },
  });

  // Assistant planner response has thinking + 2 tool_use calls + usage
  const plannerMsg = parsed.messages[1];
  assert.equal(plannerMsg.role, "assistant");
  assert.deepEqual(plannerMsg.usage, {
    input_tokens: 1200,
    cache_read_input_tokens: 300,
    output_tokens: 150,
  });
  assert.match(plannerMsg.content[0].thinking, /\[REDACTED:authorization-bearer\]/);
  assert.equal(plannerMsg.content[1].type, "tool_use");
  assert.equal(plannerMsg.content[1].id, "agy-step-1-call-0");
  assert.equal(plannerMsg.content[2].id, "agy-step-1-call-1");

  // FIFO tool results match call IDs and parse exitCode cleanly
  const readResult = parsed.messages[2];
  assert.equal(readResult.role, "tool");
  assert.equal(readResult.content[0].tool_use_id, "agy-step-1-call-0");
  assert.equal(readResult.content[0].run.status, "completed");
  assert.equal(readResult.content[0].run.result.output, "1: # Hello");

  const cmdResult = parsed.messages[3];
  assert.equal(cmdResult.role, "tool");
  assert.equal(cmdResult.content[0].tool_use_id, "agy-step-1-call-1");
  assert.equal(cmdResult.content[0].run.status, "completed");
  assert.equal(cmdResult.content[0].run.result.exitCode, 0);
  assert.equal(cmdResult.content[0].run.result.output, "hi");

  // Final assistant text
  assert.equal(parsed.messages[4].role, "assistant");
  assert.equal(parsed.messages[4].content, "All done!");
});

test("buildPayloadFromHook captures git_provenance and summaryStats on AGY run_command and edit_file", async () => {
  const home = makeTempDir();
  const repo = makeTempDir("jieli-agy-repo-");
  git(repo, ["init"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["remote", "add", "origin", "https://github.com/jieliapp/demo.git"]);
  writeFileSync(join(repo, "app.txt"), "v1\n", "utf8");
  git(repo, ["add", "app.txt"]);
  git(repo, ["commit", "-m", "initial"]);

  await withEnv({ HOME: home, JIELI_BASE_URL: "https://jieli.example.test" }, async () => {
    runtime.captureSummaryStatsBaseline({
      provider: "antigravity",
      threadId: "T-agy-prov-1",
      sessionId: "agy-prov-1",
      cwd: repo,
      trigger: "sessionstart",
    });

    writeFileSync(join(repo, "app.txt"), "v1\nv2\n", "utf8");
    git(repo, ["add", "app.txt"]);
    git(repo, ["commit", "-m", "feat: add v2"]);
    const sha = git(repo, ["rev-parse", "HEAD"]);
    const shortSha = sha.slice(0, 7);

    const transcript = join(home, "transcript_full.jsonl");
    writeJsonl(transcript, [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-19T15:00:00Z",
        content: "<USER_REQUEST>\nUpdate app.txt and commit\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-19T15:00:01Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "edit_file", args: { Path: join(repo, "app.txt"), Target: "v1", Replacement: "v1\nv2" } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-19T15:00:02Z",
        content: "Edited app.txt",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-19T15:00:03Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "run_command", args: { CommandLine: "git commit -m 'feat: add v2'" } }],
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-19T15:00:04Z",
        content: "Command exited with code 128.\n\nCommand output:\nfatal: index.lock",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-19T15:00:05Z",
        model: "gemini-4-neon-high",
        tool_calls: [{ name: "run_command", args: { CommandLine: "git commit -m 'feat: add v2'", BypassSandbox: true } }],
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-19T15:00:06Z",
        content: `Command exited with code 0.\n\nCommand output:\n[main ${shortSha}] feat: add v2\r\n 1 file changed, 1 insertion(+)\r\n`,
      },
    ]);

    const payload = await runtime.buildPayloadFromHook(
      {
        conversationId: "agy-prov-1",
        transcriptPath: transcript,
        cwd: repo,
        modelName: "gemini-4-neon-high",
        trigger: "stop",
      },
      "https://jieli.example.test",
    );

    assert.equal(payload.provider, "antigravity");
    assert.equal(payload.thread.id, "T-agy-prov-1");
    assert.equal(payload.thread.title, "Update app.txt and commit");
    assert.equal(payload.commits.length, 1);
    assert.equal(payload.commits[0].commit_sha, sha);
    assert.ok(payload.commits[0].patch_id);
    assert.deepEqual(payload.commits[0].files, ["app.txt"]);
    assert.equal(payload.commits[0].commit_tool_use_id, "agy-step-5-call-0");

    // Edit tool call has git_repositories attached
    const editTool = payload.thread.messages[1].content[0];
    assert.equal(editTool.name, "edit_file");
    assert.equal(editTool.git_repositories.length, 1);
    assert.equal(editTool.git_repositories[0].git_remote_url, "https://github.com/jieliapp/demo.git");

    // Summary stats computed from baseline
    assert.equal(payload.thread.summaryStats.diffStats.added, 1);
    assert.equal(payload.thread.summaryStats.filesChanged, 1);
  });
});

test("AGY links an actual commit and push when the hook omits the workspace", async () => {
  const home = makeTempDir();
  const repo = makeTempDir("jieli-agy-link-");
  const remote = makeTempDir("jieli-agy-bare-");
  const repoUrl = "https://github.com/jieliapp/agy-fixture.git";
  git(remote, ["init", "--bare"]);
  git(repo, ["init", "-b", "test"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.test"]);
  git(repo, ["remote", "add", "origin", repoUrl]);
  git(repo, ["remote", "set-url", "--push", "origin", remote]);
  writeFileSync(join(repo, "file.txt"), "fixture\n");

  const transcriptPath = join(home, "transcript_full.jsonl");
  const hook = { conversationId: "agy-link-1", transcriptPath, cwd: "", workspacePaths: [] };
  const toolCall = { name: "run_command", args: { CommandLine: 'git add file.txt && git commit -m "test: fixture" && git push origin test' } };
  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  const env = { ...process.env, HOME: home, JIELI_API_KEY: "fixture", JIELI_BASE_URL: baseUrl, JIELI_AGY_WORKSPACE: repo };
  try {
    const response = await runNode([join(pluginRoot, "scripts", "commit_trailer.mjs"), "--jieli-hook"], {
      env, input: JSON.stringify({ ...hook, toolCall }),
    });
    assert.equal(response.status, 0, response.stderr);
    const update = JSON.parse(response.stdout);
    assert.equal(update.decision, "ask");
    const result = spawnSync("sh", ["-c", update.overwrite.CommandLine], { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const sha = git(remote, ["rev-parse", "refs/heads/test"]);
    assert.equal(git(repo, ["log", "-1", "--format=%(trailers:key=Jieli-Thread,valueonly)"]), `${baseUrl}/threads/T-agy-link-1`);
    const steps = [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "Commit and push fixture" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [toolCall] },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: `Command exited with code 0.\n\nCommand output:\n${result.stdout}${result.stderr}` },
    ];
    writeJsonl(transcriptPath, steps);
    const sync = [join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "stop", "--sync-inline", "--jieli-hook"];
    const synced = await runNode(sync, { env, input: JSON.stringify(hook) });
    assert.equal(synced.status, 0, synced.stderr);
    const payload = state.uploads[0].body;
    assert.equal(payload.git_remote_url, repoUrl);
    assert.equal(payload.commits[0].commit_sha, sha);
    assert.equal(payload.commits[0].commit_tool_use_id, "agy-step-1-call-0");
    assert.equal(payload.commits[0].end_message_id, "agy-step-2");
    assert.deepEqual(payload.thread.messages[1].content[0].input, toolCall.args);

    const unknown = await runNode(sync, {
      env: { ...env, JIELI_AGY_WORKSPACE: "" },
      input: JSON.stringify({ ...hook, conversationId: "agy-unknown-workspace" }),
    });
    assert.equal(unknown.status, 0, unknown.stderr);
    const withoutWorkspace = state.uploads[1].body;
    assert.equal(withoutWorkspace.thread.cwd, "");
    assert.equal(withoutWorkspace.commits_complete, false);
    assert.equal(withoutWorkspace.git_remote_url, "");

    const reported = await runNode(sync, {
      env: { ...env, JIELI_AGY_WORKSPACE: remote },
      input: JSON.stringify({ ...hook, cwd: repo }),
    });
    assert.equal(reported.status, 0, reported.stderr);
    assert.equal(state.uploads[2].body.thread.cwd, repo);
    assert.equal(state.uploads[2].body.commits[0].commit_sha, sha);

    toolCall.args.workdir = repo;
    writeJsonl(transcriptPath, steps);
    const otherWorkspace = await runNode(sync, {
      env, input: JSON.stringify({ ...hook, conversationId: "agy-cross-workspace", cwd: remote }),
    });
    assert.equal(otherWorkspace.status, 0, otherWorkspace.stderr);
    assert.equal(state.uploads[3].body.commits[0].commit_sha, sha);
  } finally {
    await close(server);
  }
});

test("PreToolUse hook enforces AGY decision contract for plain commands, handoff-info, and git commit trailers", async () => {
  const home = makeTempDir();
  const repo = makeTempDir("jieli-agy-pretool-");
  git(repo, ["init"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "user.email", "test@example.com"]);

  const commitHook = join(pluginRoot, "scripts", "commit_trailer.mjs");
  const helperScript = join(pluginRoot, "scripts", "jieli_helper.mjs");
  const baseEnv = {
    ...process.env,
    HOME: home,
    JIELI_API_KEY: "jieli_test_key_12345678901234567890",
    JIELI_BASE_URL: "https://jieli.example.test",
  };

  // 1. Plain run_command -> MUST emit empty stdout (exit 0) so AGY neither denies nor auto-approves
  const plain = await runNode([commitHook, "--jieli-hook"], {
    env: baseEnv,
    input: JSON.stringify({
      conversationId: "agy-conv-9",
      transcriptPath: "/tmp/transcript_full.jsonl",
      cwd: repo,
      toolCall: { id: "c1", name: "run_command", args: { CommandLine: "git status" } },
    }),
  });
  assert.equal(plain.status, 0);
  assert.equal(plain.stdout, "");

  // 2. Handoff helper -> rewrites CommandLine with decision: "ask" and injects context
  const handoffHook = await runNode([commitHook, "--jieli-hook"], {
    env: baseEnv,
    input: JSON.stringify({
      conversationId: "agy-conv-9",
      transcriptPath: "/tmp/transcript_full.jsonl",
      cwd: repo,
      toolCall: {
        id: "c2",
        name: "run_command",
        args: { CommandLine: `node ${helperScript} handoff-info` },
      },
    }),
  });
  assert.equal(handoffHook.status, 0);
  const handoffResp = JSON.parse(handoffHook.stdout);
  assert.equal(handoffResp.decision, "ask");
  assert.ok(handoffResp.overwrite?.CommandLine);
  const decoded = decodeHandoffContext(handoffResp.overwrite.CommandLine);
  assert.equal(decoded.session_id, "agy-conv-9");
  assert.equal(decoded.transcript_path, "/tmp/transcript_full.jsonl");
  assert.equal(decoded.cwd, repo);

  // Verify helper decodes injected context into high-confidence JSON
  const b64 = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64");
  const helperRun = await runNode([helperScript, "handoff-info"], {
    env: { ...baseEnv, JIELI_HANDOFF_CONTEXT_B64: b64 },
  });
  assert.equal(helperRun.status, 0);
  const info = JSON.parse(helperRun.stdout);
  assert.equal(info.confidence, "high");
  assert.equal(info.provider, "antigravity");
  assert.equal(info.thread_id, "T-agy-conv-9");
  assert.equal(info.url, "https://jieli.example.test/threads/T-agy-conv-9");

  // 3. Simple git commit -> appends Jieli-Thread trailer with decision: "ask"
  const commitRun = await runNode([commitHook, "--jieli-hook"], {
    env: baseEnv,
    input: JSON.stringify({
      conversationId: "agy-conv-9",
      transcriptPath: "/tmp/transcript_full.jsonl",
      cwd: repo,
      toolCall: {
        id: "c3",
        name: "run_command",
        args: { CommandLine: 'git add README.md && git commit -m "feat: ok" -- README.md' },
      },
    }),
  });
  assert.equal(commitRun.status, 0);
  const commitResp = JSON.parse(commitRun.stdout);
  assert.equal(commitResp.decision, "ask");
  assert.equal(
    commitResp.overwrite.CommandLine,
    'git add README.md && git commit -m "feat: ok" --trailer "Jieli-Thread: https://jieli.example.test/threads/T-agy-conv-9" -- README.md',
  );

  // 4. Ambiguous shell command -> empty stdout (skipped)
  const ambiguous = await runNode([commitHook, "--jieli-hook"], {
    env: baseEnv,
    input: JSON.stringify({
      conversationId: "agy-conv-9",
      cwd: repo,
      toolCall: { id: "c4", name: "run_command", args: { CommandLine: 'git commit -m "a" || echo done' } },
    }),
  });
  assert.equal(ambiguous.status, 0);
  assert.equal(ambiguous.stdout, "");

  // 5. commit_trailer: false in settings.json -> empty stdout
  mkdirSync(join(home, ".config", "jieli"), { recursive: true });
  writeFileSync(join(home, ".config", "jieli", "settings.json"), JSON.stringify({ commit_trailer: false }), "utf8");
  const disabled = await runNode([commitHook, "--jieli-hook"], {
    env: baseEnv,
    input: JSON.stringify({
      conversationId: "agy-conv-9",
      cwd: repo,
      toolCall: { id: "c5", name: "run_command", args: { CommandLine: 'git commit -m "no trailer"' } },
    }),
  });
  assert.equal(disabled.status, 0);
  assert.equal(disabled.stdout, "");
});

test("SessionStart surfaces missing config via user_markdown, Stop uploads asynchronously via detached worker, and PreInvocation surfaces 409 quota once", async () => {
  const home = makeTempDir();
  const transcript = join(home, "transcript_full.jsonl");
  writeJsonl(transcript, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-19T16:00:00Z",
      content: "<USER_REQUEST>\nHello Jieli\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-19T16:00:01Z",
      model: "gemini-4-neon-high",
      content: "Hi there!",
    },
  ]);

  const syncScript = join(pluginRoot, "scripts", "sync.mjs");

  // 1. SessionStart without API key -> injectSteps with user_markdown
  const unconfigured = await runNode([syncScript, "--trigger", "sessionstart", "--jieli-hook"], {
    env: { ...process.env, HOME: home, JIELI_API_KEY: "", JIELI_BASE_URL: "" },
    input: JSON.stringify({ conversationId: "agy-sync-1", transcriptPath: transcript, cwd: home }),
  });
  assert.equal(unconfigured.status, 0);
  const startResp = JSON.parse(unconfigured.stdout);
  assert.equal(startResp.injectSteps[0].systemMessage.systemMessage, "");
  assert.match(startResp.injectSteps[0].systemMessage.metadata.user_markdown, /JIELI_API_KEY/);

  // 2. Stop with real mock server (detached async worker!)
  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  try {
    const stopRes = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: { ...process.env, HOME: home, JIELI_API_KEY: "jieli_key_ok", JIELI_BASE_URL: baseUrl },
      input: JSON.stringify({ conversationId: "agy-sync-1", transcriptPath: transcript, cwd: home }),
    });
    assert.equal(stopRes.status, 0);
    assert.deepEqual(JSON.parse(stopRes.stdout), { decision: "allow" });

    const uploaded = await waitFor(() => state.uploads.length === 1, 5000);
    assert.equal(uploaded, true, "detached worker should finish uploading");
    assert.equal(state.uploads[0].body.provider, "antigravity");
    assert.equal(state.uploads[0].body.thread.id, "T-agy-sync-1");
    assert.equal(state.uploads[0].headers.authorization, "Bearer jieli_key_ok");
  } finally {
    await close(server);
  }

  // 3. HTTP 409 quota exceeded on Stop (inline) -> recorded pending -> shown ONCE on PreInvocation
  const { server: quotaServer } = createMockJieliServer({
    uploadStatus: 409,
    uploadResponse: { message: "message quota exceeded" },
  });
  const quotaUrl = await listen(quotaServer);
  try {
    const quotaStop = await runNode([syncScript, "--trigger", "stop", "--sync-inline", "--jieli-hook"], {
      env: { ...process.env, HOME: home, JIELI_API_KEY: "jieli_key_ok", JIELI_BASE_URL: quotaUrl },
      input: JSON.stringify({ conversationId: "agy-quota-1", transcriptPath: transcript, cwd: home }),
    });
    assert.equal(quotaStop.status, 0);
    assert.deepEqual(JSON.parse(quotaStop.stdout), { decision: "allow" });

    const pre1 = await runNode([syncScript, "--trigger", "preinvocation", "--jieli-hook"], {
      env: { ...process.env, HOME: home },
      input: JSON.stringify({ conversationId: "agy-quota-1", transcriptPath: transcript, cwd: home }),
    });
    assert.equal(pre1.status, 0);
    const pre1Resp = JSON.parse(pre1.stdout);
    assert.match(pre1Resp.injectSteps[0].systemMessage.metadata.user_markdown, /message quota exceeded/i);

    const pre2 = await runNode([syncScript, "--trigger", "preinvocation", "--jieli-hook"], {
      env: { ...process.env, HOME: home },
      input: JSON.stringify({ conversationId: "agy-quota-1", transcriptPath: transcript, cwd: home }),
    });
    assert.equal(pre2.status, 0);
    assert.deepEqual(JSON.parse(pre2.stdout), {});
  } finally {
    await close(quotaServer);
  }
});

test("jieli_helper read-thread and find-threads work against Jieli API", async () => {
  const home = makeTempDir();
  const helperScript = join(pluginRoot, "scripts", "jieli_helper.mjs");
  const { server, state } = createMockJieliServer({
    threadBody: "line 1\nline 2\nline 3\n",
    searchResponse: {
      data: {
        threads: [
          {
            provider_thread_id: "T-agy-42",
            title: "Antigravity plugin sync",
            provider: "antigravity",
            repo: "jieliapp/plugins",
            branch: "main",
            message_count: 6,
          },
        ],
      },
    },
  });
  const baseUrl = await listen(server);
  try {
    const env = { ...process.env, HOME: home, JIELI_API_KEY: "jieli_key_test", JIELI_BASE_URL: baseUrl };

    const readRes = await runNode(
      [helperScript, "read-thread", "T-agy-42", "--truncate-tool-results", "--start-line", "2", "--end-line", "2"],
      { env },
    );
    assert.equal(readRes.status, 0);
    assert.equal(readRes.stdout, "line 2\n");
    assert.equal(state.threadReads[0].url.pathname, "/threads/T-agy-42.md");
    assert.equal(state.threadReads[0].url.searchParams.get("truncate_tool_results"), "1");

    const findRes = await runNode([helperScript, "find-threads", "plugin sync", "--provider", "antigravity"], { env });
    assert.equal(findRes.status, 0);
    assert.match(findRes.stdout, /1\. Antigravity plugin sync/);
    assert.match(findRes.stdout, /provider: antigravity/);
    assert.match(findRes.stdout, /thread_id: T-agy-42/);
    assert.equal(state.searches[0].url.searchParams.get("provider"), "antigravity");
  } finally {
    await close(server);
  }
});


test("A6/A7 Antigravity supports unified find/read for threads and memories and never uploads brain artifacts as memory", async () => {
  const home = makeTempDir("jieli-agy-mem-");
  const brainDir = join(home, ".gemini", "antigravity-cli", "brain", "conv-1");
  mkdirSync(brainDir, { recursive: true });
  writeFileSync(join(brainDir, "implementation_plan.md"), "# Internal Session Artifact\nDo not upload as memory.\n");
  const transcript = join(brainDir, "transcript_full.jsonl");
  writeJsonl(transcript, [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-11-26T10:00:00Z",
      content: "<USER_REQUEST>\nCheck agy sync\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-11-26T10:00:01Z",
      content: "Checked.",
    },
  ]);

  const helperScript = join(pluginRoot, "scripts", "jieli_helper.mjs");
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");
  const { server, state } = createMockJieliServer({
    unifiedFindResponse: {
      success: true,
      data: {
        items: [
          {
            type: "memory",
            kind: "topic",
            id: "T-shared-mem-9",
            title: "Claude Project Rule",
            provider: "claude_code",
            repo: "example/widget",
            relative_path: "testing.md",
            updated_at: "2026-11-26T10:00:00Z",
            snippet: "Use port 18080",
            url: "/memories/T-shared-mem-9",
          },
        ],
        total: 1,
        page: 1,
        page_size: 10,
        has_more: false,
      },
    },
    unifiedReadHandler: (url) => {
      if (url.searchParams.get("id") === "T-clash") {
        return {
          status: 409,
          contentType: "application/json",
          body: { success: false, message: "ambiguous id matches both thread and memory" },
        };
      }
      return { status: 200, body: "# Claude Project Rule\n\nUse port 18080.\n" };
    },
  });
  const baseUrl = await listen(server);
  try {
    const env = { ...process.env, HOME: home, JIELI_API_KEY: "jieli_agy_key", JIELI_BASE_URL: baseUrl };

    // A7: Triggering agy sync hooks uploads only the thread, NEVER brain/ memories.
    const stopRes = await runNode([syncScript, "--trigger", "stop", "--sync-inline", "--jieli-hook"], {
      env,
      input: JSON.stringify({ conversationId: "conv-1", transcriptPath: transcript, cwd: home }),
    });
    assert.equal(stopRes.status, 0, stopRes.stderr);
    assert.equal(state.uploads.length, 1);
    assert.equal(state.memoryUploads.length, 0);

    // A6: agy helper can find and read server memories and threads, and surfaces ambiguity cleanly.
    const findRes = await runNode([helperScript, "find", "18080", "--repo", "example/widget", "--type", "memory"], { env });
    assert.equal(findRes.status, 0, findRes.stderr);
    assert.match(findRes.stdout, /\[memory:topic\] Claude Project Rule/);
    assert.match(findRes.stdout, /\/memories\/T-shared-mem-9/);

    const readRes = await runNode([helperScript, "read", "/memories/T-shared-mem-9", "--repo", "example/widget"], { env });
    assert.equal(readRes.status, 0, readRes.stderr);
    assert.match(readRes.stdout, /Use port 18080/);

    const ambRes = await runNode([helperScript, "read", "T-clash"], { env });
    assert.equal(ambRes.status, 1);
    assert.match(ambRes.stderr, /ambiguous id/i);

    // Skills are renamed to jieli-find and jieli-read.
    const findSkill = readFileSync(join(pluginRoot, "skills", "jieli-find", "SKILL.md"), "utf8");
    const readSkill = readFileSync(join(pluginRoot, "skills", "jieli-read", "SKILL.md"), "utf8");
    assert.match(findSkill, /jieli_helper\.mjs find/);
    assert.match(readSkill, /jieli_helper\.mjs read/);
  } finally {
    await close(server);
  }
});
