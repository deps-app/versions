const shortDay = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const longDay = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
const month = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const time = "([0-9]{2}):([0-9]{2}):([0-9]{2})";
const imfDate = new RegExp(`^${shortDay}, ([0-9]{2}) ${month} ([0-9]{4}) ${time} GMT$`);
const rfc850Date = new RegExp(`^${longDay}, ([0-9]{2})-${month}-([0-9]{2}) ${time} GMT$`);
const asctimeDate = new RegExp(`^${shortDay} ${month} ( [0-9]|[0-9]{2}) ${time} ([0-9]{4})$`);

function httpDate(value: string): number {
  let parts: string[] | null = imfDate.exec(value) ?? rfc850Date.exec(value);
  if (!parts) {
    const old = asctimeDate.exec(value);
    if (!old) return NaN;
    parts = [old[0], old[2], old[1], old[6], old[3], old[4], old[5]];
  }
  const [, day, month, year, hour, minute, second] = parts;
  let fullYear = Number(year);
  if (year.length === 2) {
    const now = new Date();
    fullYear += Math.floor((now.getUTCFullYear() + 50) / 100) * 100;
    const limit = new Date(now);
    limit.setUTCFullYear(limit.getUTCFullYear() + 50);
    if (Date.parse(`${day} ${month} ${fullYear} ${hour}:${minute}:${second} GMT`) > limit.getTime()) {
      fullYear -= 100;
    }
  }
  const date = new Date(`${day} ${month} ${fullYear} ${hour}:${minute}:${second} GMT`);
  if (date.getUTCDate() !== Number(day) || date.getUTCFullYear() !== fullYear ||
      date.getUTCHours() !== Number(hour) || date.getUTCMinutes() !== Number(minute) ||
      date.getUTCSeconds() !== Number(second)) return NaN;
  return date.getTime();
}

export function notModified(request: Headers, response: Headers): boolean {
  const condition = request.get("if-none-match");
  if (condition !== null) {
    if (condition === "*") return true;
    const tags: string[] = [];
    let quoted = false;
    let start = 0;
    for (let i = 0; i <= condition.length; i++) {
      if (condition[i] === '"') quoted = !quoted;
      if (i === condition.length || (condition[i] === "," && !quoted)) {
        const tag = condition.slice(start, i).trim();
        if (tag) tags.push(tag);
        start = i + 1;
      }
    }
    if (!tags.every(tag => /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag))) return false;
    const etag = response.get("etag")?.replace(/^W\//, "");
    return tags.some(tag => tag.replace(/^W\//, "") === etag);
  }
  const since = request.get("if-modified-since");
  const modified = response.get("last-modified");
  return since !== null && modified !== null && Date.parse(modified) <= httpDate(since);
}
