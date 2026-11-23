import { build } from "esbuild";
import { statSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildPluginRuntime } from "./build-plugin-runtime.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
for (const plugin of ["codex", "claude-code"]) await buildPluginRuntime(plugin);
const output = new URL("../dist/jieli-sync.mjs", import.meta.url);
await build({
  absWorkingDir: root,
  entryPoints: ["scripts/history-sync.mjs"],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  minify: true,
  outfile: fileURLToPath(output),
  banner: { js: `/*! unbash 6.0.4\n${readFileSync(new URL('../node_modules/unbash/LICENSE', import.meta.url), 'utf8')}*/` },
  // Both standalone plugins carry a parser; the combined history tool needs one.
  plugins: [{
    name: "shared-shell-parser",
    setup(builder) {
      builder.onResolve({ filter: /^\.\/vendor\/unbash\.mjs$/ }, () => ({
        path: fileURLToPath(import.meta.resolve("unbash")),
      }));
    },
  }],
  define: {
    JIELI_HISTORY_BUNDLE: "true",
  },
});
console.log(`Built dist/jieli-sync.mjs (${statSync(output).size} bytes)`);
