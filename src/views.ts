import type { Checked, Report } from "./report.ts";

function escape(value: string | null) {
  return (value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function page(title: string, body: string) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Identifies out of date dependencies for Clojure projects hosted on GitHub">
<title>Deps Versions: ${escape(title)}</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css?family=Karla:400,700">
<link rel="stylesheet" href="/app.css?v=2">
<link rel="icon" href="/favicon.ico">
${[57,114,72,144,60,120,76,152].map(s =>
  `<link rel="apple-touch-icon-precomposed" sizes="${s}x${s}" href="/images/logos/apple-touch-icon-${s}x${s}.png">`).join("\n")}
${[196,128,96,32,16].map(s =>
  `<link rel="icon" type="image/png" sizes="${s}x${s}" href="/images/logos/favicon-${s}x${s}.png">`).join("\n")}
</head><body>
<header class="brand"><a href="/"><img src="/images/logo.svg" width="74" height="74" alt="">Deps Versions</a></header>
${body}
<footer class="row">
<p>Brought to you by <a href="https://www.deps.co/">Deps - Private Hosted Maven Repositories</a>.</p>
<p><a href="https://github.com/deps-app/versions">Versions</a> is an open source project hosted on GitHub.</p>
</footer></body></html>`;
}

export function home() {
  const examples = [
    ["Reagent", "reagent-project/reagent"], ["Leiningen", "technomancy/leiningen"],
    ["boot-reload", "adzerk-oss/boot-reload"], ["Elastisch", "clojurewerkz/elastisch"],
    ["Instaparse", "Engelberg/instaparse"], ["Eastwood", "jonase/eastwood"],
  ];
  return page("identify out of date dependencies", `
<article class="index-content">
<h1 class="row">Deps Versions identifies outdated dependencies in your Clojure projects</h1>
<form method="post" action="/find">
<label for="repo-url">Repo name</label>
<input id="repo-url" type="text" name="repo-url" placeholder="e.g. korma/Korma" required>
<button>Check!</button>
</form>
<p>Supports Leiningen, Boot, and deps.edn</p></article>
<section class="examples row"><h2>Example projects</h2>
${examples.map(([name, slug]) => `<div>
<a href="/${slug}">${name}</a><br>
<a href="/${slug}"><img src="/${slug}/status.svg" loading="lazy" alt="Dependencies Status"></a></div>`).join("\n")}
</section>`);
}

function table(label: string, entries: Checked[], stats: Report["stats"]) {
  return `<section class="summary"><ul>
<li><span class="number">${stats.total}</span><span class="stats-label">dependencies</span></li>
${(["up-to-date", "out-of-date"] as const).map(status =>
  `<li><span class="status ${status}"></span><span class="number">${stats[status]}</span><span class="stats-label">${status.replaceAll("-", " ")}</span></li>`).join("")}
</ul></section>
<table><thead><tr><th>${escape(label)}</th><th>Current</th><th>Latest</th><th></th></tr></thead>
<tbody>${entries.map(d => {
    const old = d["is-out-of-date"];
    return `<tr><td>${escape(d.name)}</td><td>${escape(d.version)}</td><td>${old ? escape(d["latest-version"]) : ""}</td>
<td class="status-column"><span class="status ${old ? "out-of-date" : "up-to-date"}" title="${old ? "Out of date" : "Up to date"}"></span></td></tr>`;
  }).join("")}</tbody></table>`;
}

function instructions(slug: string, file: string) {
  const link = "https://versions.deps.co/" + slug;
  const image = link + "/" + file;
  const downloads = file === "downloads.svg";
  const prefix = downloads ? "Clojars downloads badge - " : "";
  const title = downloads ? "Downloads" : "Dependencies Status";
  const format = file.endsWith(".png") ? "PNG" : "SVG";
  return `<section class="installation-instructions row">
<h2>${prefix}Markdown with ${format} image</h2>
<code>${escape(`[![${title}](${image})](${link})`)}</code>
<h2>${prefix}HTML with ${format} image</h2>
<code>${escape(`<a href="${link}" title="${title}"><img src="${image}"></a>`)}</code></section>`;
}

export function projectPage(project: Report) {
  const { github, dependencies, plugins, profiles } = project;
  const slug = github.owner + "/" + github.name;
  const old = dependencies.stats["is-out-of-date"];
  return page(project.name, `
<article class="project-content"><header class="row"><div class="header-line">
<h1><a href="${escape(github.url)}">${escape(project.name)}</a><span class="version">${escape(project.version)}</span></h1>
<div class="badges"><img src="/${escape(slug)}/downloads.svg" alt="Downloads">
<img src="/images/${old ? "out-of-date" : "up-to-date"}.svg" alt="${old ? "Outdated" : "Up to date"} dependencies">
<a href="${escape(github.url)}">View on GitHub</a></div>
</div><h2>${escape(project.description)}</h2></header>
<section class="dependencies row">
${table("Dependency", dependencies.dependencies, dependencies.stats)}
${plugins.plugins.length ? table("Plugin", plugins.plugins, plugins.stats) : ""}
${Object.entries(profiles.profiles ?? {}).map(([name, p]) => table(name, p.dependencies, p.stats)).join("")}
</section>
${["status.svg", "status.png", "downloads.svg"].map(file => instructions(slug, file)).join("")}
</article>`);
}
