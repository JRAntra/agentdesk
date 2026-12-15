import { build } from "esbuild";
import { copyFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
mkdirSync("dist", { recursive: true });
await build({
  absWorkingDir: process.cwd(),
  entryPoints: ["app.jsx"],
  bundle: true,
  minify: true,
  outfile: "dist/app.js",
  platform: "browser",
  target: "safari16",
  define: { "process.env.NODE_ENV": '"production"' },
});
copyFileSync("index.html", "dist/index.html");
