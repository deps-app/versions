const badges = document.querySelector("#badges");
const badge = document.querySelector("#badge");
const markup = document.querySelector("#markup");
const dialog = document.createElement("dialog");
dialog.setAttribute("aria-labelledby", "badge-title");
document.body.append(dialog);
dialog.append(badges);

const closeButton = document.querySelector("#close-badges");
closeButton.addEventListener("click", () => dialog.close());
document.querySelector(".badge-button").addEventListener("click", event => {
  event.preventDefault();
  dialog.showModal();
});

function showSnippet() {
  for (const panel of badges.querySelectorAll("[data-badge]")) {
    panel.hidden = panel.dataset.badge !== badge.value;
    for (const label of panel.querySelectorAll("[data-format]")) {
      label.hidden = label.dataset.format !== markup.value;
    }
  }
}
badges.addEventListener("change", showSnippet);
for (const control of badges.querySelectorAll("[hidden]")) control.hidden = false;
showSnippet();

for (const button of document.querySelectorAll(".copy")) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    const value = button.dataset.copy ?? badges.querySelector(
      `[data-badge="${badge.value}"] [data-format="${markup.value}"] textarea`
    ).value;
    const label = button.querySelector("span");
    const original = label.textContent;
    try {
      await navigator.clipboard.writeText(value);
      button.disabled = true;
      label.textContent = "Copied";
      setTimeout(() => {
        button.disabled = false;
        label.textContent = original;
      }, 1500);
    } catch {
      window.prompt("Copy this text", value);
    }
  });
}

async function showDownloads() {
  const image = badges.querySelector('[data-badge="downloads.svg"] img');
  const response = await fetch(image.src, { method: "HEAD" });
  const count = response.headers.get("X-Clojars-Downloads");
  if (!count) return;
  const downloads = document.querySelector("#downloads");
  downloads.append(count + " downloads");
  downloads.hidden = false;
}
showDownloads().catch(() => console.warn("Clojars download count unavailable."));
