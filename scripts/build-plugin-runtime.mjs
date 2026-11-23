import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);

export async function buildPluginRuntime(plugin) {
  const scripts = new URL(`plugins/${plugin}/scripts/`, root);
  for (const [source, destination, from, to] of [
    ["git-blame.mjs", "git_blame.mjs", "./git-provenance.mjs", "./git_provenance.mjs"],
    ["git-provenance.mjs", "git_provenance.mjs", "./shell-commands.mjs", "./shell_commands.mjs"],
    ["shell-commands.mjs", "shell_commands.mjs", 'from "unbash"', 'from "./vendor/unbash.mjs"'],
  ]) {
    const content = readFileSync(new URL(source, import.meta.url), "utf8");
    writeFileSync(new URL(destination, scripts), content.replace(from, to));
  }
  const vendor = new URL("vendor/", scripts);
  mkdirSync(vendor, { recursive: true });
  await build({
    stdin: { contents: 'export { parse, forEachChild } from "unbash";', resolveDir: fileURLToPath(root) },
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    minify: true,
    outfile: fileURLToPath(new URL("unbash.mjs", vendor)),
  });
  copyFileSync(new URL("node_modules/unbash/LICENSE", root), new URL("unbash.LICENSE", vendor));
}
