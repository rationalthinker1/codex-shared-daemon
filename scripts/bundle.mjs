import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";

await build({
  entryPoints: { extension: "src/extension.ts", bridge: "src/bridge.ts" },
  outdir: "build",
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  mainFields: ["module", "main"],
  target: "node20",
  format: "cjs",
  external: ["vscode"],
  define: {
    "process.env.WS_NO_BUFFER_UTIL": '"1"',
    "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
  },
});

const ws = await readFile("node_modules/ws/LICENSE", "utf8");
const jsonc = await readFile("node_modules/jsonc-parser/LICENSE.md", "utf8");
await writeFile("build/THIRD_PARTY_NOTICES.txt", `ws\n\n${ws}\n\njsonc-parser\n\n${jsonc}`);
