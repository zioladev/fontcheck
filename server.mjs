// fontcheck: one page, one API endpoint. Checks run one at a time because a
// headless Chromium is the heaviest thing on the box; a few more can wait.

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseTarget } from "./lib/guard.mjs";
import { runCheck } from "./lib/check.mjs";

const PORT = Number(process.env.PORT) || 3000;
const MAX_RUNNING = Number(process.env.MAX_RUNNING) || 1;
const MAX_WAITING = Number(process.env.MAX_WAITING) || 3;
const here = path.dirname(fileURLToPath(import.meta.url));

let running = 0;
const waiting = [];
const activeIps = new Set();

function nextInLine() {
  while (running < MAX_RUNNING && waiting.length) {
    const job = waiting.shift();
    if (job.cancelled) continue;
    running++;
    job.start();
  }
}

function queue(fn) {
  return new Promise((resolve, reject) => {
    const job = {
      cancelled: false,
      start: () => fn().then(resolve, reject).finally(() => { running--; nextInLine(); }),
    };
    waiting.push(job);
    nextInLine();
  });
}

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

const SAMPLE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; base-uri 'none'; frame-ancestors 'none'";

const GUARD_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https:; font-src https://fonts.gstatic.com; connect-src https:; base-uri 'none'; frame-ancestors 'none'";

function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...SECURITY_HEADERS, ...extra });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || req.socket.remoteAddress || "unknown";
}

const pages = {};
async function html(name) {
  if (!pages[name] || process.env.NODE_ENV !== "production") pages[name] = await fs.readFile(path.join(here, "public", name), "utf8");
  return pages[name];
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ok: false, error: "GET only." });

  if (u.pathname === "/") return send(res, 200, await html("index.html"), "text/html; charset=utf-8");
  if (u.pathname === "/sample") {
    return send(res, 200, await html("sample.html"), "text/html; charset=utf-8", { "content-security-policy": SAMPLE_CSP });
  }
  if (u.pathname === "/healthz") return send(res, 200, { ok: true });
  // Fixed test pages for the address guard: a page that asks for private
  // addresses, and redirects to a metadata address by IP and by DNS name.
  if (u.pathname === "/sample/guard") {
    return send(res, 200, await html("guard-test.html"), "text/html; charset=utf-8", { "content-security-policy": GUARD_CSP });
  }
  if (u.pathname === "/sample/redirect-ip" || u.pathname === "/sample/redirect-dns") {
    const to = u.pathname.endsWith("ip") ? "http://169.254.169.254/latest/meta-data/" : "http://169.254.169.254.nip.io/latest/meta-data/";
    res.writeHead(302, { location: to, "cache-control": "no-store" });
    return res.end();
  }
  if (u.pathname !== "/api/check") return send(res, 404, { ok: false, error: "Not found." });

  const target = parseTarget(u.searchParams.get("url"));
  if (target.error) return send(res, 400, { ok: false, error: target.error });

  const ip = clientIp(req);
  if (activeIps.has(ip)) return send(res, 429, { ok: false, error: "You already have a check running. One at a time, please." });
  if (waiting.filter((j) => !j.cancelled).length >= MAX_WAITING) {
    return send(res, 503, { ok: false, error: "fontcheck is busy with other checks right now. Try again in a minute." });
  }

  activeIps.add(ip);
  let closed = false;
  res.on("close", () => { closed = true; });
  const t0 = Date.now();
  try {
    const result = await queue(async () => {
      if (closed) return null; // the visitor left while waiting
      return runCheck(target.url, { debug: u.searchParams.get("debug") === "1" });
    });
    if (result === null) return;
    console.log(JSON.stringify({ at: new Date().toISOString(), host: target.url.host, ok: result.ok, ms: Date.now() - t0, files: result.totals?.files }));
    if (!closed) send(res, result.ok ? 200 : 422, result);
  } catch (err) {
    console.error(err);
    if (!closed) send(res, 500, { ok: false, error: "Something went wrong on our side." });
  } finally {
    activeIps.delete(ip);
  }
});

server.requestTimeout = 120_000;
server.listen(PORT, () => console.log(`fontcheck listening on :${PORT}`));
