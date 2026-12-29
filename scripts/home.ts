import { hash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

function assetUrl(file: string) {
  const version = hash("sha256", readFileSync("public/" + file)).slice(0, 16);
  return "/" + file + "?v=" + version;
}

const assets = { css: assetUrl("app.css"), script: assetUrl("report.js") };
writeFileSync("asset-urls.json", JSON.stringify(assets));

const { home } = await import("../src/views.ts");
writeFileSync("public/index.html", home());
