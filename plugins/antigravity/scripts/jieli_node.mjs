#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { runBlame } from "./git_blame.mjs";
import { collectGitEvidence } from "./git_provenance.mjs";
import { captureSummaryStatsBaseline, summaryStatsForUpload } from "./summary_stats.mjs";

const PROVIDER = "antigravity";
const DEFAULT_BASE_URL = "https://jieli.app";
const LOCK_TTL_SECONDS = 60;
const TRANSCRIPT_FLUSH_TRIGGERS = new Set(["stop"]);
const TRANSCRIPT_QUIET_MS = 250;
const TRANSCRIPT_FLUSH_TIMEOUT_MS = 1500;
const ATTACHMENT_CACHE_FILE = "agy-attachments.json";
const SESSION_MAPPING_FILE = "agy-sessions.json";
const HANDOFF_CONTEXT_FILE = "agy-handoff-context.json";
const QUOTA_NOTICE_FILE = "quota-notices.json";
const SETTINGS_FILE_NAME = "settings.json";
const TRAILER_KEY = "Jieli-Thread";
const HANDOFF_CONTEXT_ENV = "JIELI_HANDOFF_CONTEXT_B64";
const AMBIGUOUS_TOKENS = ["||", ";", "\n", "$(", "`", "<<", "|"];
const SHELL_TOOL_NAMES = new Set(["run_command"]);
const CONFIG_BASE_URL_ENV_NAMES = ["JIELI_BASE_URL"];
const CONFIG_API_KEY_ENV_NAMES = ["JIELI_API_KEY"];
const HELPER_COMMANDS = {
  blame: { booleanOptions: [], needsApiKey: true },
  "read-thread": { booleanOptions: ["truncate-tool-results"], needsApiKey: true },
  "find-threads": { booleanOptions: [], needsApiKey: true },
  "handoff-info": { booleanOptions: [], needsApiKey: false },
};
const SUPPORTED_IMAGE_MEDIA_TYPES = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
]);
const ALLOWED_IMAGE_MIME_TYPES = new Set(SUPPORTED_IMAGE_MEDIA_TYPES.values());

const scriptDir = dirname(fileURLToPath(import.meta.url));
const syncScriptPath = join(scriptDir, "sync.mjs");

function usage() {
  console.error("Usage: jieli_node.mjs <sync|commit-trailer|read-thread|find-threads|handoff-info|blame> [args...]");
}

export async function main(forcedCommand = "") {
  const argv = process.argv.slice(2);
  const command = forcedCommand || argv.shift();
  const args = forcedCommand ? argv : argv;
  try {
    if (command === "sync") return await syncMain(args);
    if (command === "commit-trailer") return commitTrailerMain(args);
    if (command === "read-thread") return await readThreadMain(args);
    if (command === "blame") return await runBlame(createCommandRuntime("blame", args));
    if (command === "find-threads") return await findThreadsMain(args);
    if (command === "handoff-info") return handoffInfoMain(args);
    usage();
    return 2;
  } catch (error) {
    console.error(`jieli failed: ${formatError(error)}`);
    return 1;
  }
}

function parseArgs(args, spec = {}) {
  const result = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      result._.push(arg);
      continue;
    }
    const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
    const key = rawKey.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    if (spec.boolean?.has(rawKey)) {
      result[key] = true;
      continue;
    }
    const value = inlineValue ?? args[++i];
    result[key] = value ?? "";
  }
  return result;
}

function createCommandRuntime(name, args = [], env = process.env) {
  const command = HELPER_COMMANDS[name];
  if (!command) throw new Error(`unknown helper command: ${name}`);
  const opts = parseArgs(args, { boolean: new Set(command.booleanOptions || []) });
  return {
    name,
    opts,
    baseUrl: resolveBaseUrl(env),
    apiKey: command.needsApiKey ? resolveApiKey(env) : "",
    handoffContextB64: name === "handoff-info" ? String(opts.contextB64 || env[HANDOFF_CONTEXT_ENV] || "").trim() : "",
  };
}

function envValue(env, name) {
  const value = env?.[name];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function resolveBaseUrl(env = process.env, names = CONFIG_BASE_URL_ENV_NAMES) {
  for (const name of names) {
    const value = envValue(env, name);
    if (value) return value.replace(/\/+$/, "");
  }
  if (names.includes("JIELI_BASE_URL")) {
    const value = settingsValue("base_url", "JIELI_BASE_URL");
    if (value) return value.replace(/\/+$/, "");
  }
  return DEFAULT_BASE_URL;
}

function resolveApiKey(env = process.env, names = CONFIG_API_KEY_ENV_NAMES) {
  for (const name of names) {
    const value = envValue(env, name);
    if (value) return value;
  }
  if (names.includes("JIELI_API_KEY")) {
    const value = settingsValue("api_key", "JIELI_API_KEY");
    if (value) return value;
  }
  const detail = settingsParseError();
  throw new Error(detail ? `${names[0]} (${detail})` : names[0]);
}

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function readJsonResult(path, fallback = {}) {
  try {
    const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
    const value = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return { value, error: null };
    }
    return { value: fallback, error: new Error("expected JSON object") };
  } catch (error) {
    return { value: fallback, error };
  }
}

function readJson(path, fallback = {}) {
  return readJsonResult(path, fallback).value;
}

function writeJsonAtomic(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
  renameSync(tmpPath, path);
  try {
    writeFileSync(path, readFileSync(path), { mode });
  } catch {
    // chmod is best effort on Windows.
  }
}

function homeDir() {
  return homedir();
}

function settingsPath(home = homeDir()) {
  return join(home, ".config", "jieli", SETTINGS_FILE_NAME);
}

function settingsValue(...keys) {
  const settings = readJsonResult(settingsPath(), {}).value;
  for (const key of keys) {
    const value = settings[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function commitTrailerEnabled() {
  return readJsonResult(settingsPath(), {}).value.commit_trailer !== false;
}

function settingsParseError() {
  const path = settingsPath();
  if (!existsSync(path)) return "";
  const { error } = readJsonResult(path, {});
  if (!error) return "";
  return `failed to parse ~/.config/jieli/settings.json: ${error.message}`;
}

function missingConfigVars(env = process.env) {
  if (envValue(env, "JIELI_API_KEY")) return [];
  if (settingsValue("api_key", "JIELI_API_KEY")) return [];
  return ["JIELI_API_KEY"];
}

function buildUserMarkdownInjectResponse(markdown) {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "",
          metadata: {
            user_markdown: markdown,
          },
        },
      },
    ],
  };
}

function buildMissingConfigHookResponse(trigger, missing) {
  if (String(trigger || "").toLowerCase() !== "sessionstart" || !missing.length) return {};
  return buildUserMarkdownInjectResponse(
    "Jieli Antigravity Sync is not configured. " +
      `Missing: ${missing.join(", ")}. ` +
      `Go to ${DEFAULT_BASE_URL}, register or sign in, create an API key, then set \`JIELI_API_KEY\` in your environment ` +
      'or write `~/.config/jieli/settings.json` with `{"api_key":"<key>","base_url":"https://jieli.app"}`. ' +
      "Sync will stay disabled until configured.",
  );
}

function quotaNoticeKey(sessionId) {
  return `${PROVIDER}|${String(sessionId || "").trim()}|message-quota-exceeded`;
}

function recordPendingQuotaNotice(error, sessionId = "") {
  const message = formatError(error);
  if (!/\b409\b/.test(message) || !/quota/i.test(message)) return false;
  const cleanSessionId = String(sessionId || "").trim();
  if (!cleanSessionId) return false;
  const path = join(homeDir(), ".jieli", QUOTA_NOTICE_FILE);
  const notices = readJson(path, {});
  const key = quotaNoticeKey(cleanSessionId);
  if (notices[key]) return false;
  notices[key] = { status: "pending", created_at: new Date().toISOString() };
  writeJsonAtomic(path, notices);
  return true;
}

function consumePendingQuotaNoticeResponse(sessionId = "") {
  const cleanSessionId = String(sessionId || "").trim();
  if (!cleanSessionId) return {};
  const path = join(homeDir(), ".jieli", QUOTA_NOTICE_FILE);
  const notices = readJson(path, {});
  const key = quotaNoticeKey(cleanSessionId);
  const entry = notices[key];
  if (!entry || typeof entry !== "object" || entry.status !== "pending") return {};
  notices[key] = { ...entry, status: "shown", shown_at: new Date().toISOString() };
  writeJsonAtomic(path, notices);
  return buildUserMarkdownInjectResponse(
    "Jieli sync skipped: message quota exceeded. " +
      "Upgrade your plan or enable auto-cleanup in jieli.app settings.",
  );
}

function redactText(value) {
  let text = String(value || "").replace(/[\u{E0000}-\u{E007F}]/gu, "");
  text = redactUrls(text);
  const rules = [
    ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g],
    ["authorization-bearer", /(Authorization\s*:\s*Bearer\s+)[^\s"']+/gi, (m, prefix) => `${prefix}${typedRedaction("authorization-bearer")}`],
    ["redis-cli-password", /(\bredis-cli\b[^\n\r]*?\s(?:-a|--pass)\s+)([^\s]+)/gi, (m, prefix) => `${prefix}${typedRedaction("redis-cli-password")}`],
    ["redis-cli-password", /(\bredis-server\b[^\n\r]*?\s--requirepass\s+)([^\s]+)/gi, (m, prefix) => `${prefix}${typedRedaction("redis-cli-password")}`],
    ["openai-api-key", /\b(?:sk-ant-[A-Za-z0-9_-]+|sk-(?:proj|live|test)-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,})\b/gi],
    ["aws-access-key", /\b(?:AKIA|ASIA|A3T)[A-Z0-9]{16}\b/g],
    ["github-token", /\b(?:ghp_[0-9A-Za-z]{36}|gho_[0-9A-Za-z]{36}|(?:ghu|ghs)_[0-9A-Za-z]{36}|ghr_[0-9A-Za-z]{76}|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}|gh[ps]_[A-Za-z0-9_]{20,})\b/g],
    ["gitlab-token", /\bglpat-[0-9A-Za-z_-]{20,}\b/g],
    ["huggingface-token", /\bhf_[0-9A-Za-z]{20,}\b/g],
    ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
    ["slack-token", /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g],
    ["stripe-secret-key", /\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b/g],
    ["pypi-token", /\bpypi-[0-9A-Za-z_-]{20,}\b/g],
    ["linear-token", /\blin_api_[0-9A-Za-z]{20,}\b/g],
    ["age-secret-key", /\bAGE-SECRET-KEY-1[0-9A-Za-z]+/g],
    ["jieli-api-key", /\bjieli_[A-Za-z0-9_-]{20,}\b/g],
    ["slack-webhook", /https:\/\/hooks\.slack\.com\/(?:services|triggers|workflows)\/[A-Za-z0-9/_-]+/g],
    ["jwt-token", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
    ["sensitive-assignment", /\b([A-Z0-9_.-]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|REDISCLI_AUTH)[A-Z0-9_.-]*\s*(?:=|:=|:)\s*)(["']?)(?!\[REDACTED:)([^\s,"']+)(["']?)/gi, (m, prefix, quote, _value, endQuote) => `${prefix}${quote}${typedRedaction(sensitiveKeyId(prefix))}${endQuote}`],
    ["json-yaml-sensitive-key", /(["']?[A-Za-z0-9_.-]*(?:api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|ws[_-]?token|rvt[_-]?token|token|secret|client[_-]?secret|password|passwd|pwd|jwt|sessionid|session|sid)[A-Za-z0-9_.-]*["']?\s*(?:=|:=|:)\s*)(["']?)(?!\[REDACTED:)([^\s,\n\r"'}\]]+)(["']?)/gi, (m, prefix, quote, _value, endQuote) => `${prefix}${quote}${typedRedaction(sensitiveKeyId(prefix))}${endQuote}`],
  ];
  for (const [id, pattern, replacement] of rules) {
    text = text.replace(pattern, replacement || typedRedaction(id));
  }
  return text;
}

function typedRedaction(id) {
  return `[REDACTED:${id}]`;
}

function sensitiveKeyId(rawKey, prefix = "") {
  const key = String(rawKey || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "value";
  return prefix ? `${prefix}-${key}` : key;
}

function redactUrls(text) {
  return text.replace(/\b(?:https?|wss?|ftp|file|redis|rediss|mongodb(?:\+srv)?|postgres(?:ql)?|mysql|mariadb):\/\/[^\s<>")']+/gi, redactUrl);
}

function redactUrl(raw) {
  const match = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/.exec(raw);
  if (!match) return raw;
  const [, scheme, authority, rest] = match;
  const atIndex = authority.lastIndexOf("@");
  const redactedAuthority =
    atIndex >= 0 ? `${typedRedaction("url-userinfo")}@${authority.slice(atIndex + 1)}` : authority;
  return `${scheme}${redactedAuthority}${redactUrlRest(rest)}`;
}

function redactUrlRest(rest) {
  const withoutFragment = rest.split("#", 1)[0];
  const queryIndex = withoutFragment.indexOf("?");
  if (queryIndex < 0) return withoutFragment;
  return `${withoutFragment.slice(0, queryIndex + 1)}${redactQuery(withoutFragment.slice(queryIndex + 1))}`;
}

function redactQuery(query) {
  return query
    .split(/([&;])/)
    .map((part) => {
      if (part === "&" || part === ";") return part;
      const separatorIndex = part.indexOf("=");
      if (separatorIndex < 0) return part;
      const key = part.slice(0, separatorIndex);
      if (!isSensitiveQueryKey(key)) return part;
      return `${key}=${typedRedaction(sensitiveKeyId(key, "url-query"))}`;
    })
    .join("");
}

function isSensitiveQueryKey(key) {
  const lowered = key.toLowerCase();
  const compact = lowered.replace(/[^a-z0-9]/g, "");
  return ["token", "key", "apikey", "access_token", "secret", "password", "auth", "authorization", "bearer", "jwt", "session", "sessionid", "sid"].some(
    (term) => lowered.includes(term) || compact.includes(term.replace(/_/g, "")),
  );
}

function redactJson(value) {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (!value || typeof value !== "object") return value;
  if (["base64", "image"].includes(value.type) && Object.hasOwn(value, "data")) return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveJsonKey(key)) out[key] = typedRedaction(sensitiveKeyId(key));
    else if (key === "content" && value.isImage === true && typeof item === "string") out[key] = item;
    else out[key] = redactJson(item);
  }
  return out;
}

function isSensitiveJsonKey(key) {
  const raw = String(key || "");
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (
    /(?:^|[_\-.])(?:api[_\-.]?key|api[_\-.]?token|access[_\-.]?token|auth[_\-.]?token|token|secret|client[_\-.]?secret|password|passwd|pwd|jwt|sessionid|session|sid|authorization|bearer|private[_\-.]?key|(?:redis|postgres|postgresql|mysql|mongodb|database|db)[_\-.]?url)(?:$|[_\-.])/i.test(raw) ||
    /(apikey|apitoken|accesstoken|authtoken|wstoken|rvttoken|secret|clientsecret|password|passwd|pwd|jwt|sessionid|authorization|bearer|privatekey|redisurl|postgresurl|postgresqlurl|mysqlurl|mongodburl|databaseurl|dburl)/.test(compact)
  );
}

function isSecretFilePath(path) {
  const name = basename(String(path || "")).toLowerCase();
  if (!name) return false;
  if ([".env", ".envrc"].includes(name)) return true;
  if (/^\.env\.(?!example$|sample$)[a-z0-9_.-]+$/.test(name)) return true;
  if (/^env\.(?!example$|sample$)[a-z0-9_.-]+$/.test(name)) return true;
  return /\.(?:secret|secrets|credential|credentials)$/i.test(name);
}

function loadHookStdin() {
  const raw = readStdin();
  if (!raw.trim()) return {};
  const value = JSON.parse(raw);
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function normalizeAgyHookData(raw) {
  const data = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const workspaces = Array.isArray(data.workspacePaths) ? data.workspacePaths : [];
  const cwd = String(data.cwd || workspaces[0] || "").trim();
  const conversationId = String(data.conversationId || "").trim();
  const transcriptPath = String(data.transcriptPath || "").trim();
  const modelName = String(data.modelName || "").trim();
  return {
    raw: data,
    conversationId,
    transcriptPath,
    cwd,
    modelName,
    hookEventName: String(data.hookEventName || "").trim(),
    toolCall: data.toolCall && typeof data.toolCall === "object" ? data.toolCall : null,
  };
}

function resolveTranscriptPath(rawPath) {
  const value = String(rawPath || "").trim();
  if (!value) return "";
  if (basename(value) === "transcript.jsonl") {
    const siblingFull = join(dirname(value), "transcript_full.jsonl");
    if (existsSync(siblingFull)) return siblingFull;
  }
  return value;
}

function spawnSyncWorker(hook, trigger) {
  const workerArgs = [
    syncScriptPath,
    "--worker",
    "--jieli-hook",
    "--trigger",
    String(trigger || "stop"),
    "--conversation-id",
    hook.conversationId,
    "--transcript-path",
    hook.transcriptPath,
    "--cwd",
    hook.cwd,
    "--model",
    hook.modelName,
  ];
  const child = spawn(process.execPath, workerArgs, {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.unref();
  return child.pid || null;
}

async function executeSyncUpload(hook, trigger) {
  const sessionId = hook.conversationId;
  const transcriptPath = resolveTranscriptPath(hook.transcriptPath);
  if (!sessionId || !transcriptPath || !existsSync(transcriptPath)) return;
  const lock = acquireSyncLock(sessionId);
  if (!lock.acquired) return;
  try {
    if (TRANSCRIPT_FLUSH_TRIGGERS.has(String(trigger || "").toLowerCase())) {
      await waitForTranscriptFlush(transcriptPath);
    }
    const baseUrl = resolveBaseUrl(process.env);
    const apiKey = resolveApiKey(process.env);
    const payload = await buildPayloadFromHook(
      {
        conversationId: sessionId,
        transcriptPath,
        cwd: hook.cwd,
        modelName: hook.modelName,
        trigger,
      },
      baseUrl,
      (path, mediaType) => uploadAttachmentCached(path, baseUrl, apiKey, uploadAttachment, mediaType),
    );
    await uploadPayload(payload, baseUrl, apiKey);
    const providerThreadId = payload.thread.id;
    writeSessionMapping(agySessionId(providerThreadId), baseUrl, providerThreadId);
  } finally {
    releaseSyncLock(lock);
  }
}

async function syncMain(args) {
  const opts = parseArgs(args, { boolean: new Set(["jieli-hook", "worker", "sync-inline"]) });
  const trigger = String(opts.trigger || "").toLowerCase();

  if (opts.worker) {
    const workerHook = {
      conversationId: String(opts.conversationId || "").trim(),
      transcriptPath: String(opts.transcriptPath || "").trim(),
      cwd: String(opts.cwd || "").trim(),
      modelName: String(opts.model || "").trim(),
    };
    try {
      await executeSyncUpload(workerHook, trigger);
    } catch (error) {
      recordPendingQuotaNotice(error, workerHook.conversationId);
      logHookError(`sync ${trigger} worker: ${formatError(error)}`);
    }
    return 0;
  }

  let hook = normalizeAgyHookData({});
  try {
    hook = normalizeAgyHookData(loadHookStdin());

    if (trigger === "preinvocation") {
      const response = consumePendingQuotaNoticeResponse(hook.conversationId);
      console.log(JSON.stringify(response));
      return 0;
    }

    writeHandoffContext(hook);
    captureBaselineFromHook(hook, trigger || "sync");

    const missing = missingConfigVars();
    if (missing.length) {
      if (trigger === "sessionstart") {
        console.log(JSON.stringify(buildMissingConfigHookResponse(trigger, missing)));
      } else if (trigger === "stop") {
        console.log(JSON.stringify({ decision: "allow" }));
      } else {
        console.log(JSON.stringify({}));
      }
      logHookError(`sync ${trigger}: missing ${missing.join(", ")}`);
      return 0;
    }

    const inline = Boolean(opts.syncInline) || process.env.JIELI_SYNC_INLINE === "1";
    const resolvedPath = resolveTranscriptPath(hook.transcriptPath);
    if (hook.conversationId && resolvedPath && existsSync(resolvedPath)) {
      if (inline) {
        await executeSyncUpload({ ...hook, transcriptPath: resolvedPath }, trigger);
      } else {
        spawnSyncWorker({ ...hook, transcriptPath: resolvedPath }, trigger);
      }
    }

    if (trigger === "stop") {
      console.log(JSON.stringify({ decision: "allow" }));
    } else if (trigger === "sessionstart") {
      const quotaResponse = consumePendingQuotaNoticeResponse(hook.conversationId);
      console.log(JSON.stringify(quotaResponse));
    } else {
      console.log(JSON.stringify({}));
    }
  } catch (error) {
    recordPendingQuotaNotice(error, hook.conversationId);
    logHookError(`sync ${trigger}: ${formatError(error)}`);
    if (trigger === "stop") console.log(JSON.stringify({ decision: "allow" }));
    else console.log(JSON.stringify({}));
  }
  return 0;
}

async function buildPayloadFromHook(hookData, baseUrl = null, imageUploader = null, options = {}) {
  const hook = normalizeAgyHookData(hookData);
  const transcriptPath = resolveTranscriptPath(hook.transcriptPath);
  if (!transcriptPath) throw new Error("transcriptPath is required");
  const sessionId = hook.conversationId;
  if (!sessionId) throw new Error("conversationId is required");
  const transcript = await parseTranscript(transcriptPath, sessionId, imageUploader);
  const cwd = hook.cwd || process.cwd();
  const branch = gitBranch(cwd);
  const providerThreadId = jieliThreadId(sessionId);
  const base = (baseUrl || resolveBaseUrl(process.env)).replace(/\/+$/, "");
  const messages = transcript.messages;
  const title = transcript.title || titleFromMessages(messages);
  const model = transcript.model || hook.modelName || "";
  const thread = {
    id: providerThreadId,
    title,
    model,
    cwd,
    created_ms: transcript.created_ms || 0,
    updated_ms: transcript.updated_ms || 0,
    messages,
  };
  const trigger = String(hookData?.trigger || "upload").toLowerCase();
  if (trigger === "sessionstart") {
    captureSummaryStatsBaseline({
      provider: PROVIDER,
      threadId: providerThreadId,
      sessionId,
      cwd,
      trigger: "sessionstart",
    });
  }
  const summaryStats =
    options.includeSummaryStats === false
      ? null
      : summaryStatsForUpload({
          provider: PROVIDER,
          threadId: providerThreadId,
          sessionId,
          cwd,
          messageCount: messages.length,
          trigger,
        });
  if (summaryStats) thread.summaryStats = summaryStats;
  return {
    provider: PROVIDER,
    repo: "",
    repo_url: repoUrlFromCwd(cwd),
    ...collectGitEvidence({
      provider: PROVIDER,
      sessionId,
      cwd,
      messages,
      cacheDir: join(homeDir(), ".jieli", "git-provenance"),
    }),
    branch,
    source_url: base ? `${base}/threads/${providerThreadId}` : "",
    labels: [],
    thread,
  };
}

function isSystemWakeupInput(entry) {
  if (entry.source === "SYSTEM") return true;
  const content = String(entry.content || "").trimStart();
  if (content.startsWith("The following is a <SYSTEM_MESSAGE>") && !content.includes("<USER_REQUEST>")) return true;
  return false;
}

function extractUserRequestText(raw) {
  const text = String(raw || "");
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(text);
  if (match) return match[1].trim();
  return text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
}

function stripLeadingStepTimestamps(text) {
  let out = String(text || "").replace(/\r\n/g, "\n");
  while (/^(?:Created At|Completed At):\s*[^\n]*\n?/.test(out)) {
    out = out.replace(/^(?:Created At|Completed At):\s*[^\n]*\n?/, "");
  }
  return out;
}

function parseRunCommandResult(content, status, errorField = "") {
  let text = stripLeadingStepTimestamps(content);
  if (text.startsWith("A pre-tool hook changed the arguments of this tool call before it ran.")) {
    text = text.replace(/^A pre-tool hook changed the arguments of this tool call before it ran\.[^\n]*\n*/, "");
    text = stripLeadingStepTimestamps(text);
  }
  const exitMatch = /^Command exited with code (\d+)\./m.exec(text);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const outMarker = "Command output:\n";
  const outIdx = text.indexOf(outMarker);
  let output;
  if (outIdx >= 0) {
    output = text.slice(outIdx + outMarker.length);
  } else if (/^No output from the command\.?$/m.test(text)) {
    output = "";
  } else {
    output = text;
  }
  if (!output && errorField) output = String(errorField);
  const isError = String(status || "").toUpperCase() === "ERROR" || (exitCode !== null && exitCode !== 0);
  return {
    status: isError ? "error" : "completed",
    output: redactText(output.trimEnd()),
    exitCode,
  };
}

function parseGenericToolResult(content, status, errorField = "") {
  const stripped = stripLeadingStepTimestamps(content).trimEnd();
  const output = stripped || String(errorField || "");
  const isError = String(status || "").toUpperCase() === "ERROR";
  return {
    status: isError ? "error" : "completed",
    output: redactText(output),
    exitCode: null,
  };
}

async function parseTranscript(path, fallbackSessionId = "", imageUploader = null) {
  const resolvedPath = resolveTranscriptPath(path);
  const messages = [];
  let model = "";
  let createdMs = 0;
  let updatedMs = 0;
  let pendingCalls = [];
  const lines = readFileSync(resolvedPath, "utf8").split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

    const stepIdx = Number.isInteger(entry.step_index) ? entry.step_index : lineIdx;
    const messageId = `agy-step-${stepIdx}`;
    const stampMs = timestampMs(entry.created_at);
    if (stampMs) {
      if (!createdMs) createdMs = stampMs;
      updatedMs = stampMs;
    }

    if (entry.type === "USER_INPUT") {
      pendingCalls = [];
      if (isSystemWakeupInput(entry)) continue;
      const blocks = [];
      const userText = redactText(extractUserRequestText(entry.content)).trim();
      if (userText) blocks.push({ type: "text", text: userText });
      if (Array.isArray(entry.media)) {
        for (const item of entry.media) {
          if (!item || typeof item !== "object") continue;
          const uri = String(item.uri || "").trim();
          const mime = String(item.mime_type || "").trim().toLowerCase();
          const image = await imageBlockFromPath(uri, imageUploader, mime);
          if (image) blocks.push(image);
          else if (uri) blocks.push({ type: "text", text: "[Image unavailable]" });
        }
      }
      const content = collapseTextOnlyBlocks(blocks);
      if (content == null) continue;
      const msg = { role: "user", content, message_id: messageId };
      if (stampMs) msg.timestamp_ms = stampMs;
      messages.push(msg);
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      pendingCalls = [];
      if (!model && typeof entry.model === "string" && entry.model.trim()) {
        model = entry.model.trim();
      }
      const blocks = [];
      if (typeof entry.thinking === "string" && entry.thinking.trim()) {
        blocks.push({ type: "thinking", thinking: redactText(entry.thinking.trim()) });
      }
      if (typeof entry.content === "string" && entry.content.trim()) {
        blocks.push({ type: "text", text: redactText(entry.content) });
      }
      if (Array.isArray(entry.tool_calls)) {
        entry.tool_calls.forEach((tc, callIdx) => {
          if (!tc || typeof tc !== "object" || !tc.name) return;
          const callId = `agy-step-${stepIdx}-call-${callIdx}`;
          const toolName = String(tc.name);
          const input = tc.args && typeof tc.args === "object" ? redactJson(tc.args) : {};
          blocks.push({ type: "tool_use", id: callId, name: toolName, input });
          pendingCalls.push({ id: callId, name: toolName });
        });
      }
      const content = collapseTextOnlyBlocks(blocks);
      if (content == null) continue;
      const msg = { role: "assistant", content, message_id: messageId };
      if (stampMs) msg.timestamp_ms = stampMs;
      if (
        typeof entry.input_tokens === "number" ||
        typeof entry.output_tokens === "number" ||
        typeof entry.cache_read_tokens === "number"
      ) {
        msg.usage = {
          input_tokens: Number(entry.input_tokens) || 0,
          cache_read_input_tokens: Number(entry.cache_read_tokens) || 0,
          output_tokens: Number(entry.output_tokens) || 0,
        };
      }
      messages.push(msg);
      continue;
    }

    if (entry.type === "GENERIC" && pendingCalls.length > 0) {
      const call = pendingCalls.shift();
      const parsed =
        call.name === "run_command"
          ? parseRunCommandResult(entry.content, entry.status, entry.error)
          : parseGenericToolResult(entry.content, entry.status, entry.error);
      const resultBlock = {
        type: "tool_result",
        tool_use_id: call.id,
        content: "",
        run: {
          status: parsed.status,
          result: {
            output: parsed.output,
            ...(parsed.exitCode !== null ? { exitCode: parsed.exitCode } : {}),
          },
        },
      };
      const msg = { role: "tool", content: [resultBlock], message_id: messageId };
      if (stampMs) msg.timestamp_ms = stampMs;
      messages.push(msg);
    }
  }

  return {
    id: fallbackSessionId,
    model,
    title: "",
    created_ms: createdMs,
    updated_ms: updatedMs || createdMs,
    messages,
  };
}

function collapseTextOnlyBlocks(blocks) {
  if (!blocks.length) return null;
  if (blocks.every((block) => block && block.type === "text")) {
    return blocks.map((block) => block.text || "").filter(Boolean).join("\n\n");
  }
  return blocks;
}

function mediaTypeForImage(path, explicitMime = "") {
  const mime = String(explicitMime || "").trim().toLowerCase();
  if (ALLOWED_IMAGE_MIME_TYPES.has(mime)) return mime;
  return SUPPORTED_IMAGE_MEDIA_TYPES.get(extname(String(path || "")).toLowerCase()) || "";
}

async function imageBlockFromPath(rawPath, imageUploader = null, explicitMime = "") {
  if (!rawPath || !imageUploader) return null;
  const path = rawPath.trim();
  const mediaType = mediaTypeForImage(path, explicitMime);
  if (!mediaType) return null;
  try {
    const url = await imageUploader(path, mediaType);
    return url ? { type: "image", source: { url, type: mediaType } } : null;
  } catch {
    return null;
  }
}

function jieliThreadId(sessionId) {
  const value = String(sessionId || "").trim();
  return value && !value.startsWith("T-") ? `T-${value}` : value;
}

function agySessionId(providerThreadId) {
  const value = String(providerThreadId || "").trim();
  return value.startsWith("T-") ? value.slice(2) : value;
}

function titleFromMessages(messages) {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text =
      typeof message.content === "string"
        ? message.content.trim()
        : Array.isArray(message.content)
          ? message.content
              .map((b) => (b?.type === "text" ? String(b.text || "").trim() : ""))
              .filter(Boolean)
              .join(" ")
              .trim()
          : "";
    if (text) return text.slice(0, 80);
  }
  return "Antigravity session";
}

function timestampMs(value) {
  if (typeof value !== "string" || !value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function gitOutput(cwd, args) {
  const result = spawnSync("git", args, { cwd: cwd || undefined, encoding: "utf8", timeout: 2000 });
  return result.status === 0 ? result.stdout.trim() : "";
}

function repoUrlFromCwd(cwd) {
  return gitOutput(cwd, ["config", "--get", "remote.origin.url"]);
}

function gitBranch(cwd) {
  return gitOutput(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

function acquireSyncLock(sessionId) {
  const safe = String(sessionId || "").replace(/[^A-Za-z0-9_-]/g, "");
  const path = join(homeDir(), ".jieli", safe ? `sync-${safe}.lock` : "sync.lock");
  mkdirSync(dirname(path), { recursive: true });
  try {
    if (existsSync(path) && Date.now() / 1000 - statSync(path).mtimeMs / 1000 > LOCK_TTL_SECONDS) unlinkSync(path);
  } catch {}
  try {
    const fd = openSync(path, "wx", 0o600);
    writeFileSync(fd, JSON.stringify({ pid: process.pid, timestamp: Date.now() / 1000 }));
    return { acquired: true, path };
  } catch {
    return { acquired: false, path };
  }
}

function releaseSyncLock(lock) {
  if (!lock.acquired) return;
  try {
    unlinkSync(lock.path);
  } catch {}
}

async function waitForTranscriptFlush(path) {
  let previous = transcriptSignature(path);
  if (!previous) return;
  const deadline = Date.now() + TRANSCRIPT_FLUSH_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, TRANSCRIPT_QUIET_MS));
    const current = transcriptSignature(path);
    if (!current || current === previous) return;
    previous = current;
  }
}

function transcriptSignature(path) {
  try {
    const stat = statSync(path);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch {
    return "";
  }
}

async function uploadPayload(payload, baseUrl, apiKey) {
  const response = await fetchWithTimeout(`${baseUrl.replace(/\/+$/, "")}/plugin/threads/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) throw new Error(await formatHttpError(response));
  return response.json();
}

async function uploadAttachment(path, baseUrl, apiKey, explicitMime = "") {
  const mediaType = mediaTypeForImage(path, explicitMime);
  if (!mediaType) throw new Error("unsupported image media type");
  return await uploadAttachmentData(readFileSync(path), mediaType, baseUrl, apiKey);
}

async function uploadAttachmentData(data, mediaType, baseUrl, apiKey) {
  const response = await fetchWithTimeout(`${baseUrl.replace(/\/+$/, "")}/plugin/attachments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ data: Buffer.from(data).toString("base64"), mediaType }),
  });
  if (!response.ok) throw new Error(await formatHttpError(response));
  const body = await response.json();
  if (!body || typeof body.url !== "string" || !body.url) throw new Error("attachment upload response missing url");
  return body.url;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function uploadAttachmentCached(path, baseUrl, apiKey, uploadFn = uploadAttachment, explicitMime = "") {
  const mediaType = mediaTypeForImage(path, explicitMime);
  if (!mediaType) throw new Error("unsupported image media type");
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  const cacheKey = [baseUrl.replace(/\/+$/, ""), mediaType, digest].join("|");
  const cachePath = join(homeDir(), ".jieli", ATTACHMENT_CACHE_FILE);
  const cache = readJson(cachePath, {});
  if (typeof cache[cacheKey] === "string" && cache[cacheKey]) return cache[cacheKey];
  const url = await uploadFn(path, baseUrl, apiKey, mediaType);
  cache[cacheKey] = url;
  writeJsonAtomic(cachePath, cache);
  return url;
}

async function formatHttpError(response) {
  let body = "";
  try {
    body = await response.text();
  } catch {}
  const suffix = body ? `: ${redactText(body).slice(0, 1000)}` : "";
  return `HTTP ${response.status}${suffix}`;
}

function writeSessionMapping(sessionId, baseUrl, providerThreadId = "") {
  const path = join(homeDir(), ".jieli", SESSION_MAPPING_FILE);
  const mapping = readJson(path, {});
  mapping[sessionId] = {
    provider_thread_id: providerThreadId || jieliThreadId(sessionId),
    base_url: baseUrl.replace(/\/+$/, ""),
  };
  writeJsonAtomic(path, mapping);
}

function logHookError(message) {
  const path = join(homeDir(), ".jieli", "hooks.log");
  mkdirSync(dirname(path), { recursive: true });
  const stamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(path, `[${stamp}] [agy] ${message}\n`, { flag: "a", encoding: "utf8" });
}

function commitTrailerMain(args) {
  parseArgs(args, { boolean: new Set(["jieli-hook"]) });
  let response = null;
  try {
    const raw = loadHookStdin();
    const hook = normalizeAgyHookData(raw);
    writeHandoffContext(hook);
    captureBaselineFromHook(hook, "pretooluse");
    response = buildHookResponse(raw);
  } catch (error) {
    logHookError(`pretooluse: ${formatError(error)}`);
    response = null;
  }
  // Critical AGY PreToolUse contract:
  // - Empty stdout (exit 0) preserves AGY's default permission/sandbox behavior without rewriting.
  // - Never emit {} (AGY denies missing decision) and never emit decision: "allow" (bypasses approval).
  if (response && Object.keys(response).length) {
    console.log(JSON.stringify(response));
  }
  return 0;
}

function buildHookResponse(hookData) {
  const shell = normalizeShellHook(hookData);
  if (!shell) return null;

  const handoffUpdated = updatedHandoffHelperCommand(shell);
  if (handoffUpdated) {
    return {
      decision: "ask",
      overwrite: buildUpdatedHookInput(shell, handoffUpdated),
    };
  }

  const commitUpdated = updatedCommitCommand(shell.command, shell.sessionId);
  if (commitUpdated) {
    return {
      decision: "ask",
      overwrite: buildUpdatedHookInput(shell, commitUpdated),
    };
  }

  return null;
}

function captureBaselineFromHook(hook, trigger) {
  const sessionId = String(hook?.conversationId || "").trim();
  const cwd = String(hook?.cwd || "").trim();
  if (!sessionId || !cwd) return;
  captureSummaryStatsBaseline({
    provider: PROVIDER,
    threadId: jieliThreadId(sessionId),
    sessionId,
    cwd,
    trigger,
  });
}

function normalizeShellHook(hookData, allowedTools = SHELL_TOOL_NAMES) {
  const hook = normalizeAgyHookData(hookData);
  const toolCall = hook.toolCall;
  if (!toolCall) return null;
  const toolName = String(toolCall.name || "");
  if (!allowedTools.has(toolName)) return null;
  const args = toolCall.args;
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const command = args.CommandLine;
  if (typeof command !== "string" || !command) return null;
  return {
    toolName,
    commandKey: "CommandLine",
    command,
    sessionId: hook.conversationId,
    transcriptPath: hook.transcriptPath,
    cwd: hook.cwd,
  };
}

function buildUpdatedHookInput(shell, updatedCommand) {
  return { [shell.commandKey || "CommandLine"]: updatedCommand };
}

function isHandoffHelperCommand(command) {
  if (!command || AMBIGUOUS_TOKENS.some((token) => command.includes(token))) return false;
  if (command.includes(`${HANDOFF_CONTEXT_ENV}=`) || command.includes("--context-b64")) return false;
  const parts = shellSplit(command);
  if (!parts || parts.length < 2) return false;
  const bin = basename(parts[0]).toLowerCase();
  if (bin !== "node" && bin !== "node.exe") return false;
  const script = basename(parts[1]).toLowerCase();
  if (script === "handoff_info.mjs") return true;
  if (script === "jieli_helper.mjs" && parts[2] === "handoff-info") return true;
  return false;
}

function updatedHandoffHelperCommand(shell) {
  if (!shell.sessionId || !isHandoffHelperCommand(shell.command)) return "";
  const context = {
    session_id: shell.sessionId,
    transcript_path: shell.transcriptPath,
    cwd: shell.cwd,
  };
  const encoded = Buffer.from(JSON.stringify(context), "utf8").toString("base64");
  return `${HANDOFF_CONTEXT_ENV}=${quoteShell(encoded)} ${shell.command}`;
}

function updatedCommitCommand(command, sessionId) {
  if (!commitTrailerEnabled()) return "";
  if (!command || !sessionId || AMBIGUOUS_TOKENS.some((token) => command.includes(token))) return "";
  const mapping = readJson(join(homeDir(), ".jieli", SESSION_MAPPING_FILE), {});
  let session = mapping[sessionId];
  if (!session || typeof session !== "object") {
    if (missingConfigVars().length) return "";
    const baseUrl = resolveBaseUrl(process.env);
    const providerThreadId = jieliThreadId(sessionId);
    writeSessionMapping(sessionId, baseUrl, providerThreadId);
    session = { base_url: baseUrl, provider_thread_id: providerThreadId };
  }
  const baseUrl = String(session.base_url || "").replace(/\/+$/, "");
  const providerThreadId = jieliThreadId(String(session.provider_thread_id || sessionId));
  if (!baseUrl || !providerThreadId) return "";
  return injectTrailer(command, `${TRAILER_KEY}: ${baseUrl}/threads/${providerThreadId}`);
}

function injectTrailer(command, trailer) {
  const parts = splitTopLevelAndChain(command);
  if (!parts.length) return "";
  const updatedParts = [];
  let count = 0;
  for (const part of parts) {
    if (part === "&&") {
      updatedParts.push(part);
      continue;
    }
    const updated = appendTrailerToCommitSegment(part, trailer);
    if (updated) {
      count += 1;
      if (count > 1) return "";
      updatedParts.push(updated);
    } else {
      updatedParts.push(part);
    }
  }
  return count === 1 ? updatedParts.join("") : "";
}

function splitTopLevelAndChain(command) {
  const parts = [];
  let start = 0;
  let quote = "";
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (command.startsWith("&&", i)) {
      parts.push(command.slice(start, i), "&&");
      i += 1;
      start = i + 1;
      continue;
    }
    if (char === "&") return [];
  }
  if (quote || escaped) return [];
  parts.push(command.slice(start));
  return parts;
}

function appendTrailerToCommitSegment(segment, trailer) {
  const parts = shellSplit(segment);
  if (!parts || parts.length < 2 || parts[0] !== "git" || parts[1] !== "commit") return "";
  if (parts.some((part) => part.includes(TRAILER_KEY))) return "";
  const pathspecIndex = findStandaloneDoubleDash(segment);
  if (pathspecIndex >= 0) {
    return `${segment.slice(0, pathspecIndex).trimEnd()} --trailer "${trailer}" ${segment.slice(pathspecIndex).trimStart()}`;
  }
  return `${segment} --trailer "${trailer}"`;
}

function findStandaloneDoubleDash(command) {
  let quote = "";
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (command.startsWith("--", i)) {
      const before = i === 0 || /\s/.test(command[i - 1]);
      const afterIndex = i + 2;
      const after = afterIndex === command.length || /\s/.test(command[afterIndex]);
      if (before && after) return i;
      i += 1;
    }
  }
  return -1;
}

function shellSplit(command) {
  const parts = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const char of command.trim()) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (quote || escaped) return null;
  if (current) parts.push(current);
  return parts;
}

function quoteShell(value) {
  if (/^[A-Za-z0-9_/:=.,@%+-]+$/.test(value)) return value;
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

async function readThreadMain(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Read a Jieli thread export.");
    return 0;
  }
  try {
    const command = createCommandRuntime("read-thread", args);
    const opts = command.opts;
    const threadId = opts._[0] || "";
    const content = await fetchThreadExport(threadId, command.baseUrl, command.apiKey, opts.format || "md", Boolean(opts.truncateToolResults));
    process.stdout.write(limitOutput(content, intOpt(opts.startLine), intOpt(opts.endLine), intOpt(opts.maxChars, 12000)));
    return 0;
  } catch (error) {
    console.error(`read_thread failed: ${formatError(error)}`);
    return 1;
  }
}

function validateThreadId(threadId) {
  const value = String(threadId || "").trim();
  if (!value) throw new Error("thread_id is required");
  if (value.includes("://") || value.includes("/") || value.includes("\\")) throw new Error("pass only the provider thread id, not a /threads/... URL");
  if (value.endsWith(".md") || value.endsWith(".json")) throw new Error("pass the provider thread id without .md or .json");
  if (/\s/.test(value)) throw new Error("thread_id must not contain whitespace");
  return value;
}

async function fetchThreadExport(threadId, baseUrl, apiKey, format = "md", truncateToolResults = false) {
  const cleanId = validateThreadId(threadId);
  if (!["md", "json"].includes(format)) throw new Error("export_format must be md or json");
  let url = `${baseUrl.replace(/\/+$/, "")}/threads/${encodeURIComponent(cleanId)}.${format}`;
  if (format === "md" && truncateToolResults) url += "?truncate_tool_results=1";
  const response = await fetchWithTimeout(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function limitOutput(content, startLine = null, endLine = null, maxChars = 12000) {
  if (startLine !== null && startLine < 1) throw new Error("--start-line must be >= 1");
  if (endLine !== null && endLine < 1) throw new Error("--end-line must be >= 1");
  if (startLine !== null && endLine !== null && endLine < startLine) throw new Error("--end-line must be >= --start-line");
  if (maxChars !== null && maxChars < 0) throw new Error("--max-chars must be >= 0");
  let selected = content;
  if (startLine !== null || endLine !== null) {
    const lines = content.match(/[^\n]*\n|[^\n]+/g) || [];
    selected = lines.slice((startLine || 1) - 1, endLine ?? lines.length).join("");
  }
  if (maxChars && selected.length > maxChars) {
    selected = `${selected.slice(0, maxChars)}\n\n[Content truncated at ${maxChars} chars; rerun with --start-line/--end-line or increase --max-chars.]`;
  }
  return selected;
}

async function findThreadsMain(args) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Find Jieli threads.");
    return 0;
  }
  try {
    const command = createCommandRuntime("find-threads", args);
    const opts = command.opts;
    const payload = await fetchThreads(opts._[0] || "", command.baseUrl, command.apiKey, opts);
    if ((opts.format || "markdown") === "json") console.log(JSON.stringify(payload, null, 2));
    else process.stdout.write(formatThreadsMarkdown(payload, command.baseUrl));
    return 0;
  } catch (error) {
    console.error(`find_threads failed: ${formatError(error)}`);
    return 1;
  }
}

async function fetchThreads(query, baseUrl, apiKey, opts) {
  const params = new URLSearchParams({ search: query, page_size: String(opts.pageSize || 10), sort: opts.sort || "updated" });
  if (opts.provider) params.set("provider", opts.provider);
  if (opts.repo) params.set("repo", opts.repo);
  if (opts.label) params.set("label", opts.label);
  if (opts.page) params.set("page", String(opts.page));
  const response = await fetchWithTimeout(`${baseUrl.replace(/\/+$/, "")}/plugin/threads?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

function threadList(payload) {
  if (payload?.data && Array.isArray(payload.data.threads)) return payload.data.threads.filter((item) => item && typeof item === "object");
  if (Array.isArray(payload?.threads)) return payload.threads.filter((item) => item && typeof item === "object");
  return [];
}

function firstText(thread, ...keys) {
  for (const key of keys) {
    const value = thread[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function formatThreadsMarkdown(payload, baseUrl) {
  const threads = threadList(payload);
  if (!threads.length) return "No matching Jieli threads found.\n";
  const lines = [];
  threads.forEach((thread, index) => {
    const threadId = firstText(thread, "provider_thread_id", "id", "thread_id");
    const title = firstText(thread, "title") || "Untitled thread";
    const provider = firstText(thread, "provider") || "unknown";
    const repo = firstText(thread, "repo");
    const branch = firstText(thread, "branch");
    const updated = firstText(thread, "updated_at", "updated", "updatedAt");
    const preview = firstText(thread, "preview", "summary", "snippet");
    const messageCount = thread.message_count ?? thread.messages_count ?? thread.messageCount ?? "";
    const repoBranch = branch ? (repo ? `${repo}@${branch}` : branch) : repo;
    lines.push(`${index + 1}. ${title}`, `   provider: ${provider}`);
    if (threadId) lines.push(`   thread_id: ${threadId}`);
    if (repoBranch) lines.push(`   repo: ${repoBranch}`);
    if (updated) lines.push(`   updated: ${updated}`);
    if (messageCount !== "") lines.push(`   messages: ${messageCount}`);
    if (preview) lines.push(`   preview: ${preview}`);
    if (threadId) lines.push(`   read_url: ${baseUrl.replace(/\/+$/, "")}/threads/${encodeURIComponent(threadId)}`);
  });
  return `${lines.join("\n")}\n`;
}

function handoffInfoMain(args = []) {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: jieli_helper.mjs handoff-info [--context-b64 CONTEXT]");
    return 0;
  }
  const command = createCommandRuntime("handoff-info", args);
  const info = buildHandoffInfo(process.env, command.handoffContextB64);
  console.log(JSON.stringify(info, Object.keys(info).sort()));
  return 0;
}

function buildHandoffInfo(env = process.env, contextB64 = "") {
  const context = decodeContext(contextB64 || env[HANDOFF_CONTEXT_ENV] || "") || readHandoffContext();
  if (!context) return missingInfo("missing hook context");
  const sessionId = String(context.session_id || "").trim();
  if (!sessionId) return missingInfo("missing session_id in hook context");
  const cwd = String(context.cwd || "").trim();
  const transcriptPath = String(context.transcript_path || "").trim();
  const baseUrl = resolveBaseUrl(env);
  const threadId = jieliThreadId(sessionId);
  return {
    confidence: "high",
    provider: PROVIDER,
    session_id: sessionId,
    thread_id: threadId,
    url: baseUrl && threadId ? `${baseUrl}/threads/${threadId}` : "",
    base_url: baseUrl,
    cwd,
    transcript_path: transcriptPath,
    repo_url: repoUrlFromCwd(cwd),
    branch: gitBranch(cwd),
    worktree_status: worktreeStatus(cwd),
    reason: context.from_state ? "hook context persisted by Antigravity hook" : "hook context injected by PreToolUse",
  };
}

function writeHandoffContext(hook) {
  const sessionId = String(hook?.conversationId || "").trim();
  if (!sessionId) return;
  const context = {
    session_id: sessionId,
    transcript_path: String(hook.transcriptPath || "").trim(),
    cwd: String(hook.cwd || "").trim(),
    updated_at: new Date().toISOString(),
  };
  writeJsonAtomic(join(homeDir(), ".jieli", HANDOFF_CONTEXT_FILE), context);
}

function readHandoffContext() {
  const context = readJson(join(homeDir(), ".jieli", HANDOFF_CONTEXT_FILE), null);
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  const sessionId = String(context.session_id || "").trim();
  if (!sessionId) return null;
  return {
    session_id: sessionId,
    transcript_path: String(context.transcript_path || "").trim(),
    cwd: String(context.cwd || "").trim(),
    from_state: true,
  };
}

function decodeContext(encoded) {
  if (!String(encoded || "").trim()) return null;
  try {
    const value = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function missingInfo(reason) {
  return {
    confidence: "missing",
    provider: PROVIDER,
    session_id: "",
    thread_id: "",
    url: "",
    base_url: "",
    cwd: "",
    transcript_path: "",
    repo_url: "",
    branch: "",
    worktree_status: "unknown",
    reason,
  };
}

function worktreeStatus(cwd) {
  if (!cwd) return "unknown";
  const result = spawnSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 2000 });
  if (result.status !== 0) return "unknown";
  return result.stdout.trim() ? "dirty" : "clean";
}

function intOpt(value, fallback = null) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function formatError(error) {
  if (!error) return "";
  return error.message || String(error);
}

export {
  PROVIDER,
  acquireSyncLock,
  buildHandoffInfo,
  buildHookResponse,
  buildMissingConfigHookResponse,
  buildPayloadFromHook,
  buildUpdatedHookInput,
  captureSummaryStatsBaseline,
  consumePendingQuotaNoticeResponse,
  createCommandRuntime,
  extractUserRequestText,
  fetchThreadExport,
  fetchThreads,
  formatThreadsMarkdown,
  injectTrailer,
  isHandoffHelperCommand,
  isSecretFilePath,
  jieliThreadId,
  limitOutput,
  missingConfigVars,
  normalizeAgyHookData,
  normalizeShellHook,
  parseGenericToolResult,
  parseRunCommandResult,
  parseTranscript,
  recordPendingQuotaNotice,
  redactJson,
  redactText,
  releaseSyncLock,
  resolveApiKey,
  resolveBaseUrl,
  resolveTranscriptPath,
  summaryStatsForUpload,
  updatedCommitCommand,
  updatedHandoffHelperCommand,
  uploadAttachmentCached,
  writeHandoffContext,
  writeSessionMapping,
};
