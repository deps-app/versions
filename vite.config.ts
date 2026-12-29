import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { home } from "./src/views.ts";

function prepareHomepage() {
  const legacy = "public/index.html";
  if (existsSync(legacy) && readFileSync(legacy, "utf8").includes('href="/app.css?v=')) {
    mkdirSync(".wrangler", { recursive: true });
    renameSync(legacy, `.wrangler/legacy-home-${Date.now()}.html`);
  }
  writeFileSync("index.html", home());
}

export default defineConfig(({ isPreview }) => {
  if (!isPreview) prepareHomepage();
  return {
    plugins: [cloudflare()],
    build: { assetsInlineLimit: 0 },
    environments: {
      client: { build: { rolldownOptions: { input: { app: "index.html" } } } },
    },
  };
});
