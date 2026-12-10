import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";

export const MAX_MEMORY_FILE_BYTES = 512 * 1024;
const MEMORY_LOCK_TTL_SECONDS = 60;
const MEMORY_LOCK_WAIT_MS = 3000;
const MEMORY_LOCK_POLL_MS = 50;
const DEVICE_ID_FILE = "device-id.json";
const MEMORY_MANIFEST_FILE = "memory-manifest.json";

export function normalizeRepoFromUrl(rawUrl) {
  let value = String(rawUrl || "").trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!value) return null;

  let host = "";
  let pathPart = "";
  if (value.includes("://")) {
    try {
      const parsed = new URL(value);
      if (!["http:", "https:", "ssh:", "git:"].includes(parsed.protocol)) return null;
      host = parsed.host;
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    const colonIdx = value.indexOf(":");
    if (colonIdx <= 0 || value.slice(0, colonIdx).includes("/")) return null;
    host = value.slice(0, colonIdx);
    const atIdx = host.lastIndexOf("@");
    if (atIdx >= 0) host = host.slice(atIdx + 1);
    pathPart = value.slice(colonIdx + 1);
  }

  const repo = validRepoPath(pathPart);
  if (!host || !repo) return null;
  const repoUrl = `https://${host}/${repo}`;
  return {
    host: host.toLowerCase(),
    repo,
    repoUrl,
    canonicalKey: `${host.toLowerCase()}/${repo.toLowerCase()}`,
  };
}

export function validRepoPath(raw) {
  const cleaned = String(raw || "").trim().replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return "";
  for (const part of parts) {
    if (part === "." || part === ".." || !/^[A-Za-z0-9_.-]+$/.test(part)) return "";
  }
  return parts.join("/");
}

function gitRun(cwd, args) {
  const result = spawnSync("git", args, { cwd: cwd || undefined, encoding: "utf8", timeout: 2000 });
  return result.status === 0 ? result.stdout.trim() : "";
}

export function resolveGitRepoIdentity(cwd, branch = "") {
  const targetCwd = String(cwd || "").trim();
  if (!targetCwd || !existsSync(targetCwd)) {
    return { status: "missing", reason: "cwd_missing" };
  }
  const topLevel = gitRun(targetCwd, ["rev-parse", "--show-toplevel"]);
  if (!topLevel) {
    return { status: "missing", reason: "not_git_repo" };
  }
  const rawCommonDir = gitRun(targetCwd, ["rev-parse", "--git-common-dir"]);
  let commonDir = "";
  if (rawCommonDir) {
    const resolvedCommon = isAbsolute(rawCommonDir) ? rawCommonDir : resolve(targetCwd, rawCommonDir);
    try {
      commonDir = realpathSync(resolvedCommon);
    } catch {
      commonDir = resolvedCommon;
    }
  }
  let realTopLevel = topLevel;
  try {
    realTopLevel = realpathSync(topLevel);
  } catch {
    // keep topLevel
  }

  const remoteNames = gitRun(targetCwd, ["remote"])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const uniqueRepos = new Map();
  const remotes = new Map();
  for (const name of remoteNames) {
    const remoteUrl = gitRun(targetCwd, ["config", "--get", `remote.${name}.url`]);
    const parsed = normalizeRepoFromUrl(remoteUrl);
    if (parsed) {
      const identity = { ...parsed, remoteName: name };
      uniqueRepos.set(parsed.canonicalKey, identity);
      remotes.set(name, identity);
    }
  }
  const checkout = { topLevel: realTopLevel, commonDir, repositories: [...uniqueRepos.values()] };
  const branchName = String(branch || "").replace(/^refs\/heads\//, "");
  const upstream = branchName && gitRun(targetCwd, ["config", "--get", `branch.${branchName}.merge`])
    ? gitRun(targetCwd, ["config", "--get", `branch.${branchName}.remote`]) : "";
  if (upstream && upstream !== ".") {
    const identity = remotes.get(upstream);
    return identity ? { status: "ok", ...checkout, ...identity } : { status: "ambiguous", reason: "invalid_tracking_remote", ...checkout };
  }
  if (uniqueRepos.size === 1) {
    return { status: "ok", ...checkout, ...checkout.repositories[0] };
  }
  if (uniqueRepos.size > 1) {
    return { status: "ambiguous", reason: "multiple_repos_without_tracking_remote", ...checkout };
  }
  return { status: "missing", reason: "no_git_remote", ...checkout };
}

export function getOrCreateDeviceId(home = homedir()) {
  const override = String(process.env.JIELI_DEVICE_ID || "").trim();
  if (override) return override;
  const filePath = join(home, ".jieli", DEVICE_ID_FILE);
  const existing = readJsonSafe(filePath, {});
  if (typeof existing.device_id === "string" && existing.device_id.trim()) {
    return existing.device_id.trim();
  }
  const deviceId = randomUUID();
  writeJsonAtomicSafe(filePath, { device_id: deviceId, created_at: new Date().toISOString() });
  return deviceId;
}

export function computeSourceId(provider, canonicalRootKey, home = homedir()) {
  const deviceId = getOrCreateDeviceId(home);
  return createHash("sha256")
    .update(`${deviceId}|${provider}|${canonicalRootKey}`)
    .digest("hex")
    .slice(0, 24);
}

export function manifestScopeKey(baseUrl, apiKey) {
  const normalizedUrl = String(baseUrl || "").trim().replace(/\/+$/, "");
  const accountFingerprint = createHash("sha256").update(String(apiKey || "")).digest("hex").slice(0, 16);
  return createHash("sha256").update(`${normalizedUrl}|${accountFingerprint}`).digest("hex").slice(0, 32);
}

export function isPathInside(targetPath, rootPath) {
  const rel = relative(rootPath, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function collectRegularMarkdownFiles(rootDir, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_MEMORY_FILE_BYTES;
  const recursive = options.recursive !== false;
  const files = [];
  const skipped = [];

  if (!rootDir || !existsSync(rootDir)) {
    return { files, skipped, realRoot: "" };
  }
  let realRoot = "";
  try {
    realRoot = realpathSync(rootDir);
  } catch {
    return { files, skipped, realRoot: "" };
  }

  const walk = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      let lst;
      try {
        lst = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        let escaped = true;
        try {
          const target = realpathSync(fullPath);
          escaped = !isPathInside(target, realRoot);
        } catch {
          escaped = true;
        }
        skipped.push({
          relativePath: relative(realRoot, fullPath).split(sep).join("/"),
          reason: escaped ? "symlink_escape" : "symlink_rejected",
        });
        continue;
      }
      if (lst.isDirectory()) {
        if (recursive) walk(fullPath);
        continue;
      }
      if (!lst.isFile()) {
        continue;
      }
      if (extname(entry.name).toLowerCase() !== ".md") {
        continue;
      }
      const relPath = relative(realRoot, fullPath).split(sep).join("/");
      if (!relPath || relPath.startsWith("..")) {
        skipped.push({ relativePath: entry.name, reason: "path_outside_root" });
        continue;
      }
      if (lst.size > maxBytes) {
        skipped.push({
          relativePath: relPath,
          reason: "file_too_large",
          size: lst.size,
          maxBytes,
          signature: `${lst.dev}:${lst.ino}:${lst.size}:${lst.mtimeMs}:${lst.ctimeMs}`,
        });
        continue;
      }
      if (options.metadataOnly) {
        files.push({ fullPath, relativePath: relPath, mtimeMs: Math.floor(lst.mtimeMs), signature: `${lst.dev}:${lst.ino}:${lst.size}:${lst.mtimeMs}:${lst.ctimeMs}` });
        continue;
      }
      let content = "";
      try {
        content = readFileSync(fullPath, "utf8");
      } catch {
        skipped.push({ relativePath: relPath, reason: "read_error" });
        continue;
      }
      if (!content.trim()) {
        skipped.push({ relativePath: relPath, reason: "empty_file" });
        continue;
      }
      files.push({
        fullPath,
        relativePath: relPath,
        content,
        mtimeMs: Math.floor(lst.mtimeMs || Date.now()),
        size: lst.size,
      });
    }
  };

  walk(realRoot);
  return { files, skipped, realRoot };
}

export function readRegularFileSafe(fullPath, expectedSignature = "", maxBytes = MAX_MEMORY_FILE_BYTES) {
  let fd;
  try {
    const flags = (constants.O_RDONLY || 0) | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    fd = openSync(fullPath, flags);
    const matches = () => {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) return false;
      if (expectedSignature) {
        return expectedSignature === `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      }
      return true;
    };
    if (!matches()) return null;
    const content = readFileSync(fd, "utf8");
    return matches() ? content : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function readHeadLinesBounded(filePath, options = {}, onLine = null) {
  const maxLines = Number.isInteger(options.maxLines) && options.maxLines > 0 ? options.maxLines : 40;
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 256 * 1024;
  let fd;
  try {
    const flags = (constants.O_RDONLY || 0) | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return onLine ? null : [];

    const chunkSize = Math.min(8192, maxBytes);
    const buffer = Buffer.allocUnsafe(chunkSize);
    const decoder = new StringDecoder("utf8");
    const collected = onLine ? null : [];
    let bytesReadTotal = 0;
    let linesSeen = 0;
    let carry = "";

    while (bytesReadTotal < maxBytes && linesSeen < maxLines) {
      const toRead = Math.min(chunkSize, maxBytes - bytesReadTotal);
      const n = readSync(fd, buffer, 0, toRead, null);
      if (n <= 0) break;
      bytesReadTotal += n;
      carry += decoder.write(buffer.subarray(0, n));

      let nlIdx = carry.indexOf("\n");
      while (nlIdx >= 0 && linesSeen < maxLines) {
        const line = carry.slice(0, nlIdx).replace(/\r$/, "");
        carry = carry.slice(nlIdx + 1);
        linesSeen += 1;
        if (onLine) {
          const hit = onLine(line);
          if (hit !== undefined && hit !== null) return hit;
        } else {
          collected.push(line);
        }
        nlIdx = carry.indexOf("\n");
      }
    }

    if (linesSeen < maxLines) {
      carry += decoder.end();
      const remaining = carry.replace(/\r$/, "");
      if (remaining) {
        if (onLine) {
          const hit = onLine(remaining);
          if (hit !== undefined && hit !== null) return hit;
        } else {
          collected.push(remaining);
        }
      }
    }
    return onLine ? null : collected;
  } catch {
    return onLine ? null : [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export function parseMarkdownFrontmatter(raw) {
  const normalized = String(raw || "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { fields: {}, metadata: {}, body: normalized };
  }
  const rest = normalized.slice(4);
  const endIdx = rest.indexOf("\n---");
  if (endIdx < 0) {
    return { fields: {}, metadata: {}, body: normalized };
  }
  const headerBlock = rest.slice(0, endIdx);
  let body = rest.slice(endIdx + 4);
  if (body.startsWith("\n")) body = body.slice(1);

  const fields = {};
  const metadata = {};
  let inMetadata = false;
  for (const line of headerBlock.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const isIndented = /^[ \t]+/.test(line);
    if (!isIndented) {
      inMetadata = false;
      const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!match) continue;
      const key = match[1].trim();
      const val = stripQuotes(match[2].trim());
      if (key === "metadata" && !val) {
        inMetadata = true;
      } else {
        fields[key] = val;
      }
    } else if (inMetadata) {
      const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (!match) continue;
      metadata[match[1].trim()] = stripQuotes(match[2].trim());
    }
  }
  return { fields, metadata, body };
}

export function parseCodexRolloutSummary(raw) {
  const normalized = String(raw || "").replace(/\r\n/g, "\n");
  const parsedFm = parseMarkdownFrontmatter(normalized);
  const headers = {};
  let body = normalized;

  if (Object.keys(parsedFm.fields).length > 0) {
    for (const [k, v] of Object.entries(parsedFm.fields)) {
      headers[k.toLowerCase()] = v;
    }
    body = parsedFm.body;
  } else {
    // Parse all leading metadata lines (bare "key: value", bulleted "- key: value",
    // or bolded "**key**: value") until the first blank line or Markdown heading.
    const lines = normalized.split("\n");
    let headerEnd = 0;
    let foundHeader = false;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        headerEnd = i + 1;
        break;
      }
      if (trimmed.startsWith("#")) {
        headerEnd = i;
        break;
      }
      const match = /^(?:[-*]\s+)?(?:\*\*|__)?([a-zA-Z0-9_.-]+)(?:\*\*|__)?\s*:\s*(.*)$/.exec(trimmed);
      if (!match) {
        if (!foundHeader) headerEnd = 0;
        else headerEnd = i;
        break;
      }
      foundHeader = true;
      headers[match[1].toLowerCase()] = stripQuotes(match[2].trim());
      headerEnd = i + 1;
    }
    if (foundHeader) {
      body = lines.slice(headerEnd).join("\n").trimStart();
    }
  }

  // Strip all local-path header variants (bare, bulleted, bolded) for rollout_path and cwd.
  const cleanedLines = body
    .split("\n")
    .filter((line) => !/^\s*(?:[-*]\s+)?(?:\*\*|__)?(?:rollout_path|cwd)(?:\*\*|__)?\s*:/i.test(line));
  const sanitizedBody = cleanedLines.join("\n").trim();

  return {
    threadId: String(headers.thread_id || "").trim(),
    updatedAt: String(headers.updated_at || "").trim(),
    rolloutPath: String(headers.rollout_path || "").trim(),
    cwd: String(headers.cwd || "").trim(),
    gitBranch: String(headers.git_branch || headers.branch || "").trim(),
    title: String(headers.title || "").trim(),
    sanitizedBody,
  };
}

export async function acquireMemorySourceLock(sourceId, home = homedir()) {
  const safe = String(sourceId || "default").replace(/[^A-Za-z0-9_-]/g, "");
  const lockPath = join(home, ".jieli", `memory-lock-${safe}.lock`);
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + MEMORY_LOCK_WAIT_MS;
  while (true) {
    try {
      if (existsSync(lockPath) && Date.now() / 1000 - statSync(lockPath).mtimeMs / 1000 > MEMORY_LOCK_TTL_SECONDS) {
        unlinkSync(lockPath);
      }
    } catch {
      // ignore stale cleanup race
    }
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, timestamp: Date.now() / 1000 }));
      closeSync(fd);
      return { acquired: true, path: lockPath };
    } catch {
      if (Date.now() >= deadline) {
        return { acquired: false, path: lockPath };
      }
      await new Promise((r) => setTimeout(r, MEMORY_LOCK_POLL_MS));
    }
  }
}

export function releaseMemorySourceLock(lock) {
  if (!lock?.acquired || !lock.path) return;
  try {
    unlinkSync(lock.path);
  } catch {
    // ignore unlink race
  }
}

export async function uploadMemoryPayload(payload, baseUrl, apiKey, fetchFn = defaultFetchWithTimeout) {
  const response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/plugin/memories/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    let body = "";
    try {
      body = await response.text();
    } catch {
      // ignore
    }
    throw new Error(`HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ""}`);
  }
  const parsed = await response.json();
  const publicId = parsed?.data?.public_id || parsed?.public_id || "";
  if (!publicId) {
    throw new Error("memory upload response missing public_id");
  }
  return parsed?.data || parsed;
}

export async function syncMemoryCandidates({
  provider,
  sourceId,
  baseUrl,
  apiKey,
  candidates,
  collectCandidates,
  home = homedir(),
  redactText = (value) => String(value || ""),
  log = () => {},
  uploadFn = uploadMemoryPayload,
}) {
  if (!collectCandidates && (!Array.isArray(candidates) || candidates.length === 0)) {
    return { uploaded: 0, skippedUnchanged: 0, errors: 0 };
  }
  const lock = await acquireMemorySourceLock(`${provider}-${sourceId}`, home);
  if (!lock.acquired) {
    log(`memory skip ${provider}: source_lock_busy`);
    return { uploaded: 0, skippedUnchanged: 0, errors: 0, locked: true };
  }

  let uploaded = 0;
  let skippedUnchanged = 0;
  let errors = 0;

  try {
    const scopeKey = manifestScopeKey(baseUrl, apiKey);
    const safeSource = String(sourceId || "default").replace(/[^A-Za-z0-9_-]/g, "");
    const manifestPath = join(home, ".jieli", "memory-manifests", `${scopeKey}-${provider}-${safeSource}.json`);
    const scope = readJsonSafe(manifestPath, {});
    const uploadedPaths = new Set(Object.values(scope).filter(item => item?.public_id).map(item => item.relative_path));
    const oversizedLogs =
      scope.__oversized_logs && typeof scope.__oversized_logs === "object" && !Array.isArray(scope.__oversized_logs)
        ? { ...scope.__oversized_logs }
        : {};
    let dirty = false;

    const hasPreviousSyncedVersion = (relativePath, repo = "") => {
      if (repo) {
        const key = `${repo.toLowerCase()}|${provider}|${sourceId}|${relativePath}`;
        if (scope[key]?.public_id) return true;
      }
      for (const [key, entry] of Object.entries(scope)) {
        if (key.startsWith("__") || !entry || typeof entry !== "object") continue;
        if (entry.relative_path === relativePath && entry.provider === provider && entry.source_id === sourceId && entry.public_id) {
          return true;
        }
      }
      return false;
    };

    const reportSkipped = (item, repo = "") => {
      if (!item || !item.relativePath) return;
      if (item.reason === "file_too_large") {
        const sig = item.signature || `${item.size || 0}:${item.maxBytes || MAX_MEMORY_FILE_BYTES}`;
        if (oversizedLogs[item.relativePath] === sig) {
          return;
        }
        oversizedLogs[item.relativePath] = sig;
        scope.__oversized_logs = oversizedLogs;
        dirty = true;
        const statusNote = hasPreviousSyncedVersion(item.relativePath, repo) ? "previous_version_kept" : "not_uploaded";
        const details =
          Number.isFinite(item.size) && Number.isFinite(item.maxBytes)
            ? ` (${item.size} bytes > ${item.maxBytes} bytes limit, ${statusNote})`
            : ` (${statusNote})`;
        log(`memory skip ${provider} ${item.relativePath}: file_too_large${details}`);
        return;
      }
      log(`memory skip ${provider} ${item.relativePath}: ${item.reason}`);
    };

    const resolvedCandidates =
      typeof collectCandidates === "function" ? await collectCandidates({ reportSkipped }) : candidates;

    for (const candidate of resolvedCandidates) {
      const entryKey = `${candidate.repo.toLowerCase()}|${provider}|${sourceId}|${candidate.relativePath}`;
      const existing = scope[entryKey];
      if (!existing?.public_id && uploadedPaths.has(candidate.relativePath)) {
        reportSkipped({ relativePath: candidate.relativePath, reason: "previously_uploaded_under_other_repo" });
        continue;
      }
      if (candidate.signature && existing?.public_id && existing.signature === candidate.signature) {
        if (Object.prototype.hasOwnProperty.call(oversizedLogs, candidate.relativePath)) {
          delete oversizedLogs[candidate.relativePath];
          scope.__oversized_logs = oversizedLogs;
          dirty = true;
        }
        skippedUnchanged += 1;
        continue;
      }
      const redactedContent = redactText(candidate.readContent ? candidate.readContent() : candidate.content);
      if (!redactedContent.trim()) continue;
      const redactedTitle = candidate.title ? redactText(candidate.title) : "";
      const redactedSummary = candidate.summary ? redactText(candidate.summary) : "";
      const redactedMemoryType = candidate.memoryType ? redactText(candidate.memoryType) : "";
      const kind = candidate.kind || "topic";
      const originId = candidate.originProviderThreadId || "";
      const contentHash = createHash("sha256").update(redactedContent).digest("hex");
      const syncHash = createHash("sha256")
        .update(JSON.stringify([contentHash, kind, redactedMemoryType, redactedTitle, redactedSummary, originId]))
        .digest("hex");
      if (existing && (existing.sync_hash || existing.content_hash) === syncHash && existing.public_id) {
        if (candidate.signature) { existing.signature = candidate.signature; dirty = true; }
        if (Object.prototype.hasOwnProperty.call(oversizedLogs, candidate.relativePath)) {
          delete oversizedLogs[candidate.relativePath];
          scope.__oversized_logs = oversizedLogs;
          dirty = true;
        }
        skippedUnchanged += 1;
        continue;
      }

      const payload = {
        provider,
        repo: candidate.repo,
        repo_url: candidate.repoUrl || "",
        source_id: sourceId,
        relative_path: candidate.relativePath,
        kind,
        memory_type: redactedMemoryType,
        title: redactedTitle,
        summary: redactedSummary,
        content: redactedContent,
        origin_provider_thread_id: originId,
        source_updated_at_ms: candidate.sourceUpdatedAtMs || 0,
      };

      try {
        const result = await uploadFn(payload, baseUrl, apiKey);
        if (result?.stale_ignored) {
          log(`memory skip ${provider} ${candidate.relativePath}: stale_ignored`);
          continue;
        }
        scope[entryKey] = {
          public_id: result.public_id,
          content_hash: result.content_hash || contentHash,
          sync_hash: syncHash,
          signature: candidate.signature,
          repo: candidate.repo,
          provider,
          source_id: sourceId,
          relative_path: candidate.relativePath,
          synced_at: new Date().toISOString(),
        };
        if (Object.prototype.hasOwnProperty.call(oversizedLogs, candidate.relativePath)) {
          delete oversizedLogs[candidate.relativePath];
          scope.__oversized_logs = oversizedLogs;
        }
        dirty = true;
        uploaded += 1;
        uploadedPaths.add(candidate.relativePath);
      } catch (error) {
        errors += 1;
        log(`memory upload ${provider} ${candidate.relativePath}: ${error?.message || String(error)}`);
      }
    }

    if (dirty) {
      writeJsonAtomicSafe(manifestPath, scope);
    }
  } finally {
    releaseMemorySourceLock(lock);
  }

  return { uploaded, skippedUnchanged, errors };
}

export function encodeClaudeProjectPath(projectPath) {
  return String(projectPath || "").replace(/[^A-Za-z0-9-]/g, "-");
}

export function deriveStemTitle(relativePath) {
  const base = basename(String(relativePath || ""));
  return base.replace(/\.md$/i, "") || base;
}

function stripQuotes(value) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

export function readJsonSafe(filePath, fallback = {}) {
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const value = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomicSafe(filePath, value, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode });
  renameSync(tmpPath, filePath);
}

async function defaultFetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
