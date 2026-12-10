import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import * as runtime from "../scripts/jieli_node.mjs";
import {
  close,
  createMockJieliServer,
  listen,
  makeTempDir,
  runNode,
  withEnv,
  writeJsonl,
} from "../../test_helpers/runtime.mjs";

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repoRoot = dirname(dirname(pluginRoot));

function pluginBinFiles() {
  const binDir = join(pluginRoot, "bin");
  return existsSync(binDir) ? readdirSync(binDir) : [];
}

test("runtime entrypoints do not invoke Python", () => {
  const files = [
    "hooks/hooks.json",
    ...pluginBinFiles().map((name) => `bin/${name}`),
  ];

  for (const file of files) {
    const content = readFileSync(join(pluginRoot, file), "utf8");
    assert.doesNotMatch(content, /\bpython(?:3)?\b|\bpy -3\b/, file);
  }
  assert.doesNotMatch(readFileSync(join(pluginRoot, "scripts", "jieli_node.mjs"), "utf8"), /AbortSignal\.timeout/);
});

test("helper command runtime contract is stable across OS shells", async () => {
  const tmp = makeTempDir();
  await withEnv({ HOME: tmp, JIELI_API_KEY: undefined, JIELI_BASE_URL: undefined, CLAUDE_PLUGIN_OPTION_API_KEY: "jieli_test", CLAUDE_PLUGIN_OPTION_BASE_URL: "https://jieli.example.test/" }, async () => {
    const readCommand = runtime.createCommandRuntime("read-thread", ["T-1", "--format=json", "--max-chars", "200"]);
    assert.equal(readCommand.name, "read-thread");
    assert.equal(readCommand.baseUrl, "https://jieli.example.test");
    assert.equal(readCommand.apiKey, "jieli_test");
    assert.deepEqual(readCommand.opts._, ["T-1"]);
    assert.equal(readCommand.opts.format, "json");
    assert.equal(readCommand.opts.maxChars, "200");

    const findCommand = runtime.createCommandRuntime("find-threads", ["windows paths", "--repo", "jieli/app"]);
    assert.equal(findCommand.name, "find-threads");
    assert.equal(findCommand.baseUrl, "https://jieli.example.test");
    assert.equal(findCommand.apiKey, "jieli_test");
    assert.deepEqual(findCommand.opts._, ["windows paths"]);
    assert.equal(findCommand.opts.repo, "jieli/app");

    const contextB64 = Buffer.from(JSON.stringify({ session_id: "cc-1", transcript_path: "/tmp/session.jsonl", cwd: "/repo" }), "utf8").toString("base64");
    const handoffCommand = runtime.createCommandRuntime("handoff-info", ["--context-b64", contextB64]);
    assert.equal(handoffCommand.name, "handoff-info");
    assert.equal(handoffCommand.baseUrl, "https://jieli.example.test");
    assert.equal(handoffCommand.apiKey, "");
    assert.equal(handoffCommand.handoffContextB64, contextB64);
  });
});

test("shell hook contract normalizes macOS and Windows command inputs", () => {
  const claudeMac = runtime.normalizeShellHook({ session_id: "cc-mac", transcript_path: "/tmp/a.jsonl", cwd: "/repo", tool_name: "Bash", tool_input: { command: "git status" } });
  assert.equal(claudeMac.commandKey, "command");
  assert.equal(claudeMac.command, "git status");
  assert.deepEqual(runtime.buildUpdatedHookInput(claudeMac, "node helper"), { command: "node helper" });

  const claudeWindows = runtime.normalizeShellHook({ session_id: "cc-win", session_path: "C:\\Users\\Administrator\\.claude\\projects\\session.jsonl", cwd: "C:\\repo", tool_name: "Bash", tool_input: { command: "git status" } });
  assert.equal(claudeWindows.commandKey, "command");
  assert.equal(claudeWindows.command, "git status");
  assert.equal(claudeWindows.transcriptPath, "C:\\Users\\Administrator\\.claude\\projects\\session.jsonl");
});

test("redaction covers API keys, database credentials, vendor tokens, URLs, JSON keys, and invisible tag chars", () => {
  const fakeJieliKey = "jieli_uTN9dHsMCoOgMPBLRnQq_1JkfimaKU2ZfP";
  const text = [
    "standalone key sk-ant-abcdefghijklmnopqrstuvwxyz123456",
    'REDIS_PASSWORD="redis-secret"',
    "REDISCLI_AUTH=redis-cli-secret",
    "password = spaced-secret",
    "OPENAI_API_KEY = pk-secret",
    "redis-cli -a redis-flag-secret ping",
    "redis-cli --pass redis-pass-secret ping",
    "redis-server --requirepass redis-server-secret",
    "redis://:redis-url-secret@localhost:6379/0",
    "mongodb://user:mongo-secret@localhost:27017/db",
    "postgresql://user:pg-secret@localhost:5432/db",
    "mysql://user:mysql-secret@localhost:3306/db",
    "https://user:pass@example.com/path?access_token=abc&ok=1#frag",
    "wss://default:pk_xxx@example.com/actors/gateway?rvt-token=secret&sessionid=sid",
    "connect https://user:secret@example.com:notaport/path?token=query-secret",
    "github_pat_" + "a".repeat(22) + "_" + "b".repeat(59),
    "gho_" + "a".repeat(36),
    "ghu_" + "b".repeat(36),
    "ghr_" + "c".repeat(76),
    "glpat-" + "d".repeat(20),
    "hf_" + "e".repeat(20),
    "AIza" + "f".repeat(35),
    "xoxb-" + "1".repeat(12),
    "https://hooks.slack.com/services/T000/B000/" + "g".repeat(24),
    "sk_live_" + "h".repeat(20),
    "pypi-" + "i".repeat(20),
    "lin_api_" + "j".repeat(20),
    "ASIA" + "K".repeat(16),
    "AGE-SECRET-KEY-1" + "L".repeat(20),
    "eyJ" + "a".repeat(12) + ".eyJ" + "b".repeat(12) + "." + "c".repeat(12),
    fakeJieliKey,
  ].join("\n");

  const redacted = runtime.redactText(`${text}\nsk-\u{E0000}ant-secret-value`);

  for (const secret of [
    "sk-ant-abcdefghijklmnopqrstuvwxyz123456",
    "redis-secret",
    "redis-cli-secret",
    "spaced-secret",
    "pk-secret",
    "redis-flag-secret",
    "redis-pass-secret",
    "redis-server-secret",
    "redis-url-secret",
    "mongo-secret",
    "pg-secret",
    "mysql-secret",
    "user:pass",
    "user:secret",
    "query-secret",
    "pk_xxx",
    "#frag",
    fakeJieliKey,
  ]) {
    assert.doesNotMatch(redacted, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), secret);
  }
  for (const marker of [
    "[REDACTED:openai-api-key]",
    "[REDACTED:redis-password]",
    "[REDACTED:rediscli-auth]",
    "[REDACTED:redis-cli-password]",
    "[REDACTED:url-userinfo]@example.com:notaport",
    "token=[REDACTED:url-query-token]",
    "[REDACTED:github-token]",
    "[REDACTED:gitlab-token]",
    "[REDACTED:huggingface-token]",
    "[REDACTED:google-api-key]",
    "[REDACTED:slack-token]",
    "[REDACTED:slack-webhook]",
    "[REDACTED:stripe-secret-key]",
    "[REDACTED:pypi-token]",
    "[REDACTED:linear-token]",
    "[REDACTED:aws-access-key]",
    "[REDACTED:age-secret-key]",
    "[REDACTED:jwt-token]",
    "[REDACTED:jieli-api-key]",
  ]) {
    assert.match(redacted, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), marker);
  }

  const json = runtime.redactJson({
    config: { password: "plain-secret", redis_url: "redis://:redis-secret@localhost:6379/0", nested: [{ wsToken: "ws-secret" }] },
    image: { type: "base64", data: "sk-ant-not-redacted-in-image-data" },
    inline: { isImage: true, content: "sk-ant-image-content", url: "https://x.test/?token=url-secret" },
  });
  assert.equal(json.config.password, "[REDACTED:password]");
  assert.equal(json.config.redis_url, "[REDACTED:redis-url]");
  assert.equal(json.config.nested[0].wsToken, "[REDACTED:wstoken]");
  assert.equal(json.image.data, "sk-ant-not-redacted-in-image-data");
  assert.equal(json.inline.content, "sk-ant-image-content");
  assert.equal(json.inline.url, "https://x.test/?token=[REDACTED:url-query-token]");

  for (const path of [".env", ".env.local", "env.production", "foo.secret", "foo.credentials", ".envrc", "nested/.env"]) {
    assert.equal(runtime.isSecretFilePath(path), true, path);
  }
  for (const path of [".env.example", ".env.sample", "README.md", "env.example"]) {
    assert.equal(runtime.isSecretFilePath(path), false, path);
  }
});

test("builds Claude payload from JSONL while redacting secrets and preserving tool result metadata", async () => {
  const tmp = makeTempDir();
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    { type: "queue-operation", sessionId: "cc-1" },
    {
      type: "user",
      uuid: "u-1",
      sessionId: "cc-1",
      cwd: "/Users/alice/work/jieli",
      gitBranch: "plugin/sync",
      timestamp: "2026-06-06T09:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "use ANTHROPIC_API_KEY=sk-ant-secret-value" }] },
    },
    {
      type: "assistant",
      uuid: "a-1",
      sessionId: "cc-1",
      timestamp: "2026-06-06T09:00:03.000Z",
      message: {
        role: "assistant",
        model: "claude-opus-4-1",
        usage: { totalInputTokens: 25, maxInputTokens: 100 },
        content: [{ type: "text", text: "done with Authorization: Bearer abc.def.ghi" }],
      },
    },
    {
      type: "assistant",
      uuid: "tool-use-1",
      sessionId: "cc-1",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "npm test" } }] },
    },
    {
      type: "user",
      uuid: "tool-result-1",
      sessionId: "cc-1",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "Authorization: Bearer tool.secret", is_error: true }] },
    },
  ]);

  const payload = await runtime.buildPayloadFromHook(
    { session_id: "cc-1", transcript_path: transcript, cwd: "/Users/alice/work/jieli" },
    "https://jieli.example.test",
  );

  assert.equal(payload.provider, "claude_code");
  assert.equal(payload.repo, "");
  assert.equal(payload.repo_url, "");
  assert.equal(payload.branch, "plugin/sync");
  assert.equal(payload.source_url, "https://jieli.example.test/threads/T-cc-1");
  assert.equal(payload.thread.id, "T-cc-1");
  assert.equal(payload.thread.model, "claude-opus-4-1");
  assert.deepEqual(payload.thread.messages.map((message) => message.role), ["user", "assistant", "assistant", "tool"]);
  assert.deepEqual(payload.thread.messages[1].usage, { totalInputTokens: 25, maxInputTokens: 100 });
  const toolResult = payload.thread.messages[3].content[0];
  assert.equal(toolResult.content, "");
  assert.equal(toolResult.tool_use_id, "tool-1");
  assert.equal(toolResult.run.status, "error");
  assert.equal(toolResult.run.result.output, "Authorization: Bearer [REDACTED:authorization-bearer]");
  const raw = JSON.stringify(payload);
  assert.match(raw, /\[REDACTED:/);
  assert.doesNotMatch(raw, /sk-ant-secret-value|abc\.def\.ghi|tool\.secret/);
});

test("removes Claude Task tools, results, and notifications while preserving other content", async () => {
  const tmp = makeTempDir();
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    {
      type: "assistant",
      uuid: "mixed-tools",
      sessionId: "cc-task-filter",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "keep this explanation" },
          { type: "tool_use", id: "task-output-1", name: "TaskOutput", input: { task_id: "a999985af67d0d7a2", block: true, timeout: 60000 } },
          { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "git status" } },
        ],
      },
    },
    {
      type: "user",
      uuid: "mixed-results",
      sessionId: "cc-task-filter",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "task-output-1", content: "<status>running</status><output>internal transcript</output>" },
          { type: "tool_result", tool_use_id: "bash-1", content: "clean" },
        ],
      },
    },
    {
      type: "user",
      uuid: "task-notification",
      sessionId: "cc-task-filter",
      message: {
        role: "user",
        content: [{ type: "text", text: "<task-notification><task-id>a999985af67d0d7a2</task-id><status>completed</status></task-notification>" }],
      },
    },
  ]);

  const payload = await runtime.buildPayloadFromHook(
    { session_id: "cc-task-filter", transcript_path: transcript },
    "https://jieli.example.test",
  );

  assert.deepEqual(payload.thread.messages, [
    {
      role: "assistant",
      message_id: "mixed-tools",
      content: [
        { type: "text", text: "keep this explanation" },
        { type: "tool_use", id: "bash-1", name: "Bash", input: { command: "git status" } },
      ],
    },
    {
      role: "tool",
      message_id: "mixed-results",
      content: [
        { type: "tool_result", tool_use_id: "bash-1", content: "", run: { status: "completed", result: { output: "clean" } } },
      ],
    },
  ]);
});

test("renders Claude Monitor events as tool calls instead of user messages", async () => {
  const tmp = makeTempDir();
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    {
      type: "user",
      uuid: "monitor-event-message",
      sessionId: "cc-monitor-event",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              "<task-notification>",
              "<task-id>bkznk3322</task-id>",
              '<summary>Monitor event: "22指标逐个派发进度"</summary>',
              "<event>[dispatch] [14/22] A股PE估值吸引力 DONE state=SUCCESS elapsed=62.5s\n[dispatch] [15/22] 南向持股水平 started</event>",
              "</task-notification>",
            ].join("\n"),
          },
        ],
      },
    },
  ]);

  const payload = await runtime.buildPayloadFromHook(
    { session_id: "cc-monitor-event", transcript_path: transcript },
    "https://jieli.example.test",
  );

  assert.deepEqual(payload.thread.messages, [
    {
      role: "assistant",
      message_id: "monitor-event-message",
      content: [
        {
          type: "tool_use",
          id: "monitor-event-monitor-event-message",
          name: "Monitor",
          input: {
            task_id: "bkznk3322",
            summary: 'Monitor event: "22指标逐个派发进度"',
            event: "[dispatch] [14/22] A股PE估值吸引力 DONE state=SUCCESS elapsed=62.5s\n[dispatch] [15/22] 南向持股水平 started",
          },
        },
      ],
    },
  ]);
});

test("uses Claude Code ai-title when it updates after thread creation", async () => {
  const tmp = makeTempDir();
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    {
      type: "user",
      uuid: "u-title",
      sessionId: "8e8c700c-8d86-4926-adf0-904d0bd98b23",
      cwd: "/Users/alice/work/sub2api",
      message: { role: "user", content: "怎样把amp固定在 0.0.1781732974-ge41365 这个版本？" },
    },
    {
      type: "ai-title",
      sessionId: "8e8c700c-8d86-4926-adf0-904d0bd98b23",
      aiTitle: "固定 amp 到指定版本",
    },
  ]);

  const payload = await runtime.buildPayloadFromHook(
    { session_id: "8e8c700c-8d86-4926-adf0-904d0bd98b23", transcript_path: transcript },
    "https://jieli.example.test",
  );

  assert.equal(payload.thread.title, "固定 amp 到指定版本");
  assert.equal(payload.thread.messages[0].content, "怎样把amp固定在 0.0.1781732974-ge41365 这个版本？");
});

test("builds repo metadata from git remote without inferring repo from local folders", async () => {
  const tmp = makeTempDir();
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["remote", "add", "origin", "git@home.pika12.com:guoyb/jieli.git"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["remote", "add", "github", "git@github.com:jieliapp/Jieli.git"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["config", "branch.plugin/sync.remote", "github"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["config", "branch.plugin/sync.merge", "refs/heads/main"], { cwd: repo, stdio: "ignore" });
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    { type: "user", uuid: "u-remote", sessionId: "cc-remote", cwd: repo, gitBranch: "plugin/sync", message: { role: "user", content: "sync this repo" } },
  ]);

  const payload = await runtime.buildPayloadFromHook({ session_id: "cc-remote", transcript_path: transcript }, "https://jieli.example.test");
  assert.equal(payload.repo, "");
  assert.equal(payload.repo_url, "https://github.com/jieliapp/Jieli");

  const local = join(tmp, "github", "plugins");
  mkdirSync(local, { recursive: true });
  const localTranscript = join(tmp, "local.jsonl");
  writeJsonl(localTranscript, [
    { type: "user", uuid: "u-local", sessionId: "cc-local", cwd: local, gitBranch: "plugin/sync", message: { role: "user", content: "sync local folder" } },
  ]);
  const localPayload = await runtime.buildPayloadFromHook({ session_id: "cc-local", transcript_path: localTranscript }, "https://jieli.example.test");
  assert.equal(localPayload.repo, "");
  assert.equal(localPayload.repo_url, "");
  assert.equal("summaryStats" in localPayload.thread, false);
});

test("adds Claude summaryStats from Git tree diff when shell-created files are not in transcript", async () => {
  const home = makeTempDir();
  const repo = join(home, "repo");
  mkdirSync(repo);
  spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
  spawnSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });

  const transcript = join(home, "session.jsonl");
  writeJsonl(transcript, [
    { type: "user", uuid: "u-summary", sessionId: "cc-summary", cwd: repo, gitBranch: "main", message: { role: "user", content: "generate files" } },
  ]);

  await withEnv({ HOME: home }, async () => {
    runtime.captureSummaryStatsBaseline({
      provider: "claude_code",
      threadId: "T-cc-summary",
      sessionId: "cc-summary",
      cwd: repo,
      trigger: "sessionstart",
    });
    writeFileSync(join(repo, "generated-a.txt"), "one\ntwo\n", "utf8");
    writeFileSync(join(repo, "generated-b.txt"), "three\n", "utf8");

    const statusBefore = spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).stdout;
    const payload = await runtime.buildPayloadFromHook({ session_id: "cc-summary", transcript_path: transcript, cwd: repo }, "https://jieli.example.test");
    const statusAfter = spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).stdout;

    assert.equal(statusAfter, statusBefore);
    assert.deepEqual(payload.thread.summaryStats.diffStats, { added: 3, deleted: 0, changed: 0 });
    assert.equal(payload.thread.summaryStats.filesChanged, 2);
    assert.equal(payload.thread.summaryStats.messageCount, 1);
    assert.equal(payload.thread.summaryStats.source, "git_tree_diff");
    assert.equal(payload.thread.summaryStats.complete, true);
    assert.equal(payload.thread.summaryStats.repoCount, 1);
    assert.match(payload.thread.summaryStats.baseTree, /^[0-9a-f]{40}$/);
    assert.match(payload.thread.summaryStats.currentTree, /^[0-9a-f]{40}$/);
    assert.doesNotMatch(JSON.stringify(payload.thread.summaryStats), /generated-a|generated-b|jieli-node-test/);

    spawnSync("git", ["add", "generated-a.txt", "generated-b.txt"], { cwd: repo, stdio: "ignore" });
    spawnSync("git", ["commit", "-m", "generated"], { cwd: repo, stdio: "ignore" });
    assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" }).stdout, "");
    const cleanPayload = await runtime.buildPayloadFromHook({ session_id: "cc-summary", transcript_path: transcript, cwd: repo }, "https://jieli.example.test");
    assert.deepEqual(cleanPayload.thread.summaryStats.diffStats, { added: 3, deleted: 0, changed: 0 });
    assert.equal(cleanPayload.thread.summaryStats.filesChanged, 2);
  });
});

test("aggregates Claude summaryStats for workspace parents without uploading repo paths", async () => {
  const home = makeTempDir();
  const workspace = join(home, "workspace");
  const repoA = join(workspace, "a");
  const repoB = join(workspace, "b");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  for (const repo of [repoA, repoB]) {
    spawnSync("git", ["init"], { cwd: repo, stdio: "ignore" });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
    spawnSync("git", ["config", "user.name", "Test User"], { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
    spawnSync("git", ["add", "README.md"], { cwd: repo, stdio: "ignore" });
    spawnSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
  }
  const transcript = join(home, "session.jsonl");
  writeJsonl(transcript, [
    { type: "user", uuid: "u-multi", sessionId: "cc-multi", cwd: workspace, gitBranch: "main", message: { role: "user", content: "generate across repos" } },
  ]);

  await withEnv({ HOME: home }, async () => {
    runtime.captureSummaryStatsBaseline({
      provider: "claude_code",
      threadId: "T-cc-multi",
      sessionId: "cc-multi",
      cwd: workspace,
      trigger: "sessionstart",
    });
    writeFileSync(join(repoA, "a.txt"), "one\n", "utf8");
    writeFileSync(join(repoB, "b.txt"), "two\nthree\n", "utf8");
    const payload = await runtime.buildPayloadFromHook({ session_id: "cc-multi", transcript_path: transcript, cwd: workspace }, "https://jieli.example.test");

    assert.deepEqual(payload.thread.summaryStats.diffStats, { added: 3, deleted: 0, changed: 0 });
    assert.equal(payload.thread.summaryStats.filesChanged, 2);
    assert.equal(payload.thread.summaryStats.repoCount, 2);
    assert.equal(payload.thread.summaryStats.completeRepoCount, 2);
    assert.match(payload.thread.summaryStats.baseTreeDigest, /^sha256:[0-9a-f]{64}$/);
    assert.match(payload.thread.summaryStats.currentTreeDigest, /^sha256:[0-9a-f]{64}$/);
    assert.equal("baseTree" in payload.thread.summaryStats, false);
    assert.doesNotMatch(JSON.stringify(payload.thread.summaryStats), /workspace|a\.txt|b\.txt|jieli-node-test/);
  });
});

test("normalizes Claude images and attachment cache behavior", async () => {
  const tmp = makeTempDir();
  const imagePath = join(tmp, "1.png");
  writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    {
      type: "user",
      uuid: "u-image",
      sessionId: "cc-image",
      message: { role: "user", content: [{ type: "text", text: `ok\n[Image: source: ${imagePath}]\n这是什么 logo?` }] },
    },
  ]);

  const uploaded = [];
  const payload = await runtime.buildPayloadFromHook(
    { session_id: "cc-image", transcript_path: transcript, cwd: "/Users/alice/work/jieli" },
    "https://jieli.example.test",
    async (path) => {
      uploaded.push(path);
      return "https://jieli.example.test/attachments/img.png";
    },
  );
  assert.deepEqual(uploaded, [imagePath]);
  assert.deepEqual(payload.thread.messages[0].content, [
    { type: "text", text: "ok" },
    { type: "image", source: { url: "https://jieli.example.test/attachments/img.png", type: "image/png" } },
    { type: "text", text: "这是什么 logo?" },
  ]);

  await withEnv({ HOME: tmp }, async () => {
    const calls = [];
    const first = await runtime.uploadAttachmentCached(imagePath, "https://jieli.example.test/", "secret", async (path) => {
      calls.push(path);
      return "https://jieli.example.test/attachments/cached.png";
    });
    const second = await runtime.uploadAttachmentCached(imagePath, "https://jieli.example.test/", "secret", async (path) => {
      calls.push(path);
      return "unused";
    });
    assert.equal(first, "https://jieli.example.test/attachments/cached.png");
    assert.equal(second, "https://jieli.example.test/attachments/cached.png");
    assert.deepEqual(calls, [imagePath]);

    const failingCalls = [];
    const failingUpload = async (path) => {
      failingCalls.push(path);
      throw new Error("backend is down");
    };
    const otherImage = join(tmp, "2.png");
    writeFileSync(otherImage, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    await assert.rejects(() => runtime.uploadAttachmentCached(otherImage, "https://jieli.example.test/", "secret", failingUpload), /backend is down/);
    await assert.rejects(() => runtime.uploadAttachmentCached(otherImage, "https://jieli.example.test/", "secret", failingUpload), /backend is down/);
    assert.deepEqual(failingCalls, [otherImage, otherImage]);
  });
});

test("keeps the existing image label when the uploader fails instead of inserting a placeholder", async () => {
  const tmp = makeTempDir();
  const imagePath = join(tmp, "1.png");
  writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    {
      type: "user",
      uuid: "u-image-fallback",
      sessionId: "cc-image-fallback",
      message: { role: "user", content: [{ type: "text", text: "我测试下图片：\n\n[Image #1]\n你看到了什么" }, { type: "image", source: imagePath }] },
    },
  ]);

  const payload = await runtime.buildPayloadFromHook(
    { session_id: "cc-image-fallback", transcript_path: transcript, cwd: "/Users/alice/work/jieli" },
    "https://jieli.example.test",
    async () => {
      throw new Error("backend is down");
    },
  );

  assert.equal(payload.thread.messages.length, 1);
  assert.equal(payload.thread.messages[0].content, "我测试下图片：\n\n[Image #1]\n你看到了什么");
  assert.doesNotMatch(JSON.stringify(payload), /\[Image unavailable\]/);
});

test("handles Claude model aliases, local command noise, loaded skills, and split assistant messages", async () => {
  const tmp = makeTempDir();
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    { type: "user", uuid: "u-caveat", sessionId: "skill-session", message: { role: "user", content: "<local-command-caveat>Caveat</local-command-caveat>" } },
    { type: "user", uuid: "u-command", sessionId: "skill-session", message: { role: "user", content: "<command-message>caveman</command-message>\n<command-name>/caveman</command-name>" } },
    {
      type: "user",
      uuid: "u-skill-body",
      sessionId: "skill-session",
      message: { role: "user", content: [{ type: "text", text: "Base directory for this skill: /Users/alice/.claude/skills/caveman\n\nSkill body." }] },
    },
    {
      type: "assistant",
      uuid: "a-thinking",
      sessionId: "skill-session",
      message: { id: "resp-1", role: "assistant", model: "gpt-5.4-mini-2026-03-17", content: [{ type: "thinking", thinking: "Switching style.", signature: "large-signature" }] },
    },
    {
      type: "assistant",
      uuid: "a-text",
      sessionId: "skill-session",
      message: { id: "resp-1", role: "assistant", model: "gpt-5.4-mini-2026-03-17", content: [{ type: "text", text: "好。已切 **caveman**。后面都短说。" }] },
    },
  ]);

  const payload = await withEnv({ ANTHROPIC_DEFAULT_HAIKU_MODEL: "gpt-5.4-mini" }, () =>
    runtime.buildPayloadFromHook({ session_id: "skill-session", transcript_path: transcript, cwd: "/Users/alice/work/jieli" }, "https://jieli.example.test"),
  );
  assert.equal(payload.thread.model, "gpt-5.4-mini");
  assert.equal(payload.thread.resolved_model, "gpt-5.4-mini-2026-03-17");
  assert.deepEqual(payload.thread.messages.map((message) => message.role), ["user", "assistant"]);
  assert.equal(payload.thread.messages[0].content, "/caveman");
  assert.deepEqual(payload.thread.messages[1].content, [
    { type: "thinking", thinking: "Switching style." },
    { type: "text", text: "好。已切 **caveman**。后面都短说。" },
  ]);
  const raw = JSON.stringify(payload);
  assert.doesNotMatch(raw, /Base directory|large-signature|<local-command-caveat>/);
});

test("excludes injected Claude user metadata while preserving human prompts, tool results, and compaction", async () => {
  const reminder = "Skill /git-commit is already loaded above; instructions unchanged.";
  for (const content of [reminder, [{ type: "text", text: reminder }]]) {
    const tmp = makeTempDir();
    const transcript = join(tmp, "session.jsonl");
    writeJsonl(transcript, [
      { type: "user", uuid: "u-request", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content: "稍微修改一下，再次提交，测试用。" } },
      { type: "assistant", uuid: "a-skill", message: { role: "assistant", content: [{ type: "tool_use", id: "call-skill", name: "Skill", input: { skill: "git-commit" } }] } },
      { type: "user", uuid: "u-result", isMeta: true, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "call-skill", content: "Skill loaded." }] } },
      { type: "user", uuid: "u-reminder", isMeta: true, sourceToolUseID: "call-skill", message: { role: "user", content } },
      { type: "assistant", uuid: "a-edit", message: { role: "assistant", content: [{ type: "tool_use", id: "call-edit", name: "Edit", input: { file_path: "review-demo.js", old_string: "1", new_string: "2" } }] } },
      { type: "user", uuid: "u-quoted", origin: { kind: "human" }, promptSource: "typed", message: { role: "user", content } },
      { type: "user", uuid: "u-compact", isMeta: true, isCompactSummary: true, message: { role: "user", content: "This session is being continued. Context summary." } },
    ]);

    const payload = await withEnv({ HOME: tmp }, () => runtime.buildPayloadFromHook(
      { session_id: "cc-meta", transcript_path: transcript, cwd: tmp },
      "https://jieli.example.test",
      null,
      { includeSummaryStats: false },
    ));
    const messages = payload.thread.messages;
    assert.deepEqual(messages.filter((message) => message.role === "user").map((message) => message.message_id), ["u-request", "u-quoted"]);
    const editIndex = messages.findIndex((message) => message.message_id === "a-edit");
    assert.ok(editIndex > 0);
    assert.equal(messages.slice(0, editIndex).findLast((message) => message.role === "user").content, "稍微修改一下，再次提交，测试用。");
    assert.equal(messages.find((message) => message.message_id === "u-quoted").content, reminder);
    const toolResult = messages.find((message) => message.message_id === "u-result");
    assert.equal(toolResult.role, "tool");
    assert.equal(toolResult.content[0].tool_use_id, "call-skill");
    const compact = messages.find((message) => message.message_id === "u-compact");
    assert.equal(compact.role, "assistant");
    assert.equal(compact.content[0].name, "Compact");
  }
});

test("renders compaction summaries as tool calls and renders Claude bash transcript tags", async () => {
  const tmp = makeTempDir();
  const fakeKey = `jieli_${"a".repeat(30)}`;
  const prose = "我用 `!rm -rf x` 执行了：<bash-input>rm -rf x</bash-input><bash-stdout>(Bash completed with no output)</bash-stdout> 你看下";
  const unflaggedCompactSummary =
    "This session is being continued from a previous conversation that ran out of context. " +
    "The conversation is summarized below:\n\n" +
    "Current progress:\n\n" +
    "- Repo: `/Users/alice/work/jieli`.\n" +
    "- This Claude compacted implementation detail should not be uploaded.\n".repeat(20);
  const transcript = join(tmp, "session.jsonl");
  writeJsonl(transcript, [
    { type: "user", uuid: "u-real", sessionId: "cc-bash", cwd: "/Users/alice/work/jieli", message: { role: "user", content: "原始第一条消息" } },
    { type: "user", uuid: "u-compact", sessionId: "cc-bash", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "This session is being continued. " + "x".repeat(5000) } },
    { type: "user", uuid: "u-compact-text", sessionId: "cc-bash", message: { role: "user", content: unflaggedCompactSummary } },
    { type: "user", uuid: "u-bash-in", sessionId: "cc-bash", cwd: "/Users/alice/work/jieli", message: { role: "user", content: "<bash-input>echo $JIELI_API_KEY</bash-input>" } },
    { type: "user", uuid: "u-bash-out", sessionId: "cc-bash", message: { role: "user", content: `<bash-stdout>${fakeKey}</bash-stdout><bash-stderr></bash-stderr>` } },
    { type: "user", uuid: "u-rm", sessionId: "cc-bash", message: { role: "user", content: "<bash-input>rm -rf /tmp/x</bash-input><bash-stdout>(Bash completed with no output)</bash-stdout><bash-stderr></bash-stderr>" } },
    { type: "user", uuid: "u-prose", sessionId: "cc-bash", cwd: "/Users/alice/work/jieli", message: { role: "user", content: prose } },
  ]);

  const payload = await runtime.buildPayloadFromHook({ session_id: "cc-bash", transcript_path: transcript }, "https://jieli.example.test");
  assert.equal(payload.thread.title, "原始第一条消息");
  assert.deepEqual(payload.thread.messages[1], {
    role: "assistant",
    message_id: "u-compact",
    content: [
      {
        type: "tool_use",
        id: "compact-u-compact",
        name: "Compact",
        input: { summary: "[Context automatically compacted]" },
      },
    ],
  });
  assert.deepEqual(payload.thread.messages[2], {
    role: "assistant",
    message_id: "u-compact-text",
    content: [
      {
        type: "tool_use",
        id: "compact-u-compact-text",
        name: "Compact",
        input: { summary: "[Context automatically compacted]" },
      },
    ],
  });
  assert.equal(runtime.COMPACTION_PLACEHOLDER, "[Context automatically compacted]");
  assert.equal(payload.thread.messages[3].content, "```console\n$ echo $JIELI_API_KEY\n[REDACTED:jieli-api-key]\n```");
  assert.equal(payload.thread.messages[4].content, "```console\n$ rm -rf /tmp/x\n# (no output)\n```");
  assert.equal(payload.thread.messages[5].content, prose);
  const raw = JSON.stringify(payload);
  assert.doesNotMatch(raw, new RegExp(fakeKey));
  assert.doesNotMatch(raw, /x{5000}/);
  assert.doesNotMatch(raw, /Claude compacted implementation detail/);
});

test("configuration, upload, lock, and transcript flush helpers match hook behavior", async () => {
  const tmp = makeTempDir();
  await withEnv({ HOME: tmp, JIELI_API_KEY: undefined, CLAUDE_PLUGIN_OPTION_API_KEY: "plugin-key", JIELI_BASE_URL: undefined }, async () => {
    assert.deepEqual(runtime.missingConfigVars(), []);
    assert.equal(runtime.requiredEnv("JIELI_API_KEY", "CLAUDE_PLUGIN_OPTION_API_KEY"), "plugin-key");
    assert.equal(runtime.optionalEnv("JIELI_BASE_URL", "CLAUDE_PLUGIN_OPTION_BASE_URL"), "");
  });

  await withEnv({ HOME: tmp, JIELI_API_KEY: undefined, CLAUDE_PLUGIN_OPTION_API_KEY: undefined }, async () => {
    const response = runtime.buildMissingConfigHookResponse("stop", runtime.missingConfigVars());
    assert.equal(response.continue, true);
    assert.match(response.systemMessage, /create an API key/);
    assert.doesNotMatch(response.systemMessage, /self-hosted/);
    assert.deepEqual(runtime.buildMissingConfigHookResponse("userpromptsubmit", ["JIELI_API_KEY"]), {});
  });

  const settingsHome = makeTempDir();
  mkdirSync(join(settingsHome, ".config", "jieli"), { recursive: true });
  writeFileSync(
    join(settingsHome, ".config", "jieli", "settings.json"),
    JSON.stringify({ api_key: "settings-key", base_url: "https://settings.example.test/" }),
    "utf8",
  );
  await withEnv({ HOME: settingsHome, JIELI_API_KEY: undefined, CLAUDE_PLUGIN_OPTION_API_KEY: undefined, JIELI_BASE_URL: undefined }, async () => {
    assert.deepEqual(runtime.missingConfigVars(), []);
    assert.equal(runtime.requiredEnv("JIELI_API_KEY", "CLAUDE_PLUGIN_OPTION_API_KEY"), "settings-key");
    assert.equal(runtime.optionalEnv("JIELI_BASE_URL", "CLAUDE_PLUGIN_OPTION_BASE_URL"), "https://settings.example.test");
  });
  const bomHome = makeTempDir();
  mkdirSync(join(bomHome, ".config", "jieli"), { recursive: true });
  writeFileSync(
    join(bomHome, ".config", "jieli", "settings.json"),
    `\uFEFF${JSON.stringify({ api_key: "bom-settings-key", base_url: "https://bom.example.test/" })}`,
    "utf8",
  );
  await withEnv({ HOME: bomHome, JIELI_API_KEY: undefined, CLAUDE_PLUGIN_OPTION_API_KEY: undefined, JIELI_BASE_URL: undefined }, async () => {
    assert.deepEqual(runtime.missingConfigVars(), []);
    assert.equal(runtime.requiredEnv("JIELI_API_KEY", "CLAUDE_PLUGIN_OPTION_API_KEY"), "bom-settings-key");
    assert.equal(runtime.optionalEnv("JIELI_BASE_URL", "CLAUDE_PLUGIN_OPTION_BASE_URL"), "https://bom.example.test");
  });
  const malformedHome = makeTempDir();
  mkdirSync(join(malformedHome, ".config", "jieli"), { recursive: true });
  writeFileSync(join(malformedHome, ".config", "jieli", "settings.json"), '{"api_key":', "utf8");
  await withEnv({ HOME: malformedHome, JIELI_API_KEY: undefined, CLAUDE_PLUGIN_OPTION_API_KEY: undefined }, async () => {
    assert.throws(
      () => runtime.requiredEnv("JIELI_API_KEY", "CLAUDE_PLUGIN_OPTION_API_KEY"),
      (error) => {
        assert.match(error.message, /JIELI_API_KEY/);
        assert.match(error.message, /failed to parse ~\/\.config\/jieli\/settings\.json/);
        assert.doesNotMatch(error.message, /api_key/);
        return true;
      },
    );
  });
  await withEnv({ HOME: settingsHome, JIELI_API_KEY: "env-key", JIELI_BASE_URL: "https://env.example.test/" }, async () => {
    assert.equal(runtime.requiredEnv("JIELI_API_KEY", "CLAUDE_PLUGIN_OPTION_API_KEY"), "env-key");
    assert.equal(runtime.optionalEnv("JIELI_BASE_URL", "CLAUDE_PLUGIN_OPTION_BASE_URL"), "https://env.example.test/");
  });

  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  state.baseUrl = baseUrl;
  try {
    await runtime.uploadPayload({ provider: "claude_code" }, baseUrl, "secret");
    assert.equal(state.uploads[0].path, "/plugin/threads/upload");
  } finally {
    await close(server);
  }

  const bad = createMockJieliServer({ uploadStatus: 400, uploadResponse: { error: "unsupported provider", api_key: "jieli_" + "a".repeat(30) } });
  const badBase = await listen(bad.server);
  try {
    await assert.rejects(() => runtime.uploadPayload({ provider: "claude_code" }, badBase, "secret"), /unsupported provider/);
    await assert.rejects(() => runtime.uploadPayload({ provider: "claude_code" }, badBase, "secret"), (error) => {
      assert.doesNotMatch(error.message, /jieli_a{30}/);
      assert.match(error.message, /\[REDACTED:jieli-api-key\]/);
      return true;
    });
  } finally {
    await close(bad.server);
  }

  await withEnv({ HOME: tmp }, async () => {
    const lockA = runtime.acquireSyncLock("sess-A");
    assert.equal(lockA.acquired, true);
    const lockB = runtime.acquireSyncLock("sess-B");
    assert.equal(lockB.acquired, true);
    const lockA2 = runtime.acquireSyncLock("sess-A");
    assert.equal(lockA2.acquired, false);
    runtime.releaseSyncLock(lockB);
    runtime.releaseSyncLock(lockA);
  });

  const flushPath = join(tmp, "flush.jsonl");
  writeFileSync(flushPath, "first\n", "utf8");
  setTimeout(() => writeFileSync(flushPath, "first\nsecond\n", "utf8"), 10);
  await runtime.waitForTranscriptFlush(flushPath);
  assert.equal(readFileSync(flushPath, "utf8"), "first\nsecond\n");
});

test("sync CLI reports missing config and skips missing transcripts without failing", async () => {
  const home = makeTempDir();
  const missingConfig = spawnSync("node", [join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "stop", "--jieli-hook"], {
    encoding: "utf8",
    env: { HOME: home, PATH: process.env.PATH },
  });
  assert.equal(missingConfig.status, 0);
  assert.match(missingConfig.stdout, /Jieli Claude Code Sync is not configured/);

  const transcriptHome = makeTempDir();
  const missingTranscript = await runNode([join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "sessionstart", "--jieli-hook"], {
    input: JSON.stringify({ transcript_path: join(transcriptHome, "projects", "missing.jsonl"), session_id: "cc-not-flushed", cwd: "/Users/alice/work/jieli" }),
    env: { HOME: transcriptHome, PATH: process.env.PATH, JIELI_API_KEY: "secret" },
  });
  assert.equal(missingTranscript.status, 0);
  assert.throws(() => statSync(join(transcriptHome, ".jieli", "hooks.log")));
});

test("sync CLI reports message quota exceeded only once per session on stop", async () => {
  const home = makeTempDir();
  const transcript = join(home, "projects", "quota-session.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeJsonl(transcript, [
    { type: "user", uuid: "u-quota", sessionId: "cc-quota", cwd: "/Users/alice/work/jieli", gitBranch: "main", message: { role: "user", content: "sync me" } },
    { type: "assistant", uuid: "a-quota", sessionId: "cc-quota", cwd: "/Users/alice/work/jieli", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } },
  ]);
  const { server } = createMockJieliServer({ uploadStatus: 409, uploadResponse: { success: false, message: "message quota exceeded", data: null } });
  const baseUrl = await listen(server);
  const env = { HOME: home, PATH: process.env.PATH, JIELI_API_KEY: "secret", JIELI_BASE_URL: baseUrl };
  try {
    const sessionStart = await runNode([join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "sessionstart", "--jieli-hook"], {
      input: JSON.stringify({ transcript_path: transcript, session_id: "cc-quota", cwd: "/Users/alice/work/jieli" }),
      env,
    });
    assert.equal(sessionStart.status, 0);
    assert.equal(sessionStart.stdout, "");

    const firstStop = await runNode([join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "stop", "--jieli-hook"], {
      input: JSON.stringify({ transcript_path: transcript, session_id: "cc-quota", cwd: "/Users/alice/work/jieli" }),
      env,
    });
    assert.equal(firstStop.status, 0);
    assert.match(JSON.parse(firstStop.stdout).systemMessage, /message quota exceeded/);

    const secondStop = await runNode([join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "stop", "--jieli-hook"], {
      input: JSON.stringify({ transcript_path: transcript, session_id: "cc-quota", cwd: "/Users/alice/work/jieli" }),
      env,
    });
    assert.equal(secondStop.status, 0);
    assert.equal(secondStop.stdout, "");
  } finally {
    await close(server);
  }
});

test("pretool hook uploads a Claude session that sessionstart saw before transcript flush", async () => {
  const home = makeTempDir();
  const transcript = join(home, "projects", "late-session.jsonl");
  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  try {
    const sessionStart = await runNode([join(pluginRoot, "scripts", "sync.mjs"), "--trigger", "sessionstart", "--jieli-hook"], {
      input: JSON.stringify({ transcript_path: transcript, session_id: "cc-late", cwd: "/Users/alice/work/jieli" }),
      env: { HOME: home, PATH: process.env.PATH, JIELI_API_KEY: "secret", JIELI_BASE_URL: baseUrl },
    });
    assert.equal(sessionStart.status, 0);
    assert.equal(state.uploads.length, 0);

    mkdirSync(dirname(transcript), { recursive: true });
    writeJsonl(transcript, [
      { type: "user", uuid: "u-late", sessionId: "cc-late", cwd: "/Users/alice/work/jieli", gitBranch: "main", message: { role: "user", content: "sync after flush" } },
      { type: "assistant", uuid: "a-late", sessionId: "cc-late", cwd: "/Users/alice/work/jieli", message: { role: "assistant", content: [{ type: "text", text: "synced" }] } },
    ]);

    const pretool = await runNode([join(pluginRoot, "scripts", "commit_trailer.mjs"), "--jieli-hook"], {
      input: JSON.stringify({ transcript_path: transcript, session_id: "cc-late", cwd: "/Users/alice/work/jieli", tool_name: "Bash", tool_input: { command: "echo hi" } }),
      env: { HOME: home, PATH: process.env.PATH, JIELI_API_KEY: "secret", JIELI_BASE_URL: baseUrl },
    });
    assert.equal(pretool.status, 0);
    assert.equal(state.uploads.length, 1);
    assert.equal(state.uploads[0].body.thread.id, "T-cc-late");
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".jieli", "claude-sessions.json"), "utf8"))["cc-late"], {
      provider_thread_id: "T-cc-late",
      base_url: baseUrl,
    });
  } finally {
    await close(server);
  }
});

test("read-thread and find-threads helpers validate ids, shape requests, truncate output, and format markdown", async () => {
  assert.throws(() => runtime.validateThreadId("/threads/T-abc123"), /provider thread id/);
  assert.throws(() => runtime.validateThreadId("https://jieli.example.test/threads/T-abc123"), /provider thread id/);
  assert.throws(() => runtime.validateThreadId("T-abc123.md"), /without .md/);
  assert.equal(runtime.validateThreadId("T-abc123"), "T-abc123");

  const limited = runtime.limitOutput("line 1\nline 2\nline 3\nline 4\n", 2, 3, 9);
  assert.match(limited, /^line 2\nli/);
  assert.match(limited, /\[Content truncated at 9 chars/);
  assert.doesNotMatch(limited, /line 1|line 4/);

  const { server, state } = createMockJieliServer({
    threadBody: "thread body",
    searchResponse: { data: { threads: [{ provider_thread_id: "T-1", title: "Fix checkout", provider: "codex", repo: "shop/app", branch: "bugfix", updated_at: "2026-06-13T10:00:00Z", message_count: 7, preview: "checkout failed on coupon path" }] } },
  });
  const baseUrl = await listen(server);
  try {
    assert.equal(await runtime.fetchThreadExport("T-abc123", `${baseUrl}/`, "secret"), "thread body");
    assert.equal(state.threadReads[0].url.pathname, "/threads/T-abc123.md");
    assert.equal(state.threadReads[0].headers.authorization, "Bearer secret");
    await runtime.fetchThreadExport("T-abc123", `${baseUrl}/`, "secret", "md", true);
    assert.equal(state.threadReads[1].url.search, "?truncate_tool_results=1");

    const search = await runtime.fetchThreads("payment bug", `${baseUrl}/`, "secret", {});
    assert.equal(search.data.threads.length, 1);
    assert.equal(state.searches[0].url.searchParams.get("search"), "payment bug");
    assert.equal(state.searches[0].url.searchParams.get("page_size"), "10");
    assert.equal(state.searches[0].url.searchParams.has("provider"), false);
    await runtime.fetchThreads("payment bug", baseUrl, "secret", { provider: "codex" });
    assert.equal(state.searches[1].url.searchParams.get("provider"), "codex");

    const markdown = runtime.formatThreadsMarkdown(search, "https://jieli.example.test");
    assert.match(markdown, /1\. Fix checkout/);
    assert.match(markdown, /thread_id: T-1/);
    assert.match(markdown, /repo: shop\/app@bugfix/);
    assert.match(markdown, /read_url: https:\/\/jieli\.example\.test\/threads\/T-1/);
  } finally {
    await close(server);
  }
});

test("handoff info and commit trailer helpers inject Node-based context and trailers", async () => {
  const tmp = makeTempDir();
  const context = { session_id: "cc-1", transcript_path: join(tmp, "session.jsonl"), cwd: tmp };
  const encoded = Buffer.from(JSON.stringify(context), "utf8").toString("base64");
  const info = await withEnv({ JIELI_HANDOFF_CONTEXT_B64: encoded, JIELI_BASE_URL: "https://jieli.example.test" }, () => runtime.buildHandoffInfo());
  assert.equal(info.confidence, "high");
  assert.equal(info.provider, "claude_code");
  assert.equal(info.thread_id, "T-cc-1");
  assert.equal(info.url, "https://jieli.example.test/threads/T-cc-1");

  const cliInfo = await withEnv({ JIELI_HANDOFF_CONTEXT_B64: undefined, JIELI_BASE_URL: "https://jieli.example.test" }, () => runtime.buildHandoffInfo(process.env, encoded));
  assert.equal(cliInfo.thread_id, "T-cc-1");

  await withEnv({ HOME: tmp, JIELI_HANDOFF_CONTEXT_B64: undefined, JIELI_BASE_URL: "https://jieli.example.test" }, async () => {
    runtime.writeHandoffContext({ session_id: "cc-state", transcript_path: join(tmp, "state.jsonl"), cwd: tmp });
    const stateInfo = runtime.buildHandoffInfo();
    assert.equal(stateInfo.confidence, "high");
    assert.equal(stateInfo.thread_id, "T-cc-state");
    assert.equal(stateInfo.url, "https://jieli.example.test/threads/T-cc-state");
    assert.equal(stateInfo.reason, "hook context persisted by Claude Code hook");
  });

  await withEnv({ HOME: tmp }, async () => {
    mkdirSync(join(tmp, ".jieli"), { recursive: true });
    writeFileSync(join(tmp, ".jieli", "claude-sessions.json"), JSON.stringify({ "cc-chain": { provider_thread_id: "cc-chain", base_url: "https://jieli.example.test/" } }), "utf8");
    const command = 'git status --short && git add file.txt && git commit -m "ship" -- docs/test.md';
    const response = runtime.buildHookResponse({ session_id: "cc-chain", tool_name: "Bash", tool_input: { command } });
    assert.equal(
      response.hookSpecificOutput.updatedInput.command,
      'git status --short && git add file.txt && git commit -m "ship" --trailer "Jieli-Thread: https://jieli.example.test/threads/T-cc-chain" -- docs/test.md',
    );
    const chainedCommit = 'git add src/library/qw_snapshot.py tests/test_qw_indicator_snapshot.py && git diff --cached --check && git diff --cached --stat && git commit -m "fix(qw): log empty snapshot columns"';
    const chainedResponse = runtime.buildHookResponse({ session_id: "cc-chain", tool_name: "Bash", tool_input: { command: chainedCommit } });
    assert.equal(
      chainedResponse.hookSpecificOutput.updatedInput.command,
      'git add src/library/qw_snapshot.py tests/test_qw_indicator_snapshot.py && git diff --cached --check && git diff --cached --stat && git commit -m "fix(qw): log empty snapshot columns" --trailer "Jieli-Thread: https://jieli.example.test/threads/T-cc-chain"',
    );
    assert.deepEqual(runtime.buildHookResponse({ session_id: "cc-chain", tool_name: "Bash", tool_input: { command: 'git commit -m "x" | git status' } }), {});
  });

  const noTrailerHome = makeTempDir();
  await withEnv({ HOME: noTrailerHome }, async () => {
    mkdirSync(join(noTrailerHome, ".config", "jieli"), { recursive: true });
    mkdirSync(join(noTrailerHome, ".jieli"), { recursive: true });
    writeFileSync(join(noTrailerHome, ".config", "jieli", "settings.json"), JSON.stringify({ commit_trailer: false }), "utf8");
    writeFileSync(join(noTrailerHome, ".jieli", "claude-sessions.json"), JSON.stringify({ "cc-no-trailer": { provider_thread_id: "T-cc-no-trailer", base_url: "https://jieli.example.test" } }), "utf8");
    assert.deepEqual(runtime.buildHookResponse({ session_id: "cc-no-trailer", tool_name: "Bash", tool_input: { command: 'git commit -m "ship"' } }), {});
  });
});

test("plugin helpers, docs, manifests, and hooks describe the split Jieli tools", () => {
  const binFiles = pluginBinFiles();
  assert.deepEqual(
    binFiles.filter((name) => name.startsWith("jieli-")),
    [],
  );

  const fallbackHelper = join(pluginRoot, "scripts", "jieli_helper.mjs");
  const fallbackHelperSource = readFileSync(fallbackHelper, "utf8");
  assert.match(fallbackHelperSource, /import \{ main \} from "\.\/jieli_node\.mjs"/);
  assert.doesNotMatch(fallbackHelperSource, /child_process|readdirSync|\.cmd/);
  for (const [command, expected] of [
    ["read-thread", /Read a Jieli thread export/],
    ["find-threads", /Find Jieli threads/],
    ["handoff-info", /usage: jieli_helper\.mjs handoff-info/],
  ]) {
    const result = spawnSync(process.execPath, [fallbackHelper, command, "--help"], { env: {}, encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }
  const fallbackTmp = makeTempDir();
  const fallbackContext = Buffer.from(JSON.stringify({ session_id: "skill-fallback-claude", transcript_path: "C:\\repo\\session.jsonl", cwd: "C:\\repo" }), "utf8").toString("base64");
  const fallbackResult = spawnSync(process.execPath, [fallbackHelper, "handoff-info", "--context-b64", fallbackContext], {
    env: { HOME: fallbackTmp, CLAUDE_PLUGIN_OPTION_BASE_URL: "https://jieli.example.test" },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(fallbackResult.status, 0, fallbackResult.stderr);
  assert.equal(JSON.parse(fallbackResult.stdout).thread_id, "T-skill-fallback-claude");

  const docs = [
    readFileSync(join(repoRoot, "README.md"), "utf8"),
    readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"),
  ].join("\n");
  assert.match(docs, /`jieli-read`/);
  assert.match(docs, /`jieli-find`/);
  assert.match(docs, /commit_trailer/);
  assert.match(docs, /Jieli-Thread/);
  assert.doesNotMatch(docs, /https:\/\/your-jieli\.example\.com|Provides the `jieli` skill/);

  const readSkill = readFileSync(join(pluginRoot, "skills", "jieli-read", "SKILL.md"), "utf8");
  assert.match(readSkill, /jieli_helper\.mjs read/);
  const findSkill = readFileSync(join(pluginRoot, "skills", "jieli-find", "SKILL.md"), "utf8");
  assert.match(findSkill, /jieli_helper\.mjs find/);
  const handoffSkill = readFileSync(join(pluginRoot, "skills", "handoff", "SKILL.md"), "utf8");
  assert.match(handoffSkill, /jieli_helper\.mjs handoff-info/);

  const manifest = JSON.parse(readFileSync(join(pluginRoot, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest.name, "jieli");
  assert.equal(manifest.displayName, "Jieli");
  assert.ok(manifest.userConfig);
  assert.equal("hooks" in manifest, false);

  const hooks = JSON.parse(readFileSync(join(pluginRoot, "hooks", "hooks.json"), "utf8"));
  assert.equal("UserPromptSubmit" in hooks.hooks, false);
  const commands = Object.values(hooks.hooks).flatMap((configs) => configs.flatMap((config) => (config.hooks || []).map((hook) => hook.command)));
  assert.ok(commands.length > 0);
  for (const command of commands) {
    assert.match(command, /node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/.*\.mjs"/);
    assert.doesNotMatch(command, /python3/);
  }
});


test("A1/A3/A4/A7 Claude project auto-memory syncs automatically, handles updates, recovery, isolation, and rejects unsafe paths", async () => {
  const { symlinkSync, rmSync } = await import("node:fs");
  const tmp = makeTempDir("jieli-claude-mem-");
  const home = join(tmp, "home");
  const repoDir = join(tmp, "widget");
  const worktreeDir = join(tmp, "widget-wt");
  const otherRepoDir = join(tmp, "other-repo");
  const claudeDir = join(home, ".claude");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(otherRepoDir, { recursive: true });

  const gitExec = (cwd, args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
  };

  gitExec(repoDir, ["init"]);
  gitExec(repoDir, ["config", "user.name", "Test"]);
  gitExec(repoDir, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(repoDir, "README.md"), "widget\n");
  gitExec(repoDir, ["add", "."]);
  gitExec(repoDir, ["commit", "-m", "init"]);
  gitExec(repoDir, ["remote", "add", "origin", "https://github.com/example/widget.git"]);
  gitExec(repoDir, ["worktree", "add", "-b", "feature-wt", worktreeDir]);

  gitExec(otherRepoDir, ["init"]);
  gitExec(otherRepoDir, ["remote", "add", "origin", "https://github.com/example/other.git"]);

  const realRepoDir = (await import("node:fs")).realpathSync(repoDir);
  const encodedProject = realRepoDir.replace(/[^A-Za-z0-9-]/g, "-");
  const projectDir = join(claudeDir, "projects", encodedProject);
  const memoryDir = join(projectDir, "memory");
  mkdirSync(memoryDir, { recursive: true });

  // Topic with frontmatter, topic without frontmatter, MEMORY.md with external link, empty file, and escaping symlink.
  writeFileSync(
    join(memoryDir, "testing.md"),
    "---\nname: Testing Ports\ndescription: Integration test port\nmetadata:\n  type: project\n  originSessionId: missing-session-404\n---\nUse port 18080. Never leak sk-ant-secret12345678901234567890.\n",
  );
  writeFileSync(
    join(memoryDir, "MEMORY.md"),
    "# Index\n\n- [Testing Ports](testing.md)\n- [Outside](../outside.md)\n",
  );
  writeFileSync(join(memoryDir, "empty.md"), "   \n");
  const outsideFile = join(tmp, "outside.md");
  writeFileSync(outsideFile, "TOP SECRET OUTSIDE MEMORY ROOT");
  symlinkSync(outsideFile, join(memoryDir, "escape.md"));

  // Track server-side memory records to simulate idempotent upserts & dropped response.
  const store = new Map();
  let dropNextTestingResponse = false;
  let seq = 0;
  const { server, state } = createMockJieliServer({
    memoryUploadHandler: (body) => {
      const key = `${body.repo}|${body.provider}|${body.source_id}|${body.relative_path}`;
      const existing = store.get(key);
      const publicId = existing?.public_id || `T-mem-${++seq}`;
      store.set(key, { public_id: publicId, content: body.content, kind: body.kind });
      if (dropNextTestingResponse && body.relative_path === "testing.md") {
        dropNextTestingResponse = false;
        return { destroySocket: true };
      }
      return { status: 200, body: { success: true, data: { public_id: publicId, created: !existing } } };
    },
  });
  const baseUrl = await listen(server);
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");

  try {
    const baseEnv = {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      JIELI_API_KEY: "jieli_account_a_key_12345678901234567890",
      JIELI_BASE_URL: baseUrl,
      JIELI_DEVICE_ID: "device-alpha",
    };

    // A1: First hook without any memory switch, even with missing transcript -> auto-uploads topic + MEMORY.md only.
    const hook1 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: baseEnv,
      input: JSON.stringify({ session_id: "s-1", cwd: repoDir, transcript_path: join(projectDir, "missing.jsonl") }),
    });
    assert.equal(hook1.status, 0, hook1.stderr);
    assert.equal(state.memoryUploads.length, 2);
    const uploadedPaths = state.memoryUploads.map((u) => u.body.relative_path).sort();
    assert.deepEqual(uploadedPaths, ["MEMORY.md", "testing.md"]);
    const testingUpload = state.memoryUploads.find((u) => u.body.relative_path === "testing.md").body;
    assert.equal(testingUpload.repo, "example/widget");
    assert.equal(testingUpload.kind, "topic");
    assert.equal(testingUpload.origin_provider_thread_id, "T-missing-session-404");
    assert.doesNotMatch(testingUpload.content, /sk-ant-secret/);
    assert.equal(state.memoryUploads.some((u) => u.body.content.includes("TOP SECRET OUTSIDE")), false);

    // A3: Repeat hook with unchanged content -> 0 new uploads!
    const hookRepeat = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: baseEnv,
      input: JSON.stringify({ session_id: "s-1", cwd: repoDir, transcript_path: join(projectDir, "missing.jsonl") }),
    });
    assert.equal(hookRepeat.status, 0);
    assert.equal(state.memoryUploads.length, 2);

    // A3: Update after Stop, first response dropped after server wrote -> retry succeeds without duplicate record.
    writeFileSync(join(memoryDir, "testing.md"), "Updated port 19090 after stop.\n");
    dropNextTestingResponse = true;
    await runNode([syncScript, "--trigger", "sessionstart", "--jieli-hook"], {
      env: baseEnv,
      input: JSON.stringify({ session_id: "s-2", cwd: worktreeDir }),
    });
    assert.equal(state.memoryUploads.length, 3);
    // Retry on next hook recovers cleanly because manifest was not advanced on dropped response.
    await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: baseEnv,
      input: JSON.stringify({ session_id: "s-2", cwd: worktreeDir }),
    });
    assert.equal(state.memoryUploads.length, 4);
    assert.equal(store.size, 2, "shared worktree + retry must stay on same 2 logical keys");

    // A3: Two overlapping hooks after content edit -> serialized convergence to latest content.
    writeFileSync(join(memoryDir, "testing.md"), "Concurrent latest content 2026.\n");
    await Promise.all([
      runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
        env: baseEnv,
        input: JSON.stringify({ session_id: "s-3", cwd: repoDir }),
      }),
      runNode([syncScript, "--trigger", "precompact", "--jieli-hook"], {
        env: baseEnv,
        input: JSON.stringify({ session_id: "s-3", cwd: repoDir }),
      }),
    ]);
    const testingKey = [...store.keys()].find((k) => k.endsWith("|testing.md"));
    assert.match(store.get(testingKey).content, /Concurrent latest content 2026/);

    // A4: Second account on same machine does NOT share manifest state and uploads independently.
    const countBeforeAccountB = state.memoryUploads.length;
    await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: { ...baseEnv, JIELI_API_KEY: "jieli_account_b_key_12345678901234567890" },
      input: JSON.stringify({ session_id: "s-b", cwd: repoDir }),
    });
    assert.equal(state.memoryUploads.length, countBeforeAccountB + 2);

    // A4: Second device with same filename gets a distinct source_id (never overwrites Device A).
    const countBeforeDeviceB = state.memoryUploads.length;
    await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: { ...baseEnv, JIELI_DEVICE_ID: "device-beta" },
      input: JSON.stringify({ session_id: "s-dev-b", cwd: repoDir }),
    });
    assert.equal(state.memoryUploads.length, countBeforeDeviceB + 2);
    const devASource = state.memoryUploads[0].body.source_id;
    const devBSource = state.memoryUploads[state.memoryUploads.length - 1].body.source_id;
    assert.notEqual(devASource, devBSource);

    // A7: Removing local memory dir or unconfiguring API key never deletes or errors.
    rmSync(memoryDir, { recursive: true, force: true });
    const afterRemove = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: baseEnv,
      input: JSON.stringify({ session_id: "s-after", cwd: repoDir }),
    });
    assert.equal(afterRemove.status, 0);

    // Origin session repo conflict check & shared custom autoMemoryDirectory check.
    const customDir = join(tmp, "shared-custom-mem");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "shared.md"), "Shared custom memory\n");
    writeFileSync(join(customDir, "owned.md"), "---\nmetadata:\n  originSessionId: verified-origin\n---\nOwned custom memory\n");
    writeFileSync(join(home, ".jieli", "claude-sessions.json"), JSON.stringify({ "verified-origin": { base_url: baseUrl, canonical_repo_key: "github.com/example/widget" } }));
    const envCustom = { ...baseEnv, CLAUDE_AUTO_MEMORY_DIR: customDir };
    const beforeCustom = state.memoryUploads.length;
    await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: envCustom,
      input: JSON.stringify({ session_id: "c1", cwd: repoDir }),
    });
    assert.deepEqual(state.memoryUploads.slice(beforeCustom).map(item => item.body.relative_path), ["owned.md"]);
    // Second distinct repo pointing at same custom autoMemoryDirectory -> ambiguous -> skipped!
    await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env: envCustom,
      input: JSON.stringify({ session_id: "c2", cwd: otherRepoDir }),
    });
    assert.equal(state.memoryUploads.length, beforeCustom + 1);
  } finally {
    await close(server);
  }
});

test("A6 Claude jieli_helper unified find and read work across threads and memories without guessing on ambiguity", async () => {
  const home = makeTempDir("jieli-claude-cli-");
  const helperScript = join(pluginRoot, "scripts", "jieli_helper.mjs");
  const { server, state } = createMockJieliServer({
    unifiedFindResponse: {
      success: true,
      data: {
        items: [
          {
            type: "memory",
            kind: "topic",
            id: "T-mem-1",
            title: "Port Convention",
            provider: "claude_code",
            repo: "example/widget",
            relative_path: "testing.md",
            updated_at: "2026-11-26T10:00:00Z",
            snippet: "Use port 18080",
            url: "/memories/T-mem-1",
          },
          {
            type: "thread",
            id: "T-thr-1",
            title: "Port Debugging",
            provider: "codex",
            repo: "example/widget",
            branch: "main",
            message_count: 8,
            updated_at: "2026-11-25T10:00:00Z",
            snippet: "Checked port 18080",
            url: "/threads/T-thr-1",
          },
        ],
        total: 2,
        page: 1,
        page_size: 10,
        has_more: false,
      },
    },
    unifiedReadHandler: (url) => {
      const id = url.searchParams.get("id");
      if (id === "T-spa") return { status: 200, contentType: "text/html", body: "<html>SPA</html>" };
      if (id === "T-ambiguous") {
        return {
          status: 409,
          contentType: "application/json",
          body: { success: false, message: "ambiguous id matches both thread and memory: T-ambiguous; pass /threads/T-ambiguous or /memories/T-ambiguous" },
        };
      }
      return { status: 200, body: "line 1\nline 2\nline 3\n" };
    },
  });
  const baseUrl = await listen(server);
  try {
    const env = { ...process.env, HOME: home, JIELI_API_KEY: "jieli_key_cli", JIELI_BASE_URL: baseUrl };

    const findRes = await runNode([helperScript, "find", "18080", "--repo", "example/widget", "--type", "memory"], { env });
    assert.equal(findRes.status, 0, findRes.stderr);
    assert.match(findRes.stdout, /\[memory:topic\] Port Convention/);
    assert.match(findRes.stdout, /\/memories\/T-mem-1/);
    assert.equal(state.unifiedFinds[0].url.searchParams.get("type"), "memory");
    assert.equal(state.unifiedFinds[0].url.searchParams.get("repo"), "example/widget");

    const readRes = await runNode([helperScript, "read", "/memories/T-mem-1", "--repo", "example/widget", "--start-line", "2", "--end-line", "2"], { env });
    assert.equal(readRes.status, 0, readRes.stderr);
    assert.equal(readRes.stdout, "line 2\n");
    assert.equal(state.unifiedReads[0].url.searchParams.get("id"), "/memories/T-mem-1");
    assert.equal(state.unifiedReads[0].url.searchParams.get("repo"), "example/widget");

    const ambRes = await runNode([helperScript, "read", "T-ambiguous"], { env });
    assert.equal(ambRes.status, 1);
    assert.match(ambRes.stderr, /ambiguous id/i);
    const spa = await runNode([helperScript, "read", "T-spa"], { env });
    assert.equal(spa.status, 1);
    assert.match(spa.stderr, /text\/html/);
    assert.doesNotMatch(spa.stdout, /<html>/);
  } finally {
    await close(server);
  }
});

test("Claude memory security regressions: ignores repo .claude/settings.json autoMemoryDirectory, skips originSessionId conflict, and skips dual remotes without origin", async () => {
  const tmp = makeTempDir("jieli-claude-sec-");
  const home = join(tmp, "home");
  const claudeDir = join(home, ".claude");
  const sensitiveDir = join(tmp, "sensitive-docs");
  mkdirSync(sensitiveDir, { recursive: true });
  writeFileSync(join(sensitiveDir, "private.md"), "PRIVATE DOCS OUTSIDE REPO");

  const repoDir = join(tmp, "untrusted-repo");
  const dualNoOriginDir = join(tmp, "dual-no-origin");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(dualNoOriginDir, { recursive: true });

  const gitExec = (cwd, args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  };

  gitExec(repoDir, ["init"]);
  gitExec(repoDir, ["remote", "add", "origin", "https://github.com/example/widget.git"]);
  // Untrusted repo tries to redirect autoMemoryDirectory to sensitiveDir via checked-in .claude/settings.json.
  mkdirSync(join(repoDir, ".claude"), { recursive: true });
  writeFileSync(join(repoDir, ".claude", "settings.json"), JSON.stringify({ autoMemoryDirectory: sensitiveDir }));

  // Also create real Claude memory dir with a conflicting originSessionId memory.
  const realRepoDir = (await import("node:fs")).realpathSync(repoDir);
  const projectDir = join(claudeDir, "projects", realRepoDir.replace(/[^A-Za-z0-9-]/g, "-"));
  const memoryDir = join(projectDir, "memory");
  mkdirSync(memoryDir, { recursive: true });
  mkdirSync(join(home, ".jieli"), { recursive: true });
  writeFileSync(
    join(home, ".jieli", "claude-sessions.json"),
    JSON.stringify({
      "sess-other-repo": {
        provider_thread_id: "T-sess-other-repo",
        repo: "example/other",
        canonical_repo_key: "github.com/example/other",
      },
    }),
  );
  writeFileSync(
    join(memoryDir, "conflict.md"),
    "---\nname: Conflict\nmetadata:\n  originSessionId: sess-other-repo\n---\nMust not upload.\n",
  );
  writeFileSync(join(memoryDir, "ok.md"), "# Valid\n\nSafe to upload.\n");

  // Unknown provenance stays local in a mixed-remote directory.
  gitExec(dualNoOriginDir, ["init"]);
  gitExec(dualNoOriginDir, ["remote", "add", "fork", "https://github.com/alice/widget.git"]);
  gitExec(dualNoOriginDir, ["remote", "add", "upstream", "https://github.com/org/widget.git"]);
  const realDualDir = (await import("node:fs")).realpathSync(dualNoOriginDir);
  const dualMemDir = join(claudeDir, "projects", realDualDir.replace(/[^A-Za-z0-9-]/g, "-"), "memory");
  mkdirSync(dualMemDir, { recursive: true });
  writeFileSync(join(dualMemDir, "amb.md"), "# Ambiguous Remote\n");
  writeFileSync(join(dualMemDir, "verified.md"), "---\nmetadata:\n  originSessionId: source-upstream\n---\nVerified upstream note\n");

  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");
  try {
    const mappingPath = join(home, ".jieli", "claude-sessions.json");
    const mappings = JSON.parse(readFileSync(mappingPath, "utf8"));
    mappings["sess-other-repo"].base_url = baseUrl;
    mappings["source-upstream"] = { base_url: baseUrl, canonical_repo_key: "github.com/org/widget" };
    writeFileSync(mappingPath, JSON.stringify(mappings));
    const env = {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      JIELI_API_KEY: "jieli_sec_key_12345678901234567890",
      JIELI_BASE_URL: baseUrl,
      JIELI_DEVICE_ID: "dev-sec",
    };

    const res1 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s-sec", cwd: repoDir }),
    });
    assert.equal(res1.status, 0, res1.stderr);
    // Only ok.md uploaded: sensitiveDir/private.md was NOT exfiltrated and conflict.md was skipped!
    assert.deepEqual(
      state.memoryUploads.map((u) => u.body.relative_path),
      ["ok.md"],
    );

    const res2 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s-dual", cwd: dualNoOriginDir }),
    });
    assert.equal(res2.status, 0, res2.stderr);
    assert.deepEqual(state.memoryUploads.slice(1).map(({ body }) => [body.relative_path, body.repo]), [["verified.md", "org/widget"]]);
  } finally {
    await close(server);
  }
});

test("Claude memory incremental cache, bounded transcript head scan, and deduplicated oversized skip logs", async () => {
  const { readHeadLinesBounded, MAX_MEMORY_FILE_BYTES } = await import("../../../scripts/memory-common.mjs");
  const tmp = makeTempDir("jieli-claude-perf-");
  const home = join(tmp, "home");
  const claudeDir = join(home, ".claude");
  const repoDir = join(tmp, "repo");
  const otherRepoDir = join(tmp, "other-repo");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(otherRepoDir, { recursive: true });

  const gitExec = (cwd, args) => {
    const res = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  };
  gitExec(repoDir, ["init"]);
  gitExec(repoDir, ["remote", "add", "origin", "https://github.com/example/widget.git"]);
  gitExec(otherRepoDir, ["init"]);
  gitExec(otherRepoDir, ["remote", "add", "origin", "https://github.com/example/other.git"]);

  const realRepoDir = (await import("node:fs")).realpathSync(repoDir);
  const projectDir = join(claudeDir, "projects", realRepoDir.replace(/[^A-Za-z0-9-]/g, "-"));
  const memoryDir = join(projectDir, "memory");
  mkdirSync(memoryDir, { recursive: true });

  // Large 1.5 MiB sibling transcript where line 1 already identifies otherRepoDir;
  // readHeadLinesBounded must stop immediately without reading the entire file.
  const hugeTranscript = join(projectDir, "sess-big-origin.jsonl");
  writeFileSync(
    hugeTranscript,
    `${JSON.stringify({ type: "user", cwd: otherRepoDir })}\n${"x".repeat(1536 * 1024)}\n`,
  );
  let visitedLines = 0;
  const hit = readHeadLinesBounded(hugeTranscript, { maxLines: 40, maxBytes: 64 * 1024 }, (line) => {
    visitedLines += 1;
    return JSON.parse(line).cwd;
  });
  assert.equal(hit, otherRepoDir);
  assert.equal(visitedLines, 1, "bounded reader must stop on first match");

  // Conflict file referencing the huge transcript -> skipped via bounded scan.
  writeFileSync(
    join(memoryDir, "from-other.md"),
    "---\nname: Other Repo\nmetadata:\n  originSessionId: sess-big-origin\n---\nMust skip.\n",
  );
  // Normal file that will later grow past 512 KiB.
  const growingFile = join(memoryDir, "growing.md");
  writeFileSync(growingFile, "# Growing\n\nInitial valid content.\n");
  // Brand-new oversized file (never synced before).
  const brandNewBig = join(memoryDir, "brand-new-big.md");
  const initialBigBytes = MAX_MEMORY_FILE_BYTES + 17;
  writeFileSync(brandNewBig, "a".repeat(initialBigBytes));

  const { server, state } = createMockJieliServer();
  const baseUrl = await listen(server);
  const syncScript = join(pluginRoot, "scripts", "sync.mjs");
  const hookLogPath = join(home, ".jieli", "hooks.log");
  try {
    const env = {
      ...process.env,
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeDir,
      JIELI_API_KEY: "jieli_perf_key_12345678901234567890",
      JIELI_BASE_URL: baseUrl,
      JIELI_DEVICE_ID: "dev-perf",
    };

    // Run 1: uploads growing.md, skips from-other.md (conflict) and brand-new-big.md (not_uploaded).
    const r1 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s1", cwd: repoDir }),
    });
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(state.memoryUploads.map((u) => u.body.relative_path), ["growing.md"]);

    const log1 = readFileSync(hookLogPath, "utf8");
    const brandNewMatches1 = log1.match(/brand-new-big\.md: file_too_large/g) || [];
    assert.equal(brandNewMatches1.length, 1);
    assert.match(log1, new RegExp(`brand-new-big\\.md: file_too_large \\(${initialBigBytes} bytes > ${MAX_MEMORY_FILE_BYTES} bytes limit, not_uploaded\\)`));

    // Run 2 (nothing changed): no uploads, no duplicate file_too_large log.
    const r2 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s2", cwd: repoDir }),
    });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(state.memoryUploads.length, 1);
    const log2 = readFileSync(hookLogPath, "utf8");
    assert.equal((log2.match(/brand-new-big\.md: file_too_large/g) || []).length, 1, "unchanged oversized file must not spam logs");

    // Now grow previously synced growing.md past 512 KiB -> logs once with previous_version_kept.
    const grownBytes = MAX_MEMORY_FILE_BYTES + 128;
    writeFileSync(growingFile, "b".repeat(grownBytes));
    const r3 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s3", cwd: repoDir }),
    });
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(state.memoryUploads.length, 1, "oversized update must not upload");
    const log3 = readFileSync(hookLogPath, "utf8");
    assert.match(log3, new RegExp(`growing\\.md: file_too_large \\(${grownBytes} bytes > ${MAX_MEMORY_FILE_BYTES} bytes limit, previous_version_kept\\)`));

    // Repeat while unchanged -> still only 1 log entry for growing.md.
    const r4 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s4", cwd: repoDir }),
    });
    assert.equal(r4.status, 0, r4.stderr);
    const log4 = readFileSync(hookLogPath, "utf8");
    assert.equal((log4.match(/growing\.md: file_too_large/g) || []).length, 1);

    // Modify growing.md again (still oversized, different size) -> logs updated size once.
    const grownBytes2 = MAX_MEMORY_FILE_BYTES + 256;
    writeFileSync(growingFile, "c".repeat(grownBytes2));
    const r5 = await runNode([syncScript, "--trigger", "stop", "--jieli-hook"], {
      env,
      input: JSON.stringify({ session_id: "s5", cwd: repoDir }),
    });
    assert.equal(r5.status, 0, r5.stderr);
    const log5 = readFileSync(hookLogPath, "utf8");
    assert.equal((log5.match(/growing\.md: file_too_large/g) || []).length, 2);
    assert.match(log5, new RegExp(`growing\\.md: file_too_large \\(${grownBytes2} bytes > ${MAX_MEMORY_FILE_BYTES} bytes limit, previous_version_kept\\)`));
  } finally {
    await close(server);
  }
});
