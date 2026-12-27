import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";
import { createHash } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Emit dist/sw.js from src/sw.template.js with a cache version derived
 * from the build's asset contents. Any code/asset change produces a new
 * version (and therefore a new service-worker cache), so deploys take
 * effect cleanly instead of serving a permanently stale shell.
 */
function serviceWorkerPlugin() {
  return {
    name: "linkbridge-service-worker",
    apply: "build",
    generateBundle(_options, bundle) {
      const hash = createHash("sha256");
      for (const fileName of Object.keys(bundle).sort()) {
        const item = bundle[fileName];
        hash.update(fileName);
        hash.update(item.type === "chunk" ? item.code : String(item.source ?? ""));
      }
      const version = hash.digest("hex").slice(0, 12);
      const template = readFileSync(path.resolve(__dirname, "src/sw.template.js"), "utf8");
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: template.replaceAll("__BUILD_VERSION__", version),
      });
    },
  };
}

export default defineConfig({
  base: process.env.GH_PAGES === "true" ? "/link-bridge-monitor/" : "/",
  plugins: [react(), basicSsl(), serviceWorkerPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: true,
    port: 5173,
  },
});
