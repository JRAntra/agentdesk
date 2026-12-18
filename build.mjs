// Bundles ui/ into dist/ (index.html, app.js, app.css).
import { build } from "esbuild";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { sourceManifest } from "./src/build-source.mjs";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
mkdirSync("dist", { recursive: true });
await build({ entryPoints: ["ui/app.jsx"], bundle: true, minify: true, outfile: "dist/app.js", platform: "browser", target: "safari16", jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning" });
copyFileSync("ui/index.html", "dist/index.html");
writeFileSync("dist/build-sources.json", JSON.stringify(sourceManifest(process.cwd())));
