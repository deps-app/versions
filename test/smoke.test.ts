import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { promisify } from "node:util";

test("smoke checks recover from a transient 502 but fail if the retry also fails", async t => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    if (req.url === "/" && paths.length === 2) {
      res.end('Leiningen, Boot, and deps.edn<link rel="stylesheet" href="/app.css?v=0123456789abcdef">');
      return;
    }
    res.writeHead(502, { "Retry-After": "0" }).end();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port;
  const run = promisify(execFile)(process.execPath, ["scripts/smoke.ts", base], { timeout: 10000 });
  await assert.rejects(run, { code: 1, stderr: /AssertionError.*\/app\.css/ });
  assert.deepEqual(paths, ["/", "/", "/app.css?v=0123456789abcdef", "/app.css?v=0123456789abcdef"]);
});
