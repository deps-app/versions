import type { Checked, Report } from "./report.ts";

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function icon(name: string, size = 17) {
  return `<svg class="icon" width="${size}" height="${size}" aria-hidden="true"><use href="/images/icons.svg#${name}"/></svg>`;
}

const github = icon("github", 18);
const source = `<a class="inline" href="https://github.com/deps-app/versions">${github}Source code</a>`;
const art = `<img class="layers" src="/images/stack.svg" alt="">`;

export type ReportAssets = { css: string; script: string };

function page(title: string, body: string, report?: ReportAssets) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Identifies out of date dependencies for Clojure projects hosted on GitHub">
<title>Deps Versions: ${escape(title)}</title>
<link rel="stylesheet" href="${report?.css ?? "/src/app.css"}">
<link rel="icon" href="/favicon.ico">
${[57,114,72,144,60,120,76,152].map(s =>
  `<link rel="apple-touch-icon-precomposed" sizes="${s}x${s}" href="/images/logos/apple-touch-icon-${s}x${s}.png">`).join("\n")}
${[196,128,96,32,16].map(s =>
  `<link rel="icon" type="image/png" sizes="${s}x${s}" href="/images/logos/favicon-${s}x${s}.png">`).join("\n")}
${report ? `<script defer src="${report.script}"></script>` : ""}
</head><body>
<header><div class="wrap bar">
<a class="brand" href="/">${icon("logomark", 35)}Deps Versions</a>
${report ? `<a class="inline badge-button" href="#badges">${icon("code-xml", 18)}README badges</a>` : source}
</div></header>
<main class="wrap">${body}</main>
<footer class="wrap">
<em>Brought to you by <a href="https://www.deps.co/">Deps - Private Hosted Maven Repositories</a>.</em>
${source}
</footer></body></html>`;
}

export function home() {
  const examples = [
    "Engelberg/instaparse", "seancorfield/next-jdbc", "reagent-project/reagent",
    "dakrone/cheshire", "dakrone/clj-http", "clojurewerkz/elastisch", "jonase/eastwood",
    "clojure/tools.build",
  ];
  return page("identify out of date dependencies", `
<div class="hero landing"><div>
<h1>Check your Clojure<br>dependencies.</h1>
<p>Find outdated packages in a public GitHub repository.</p>
<form method="post" action="/find">
${github}<input aria-label="GitHub owner and repository" name="repo-url" placeholder="GitHub owner/repository"
  autocapitalize="none" autocorrect="off" spellcheck="false" required>
<button>Check<span> repo</span> ${icon("arrow-right", 19)}</button>
</form>
<small>Supports Leiningen, Boot, and deps.edn.</small>
</div>${art}</div>
<section class="samples"><h2>Example projects</h2><div class="examples">
${examples.map(slug => `<a href="/${slug}">
<span class="inline">${slug.split("/")[1]}${icon("arrow-right", 15)}</span>
<img src="/${slug}/status.svg" height="20" loading="lazy" alt="Dependency status for ${slug}"></a>`).join("\n")}
</div></section>`);
}

type Scope = { key: string; icon: string; entries: Checked[] };
type Status = "out-of-date" | "excluded" | "up-to-date";

function entry(dep: Checked, symbol: string) {
  const name = escape(dep.name);
  const current = escape(dep.version);
  const latest = escape(dep["latest-version"]);
  if (latest === current) {
    return `<div class="entry"><span>${icon(symbol)}<span>${name}</span></span><code>${current}</code></div>`;
  }
  return `<div class="upgrade"><div><strong>${name}</strong>
<div class="versions"><code>${current}</code>${icon("arrow-right")}<code class="latest">${latest}</code></div></div>
<button hidden class="copy" aria-live="polite" data-copy="${latest}">${icon("copy", 15)}<span>Copy new version</span></button></div>`;
}

function section(scopes: Scope[], stats: Report["stats"], status: Status) {
  const count = stats[status];
  if (!count && status !== "up-to-date") return "";
  const [symbol, label] = {
    "out-of-date": ["circle-arrow-up", count === 1 ? "update available" : "updates available"],
    excluded: ["circle-minus", "excluded"],
    "up-to-date": ["circle-check", "up to date"],
  }[status];
  const groups = scopes.map(scope => {
    const entries = scope.entries.filter(d =>
      status === "excluded" ? d.excluded : d[`is-${status}`]);
    if (!entries.length && (status !== "up-to-date" || scope.entries.length)) return "";
    const open = entries.length && (status !== "up-to-date" || entries.length <= 6);
    return `<details${open ? " open" : ""}>
<summary><h3>${icon(scope.icon, 18)}<code>:${escape(scope.key)}</code><span>${entries.length}</span></h3>${icon("chevron-down", 18)}</summary>
${entries.length ? entries.map(d => entry(d, symbol)).join("\n")
    : "<p>No direct dependencies were checked. Deps Versions skips Clojure and ClojureScript.</p>"}
</details>`;
  }).join("");
  if (!groups) return "";
  return `<section class="report-group ${status}">
<div><h2>${icon(symbol, 23)}${count} ${label}</h2>
${status === "excluded" ? '<p class="exclusion-note">Marked <code>^:antq/exclude</code></p>' : ""}</div>
<div class="groups">${groups}</div></section>`;
}

function badges(slug: string, key: string) {
  const url = "https://versions.deps.co/" + slug;
  const choices = [
    ["status.svg", "Dependency status · SVG"],
    ["status.png", "Dependency status · PNG"],
    ["downloads.svg", "Clojars downloads · SVG"],
  ];
  return `<section id="badges">
<div class="bar"><h2 id="badge-title">README badges</h2>
<button hidden aria-label="Close" id="close-badges">${icon("x", 20)}</button></div>
<p>${slug}</p>
<label hidden>Badge<select id="badge">
${choices.map(([file, label]) => `<option value="${file}">${label}</option>`).join("\n")}
</select></label>
${choices.map(([file, label]) => {
    const downloads = file === "downloads.svg";
    const title = downloads ? "Downloads" : "Dependencies Status";
    const image = url + "/" + file;
    const md = `[![${title}](${image})](${url})`;
    const html = `<a href="${url}" title="${title}"><img src="${image}" alt="${title}"></a>`;
    return `<div data-badge="${file}">
<h3>${label}</h3>
<div class="preview"><img loading="lazy" src="/${slug}/${file}" alt="${label}"></div>
<p>${downloads ? "Total downloads on Clojars." : `The badge covers :${key} only. It skips excluded dependencies.`}</p>
<label data-format="Markdown">Markdown<textarea aria-label="Markdown" readonly rows="5">${escape(md)}</textarea></label>
<label data-format="HTML">HTML<textarea aria-label="HTML" readonly rows="5">${escape(html)}</textarea></label></div>`;
  }).join("\n")}
<label class="markup" hidden>Embed code<select id="markup"><option>Markdown</option><option>HTML</option></select></label>
<button hidden class="copy" aria-live="polite">${icon("copy", 15)}<span>Copy code</span></button>
</section>`;
}

export function projectPage(project: Report, assets: ReportAssets) {
  const { github: repo, file, dependencies, plugins, profiles } = project;
  const slug = escape(repo.owner + "/" + repo.name);
  const key = file === "deps.edn" ? "deps" : "dependencies";
  const scopes: Scope[] = [
    { key, icon: "package", entries: dependencies.dependencies },
    ...Object.entries(profiles.profiles ?? {}).map(([key, group]) =>
      ({ key, icon: "braces", entries: group.dependencies })),
  ];
  if (plugins.plugins.length) scopes.push({ key: "plugins", icon: "puzzle", entries: plugins.plugins });

  return page(project.name, `
<div class="hero"><div>
<a class="inline owner" href="https://github.com/${escape(repo.owner)}">${github}${escape(repo.owner)}</a>
<h1>${escape(project.name)}${project.version ? ` <span class="version">${escape(project.version)}</span>` : ""}</h1>
${project.description ? `<p>${escape(project.description)}</p>` : ""}
<div class="meta">
<span hidden id="downloads">${icon("download", 16)}</span>
<a class="inline manifest" href="${escape(repo.url)}/blob/HEAD/${file}">${icon("file-code", 16)}${file}</a>
<span class="inline git">${github}<a href="${escape(repo.url)}">View on GitHub</a>${icon("arrow-up-right", 14)}</span>
</div></div>${art}</div>
${section(scopes, project.stats, "out-of-date")}
${section(scopes, project.stats, "excluded")}
${section(scopes, project.stats, "up-to-date")}
${badges(slug, key)}`, assets);
}
