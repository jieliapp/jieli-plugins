#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { buildPluginRuntime } from "./build-plugin-runtime.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const pluginDir = join(repoRoot, "plugins", "antigravity");
const distDir = join(repoRoot, "dist");
const zipPath = join(distDir, "jieli-antigravity.zip");
const shaPath = join(distDir, "jieli-antigravity.zip.sha256");
const marketplacePath = join(repoRoot, ".antigravity-plugin", "marketplace.json");
const defaultZipUrl = "https://jieli.app/jieli-antigravity.zip";

const EXCLUDE_NAMES = new Set(["tests", ".DS_Store", "__pycache__"]);

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(dir, base = dir, out = []) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (EXCLUDE_NAMES.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, base, out);
    } else if (entry.isFile()) {
      out.push({ full, rel: relative(base, full).replace(/\\/g, "/") });
    }
  }
  return out;
}

function buildDeterministicZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { full, rel } of files) {
    const raw = readFileSync(full);
    const compressed = deflateRawSync(raw, { level: 9 });
    const useDeflate = compressed.length < raw.length;
    const data = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const nameBuf = Buffer.from(rel, "utf8");
    const mode = (statSync(full).mode & 0o777) || 0o644;
    const externalAttr = ((0o100000 | mode) << 16) >>> 0;

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time (deterministic)
    local.writeUInt16LE(0x0021, 12); // mod date 1980-01-01 (deterministic)
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // UNIX + 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(externalAttr, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

await buildPluginRuntime("antigravity");
const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"));
const files = collectFiles(pluginDir);
const zipBytes = buildDeterministicZip(files);
const sha256 = createHash("sha256").update(zipBytes).digest("hex");

mkdirSync(distDir, { recursive: true });
writeFileSync(zipPath, zipBytes);
writeFileSync(shaPath, `${sha256}  jieli-antigravity.zip\n`, "utf8");

mkdirSync(dirname(marketplacePath), { recursive: true });
const marketplace = {
  name: "jieliapp",
  plugins: [
    {
      name: manifest.name,
      displayName: manifest.displayName || manifest.name,
      version: manifest.version,
      description: manifest.description || "",
      author: manifest.author,
      homepage: manifest.homepage,
      repository: manifest.repository,
      source: {
        url: process.env.JIELI_AGY_ZIP_URL || defaultZipUrl,
        sha256,
      },
    },
  ],
};
writeFileSync(marketplacePath, `${JSON.stringify(marketplace, null, 2)}\n`, "utf8");

console.log(`Built dist/jieli-antigravity.zip (${zipBytes.length} bytes, sha256=${sha256})`);
