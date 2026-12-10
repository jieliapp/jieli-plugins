export function parseReadArgs(opts) {
  const target = String(opts._?.[0] || "").trim();
  if (!target) throw new Error("target URL or ID is required");
  if (/\s/.test(target)) throw new Error("target must not contain whitespace");
  const format = String(opts.format || "md").trim().toLowerCase();
  if (!["md", "json"].includes(format)) throw new Error("--format must be md or json");
  const type = String(opts.type || "").trim().toLowerCase();
  if (type && !["thread", "memory"].includes(type)) throw new Error("--type must be thread or memory");
  return {
    target,
    format,
    type,
    repo: String(opts.repo || "").trim(),
    truncateToolResults: Boolean(opts.truncateToolResults),
  };
}

export async function fetchUnifiedFind(query, baseUrl, apiKey, opts = {}, fetchFn = defaultFetchWithTimeout) {
  const type = String(opts.type || "").trim().toLowerCase();
  if (type && !["all", "thread", "memory"].includes(type)) {
    throw new Error("--type must be thread or memory");
  }
  const params = new URLSearchParams({
    q: String(query || ""),
    page_size: String(opts.pageSize || 10),
  });
  if (opts.provider) params.set("provider", String(opts.provider));
  if (opts.repo) params.set("repo", String(opts.repo));
  if (type) params.set("type", type);
  if (opts.label) params.set("label", String(opts.label));
  if (opts.page) params.set("page", String(opts.page));
  if (opts.sort) params.set("sort", String(opts.sort));

  const response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/plugin/find?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    throw new Error(await formatErrorResponse(response));
  }
  return response.json();
}

export async function fetchUnifiedRead(target, baseUrl, apiKey, opts = {}, fetchFn = defaultFetchWithTimeout) {
  const parsed = parseReadArgs({ ...opts, _: [target] });
  const params = new URLSearchParams({
    id: parsed.target,
    format: parsed.format,
  });
  if (parsed.type) params.set("type", parsed.type);
  if (parsed.repo) params.set("repo", parsed.repo);
  if (parsed.format === "md" && parsed.truncateToolResults) {
    params.set("truncate_tool_results", "1");
  }

  const response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/plugin/read?${params}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    throw new Error(await formatErrorResponse(response));
  }
  const mediaType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const expected = parsed.format === "json" ? "application/json" : "text/markdown";
  if (mediaType !== expected) throw new Error(`Unexpected response type ${mediaType || "(missing)"} from /plugin/read; expected ${expected}. Check the Jieli server version and base URL.`);
  return response.text();
}

export function formatUnifiedFindMarkdown(payload, baseUrl) {
  const items = extractFindItems(payload);
  if (!items.length) return "No matching Jieli threads or memories found.\n";
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const lines = [];
  items.forEach((item, index) => {
    const type = firstText(item, "type") || "thread";
    const kind = firstText(item, "kind");
    const id = firstText(item, "id", "public_id", "provider_thread_id", "thread_id");
    const title = firstText(item, "title") || (type === "memory" ? "Untitled memory" : "Untitled thread");
    const provider = firstText(item, "provider") || "unknown";
    const repo = firstText(item, "repo");
    const branch = firstText(item, "branch");
    const relPath = firstText(item, "relative_path");
    const updated = firstText(item, "updated_at", "content_updated_at", "updated", "updatedAt");
    const snippet = firstText(item, "snippet", "preview", "summary");
    const relUrl = firstText(item, "url") || (id ? `/${type === "memory" ? "memories" : "threads"}/${encodeURIComponent(id)}` : "");
    const typeLabel = kind ? `${type}:${kind}` : type;
    const repoBranch = branch ? (repo ? `${repo}@${branch}` : branch) : repo;

    lines.push(`${index + 1}. [${typeLabel}] ${title}`);
    lines.push(`   type: ${type}`);
    if (kind) lines.push(`   kind: ${kind}`);
    if (id) lines.push(`   id: ${id}`);
    lines.push(`   provider: ${provider}`);
    if (repoBranch) lines.push(`   repo: ${repoBranch}`);
    if (relPath) lines.push(`   path: ${relPath}`);
    if (updated) lines.push(`   updated: ${updated}`);
    if (type === "thread" && item.message_count != null) lines.push(`   messages: ${item.message_count}`);
    if (snippet) lines.push(`   snippet: ${snippet}`);
    if (relUrl) lines.push(`   read_url: ${base}${relUrl}`);
  });
  const data = payload?.data || payload || {};
  const total = Number.isFinite(Number(data.total)) ? Number(data.total) : items.length;
  const page = Number.isFinite(Number(data.page)) && Number(data.page) > 0 ? Number(data.page) : 1;
  if (data.has_more || total > items.length) {
    const moreHint = data.has_more ? `; rerun with --page ${page + 1} for more` : "";
    lines.push("", `Page ${page} (${items.length} shown of ${total} total${moreHint}).`);
  }
  return `${lines.join("\n")}\n`;
}

function extractFindItems(payload) {
  if (payload?.data && Array.isArray(payload.data.items)) {
    return payload.data.items.filter((item) => item && typeof item === "object");
  }
  if (Array.isArray(payload?.items)) {
    return payload.items.filter((item) => item && typeof item === "object");
  }
  if (payload?.data && Array.isArray(payload.data.threads)) {
    return payload.data.threads
      .filter((item) => item && typeof item === "object")
      .map((item) => ({ ...item, type: "thread" }));
  }
  return [];
}

function firstText(obj, ...keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

async function formatErrorResponse(response) {
  let detail = "";
  try {
    const raw = await response.text();
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.message === "string" && parsed.message.trim()) {
          detail = parsed.message.trim();
        }
      } catch {
        detail = raw.trim().slice(0, 300);
      }
    }
  } catch {
    // ignore body read errors
  }
  return detail ? `HTTP ${response.status}: ${detail}` : `HTTP ${response.status}`;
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
