// A small forward proxy that Chromium is forced to use for every request.
// It resolves each hostname itself, refuses non-public addresses, connects to
// the exact address it checked, and counts the bytes that come back so a
// check can be stopped when a page gets too big.

import http from "node:http";
import net from "node:net";
import { resolvePublic } from "./guard.mjs";

const CONNECT_TIMEOUT_MS = 10_000;

function splitHostPort(s, defaultPort) {
  const m = String(s).match(/^\[([^\]]+)\]:(\d+)$/) || String(s).match(/^([^:]+):(\d+)$/);
  if (m) return { host: m[1], port: Number(m[2]) };
  return { host: String(s).replace(/^\[|\]$/g, ""), port: defaultPort };
}

const HOP_BY_HOP = new Set([
  "proxy-connection", "proxy-authorization", "proxy-authenticate", "connection",
  "keep-alive", "te", "trailer", "transfer-encoding", "upgrade",
]);

export async function startProxy({ maxBytes, onLimit }) {
  const state = { bytesIn: 0, blocked: [], limitHit: false, sockets: new Set() };

  function count(n) {
    state.bytesIn += n;
    if (!state.limitHit && state.bytesIn > maxBytes) {
      state.limitHit = true;
      for (const s of state.sockets) s.destroy();
      onLimit?.();
    }
  }

  function track(sock) {
    state.sockets.add(sock);
    sock.on("close", () => state.sockets.delete(sock));
    sock.on("error", () => {});
  }

  function refuse(host, err) {
    const reason = err.code === "BLOCKED" ? "private" : err.code === "NXDOMAIN" ? "dns" : "other";
    state.blocked.push({ host, reason, message: err.message });
    return reason;
  }

  function dial(address, port) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: address, port });
      const timer = setTimeout(() => sock.destroy(new Error("connect timeout")), CONNECT_TIMEOUT_MS);
      sock.once("connect", () => { clearTimeout(timer); resolve(sock); });
      sock.once("error", (e) => { clearTimeout(timer); reject(e); });
    });
  }

  const server = http.createServer(async (req, res) => {
    // Plain http:// requests arrive with an absolute URL.
    let target;
    try {
      target = new URL(req.url);
      if (target.protocol !== "http:") throw new Error("bad scheme");
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (state.limitHit) { res.writeHead(507).end(); return; }
    let addr;
    try {
      addr = await resolvePublic(target.hostname);
    } catch (err) {
      const reason = refuse(target.hostname, err);
      res.writeHead(reason === "private" ? 403 : 502, { "x-fontcheck-blocked": reason }).end();
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
    headers.host = target.host;
    headers.connection = "close";
    const upstream = http.request({
      host: addr.address,
      port: Number(target.port) || 80,
      method: req.method,
      path: target.pathname + target.search,
      headers,
      timeout: CONNECT_TIMEOUT_MS,
      setHost: false,
      agent: false,
    });
    upstream.on("socket", (s) => { track(s); s.on("data", (d) => count(d.length)); });
    upstream.on("timeout", () => upstream.destroy(new Error("timeout")));
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    upstream.on("response", (up) => {
      const out = [];
      for (let i = 0; i < up.rawHeaders.length; i += 2) {
        if (!HOP_BY_HOP.has(up.rawHeaders[i].toLowerCase())) out.push(up.rawHeaders[i], up.rawHeaders[i + 1]);
      }
      res.writeHead(up.statusCode, up.statusMessage, out);
      up.pipe(res);
    });
    req.pipe(upstream);
  });

  // https:// and wss:// arrive as CONNECT host:port tunnels.
  server.on("connect", async (req, client, head) => {
    track(client);
    const { host, port } = splitHostPort(req.url, 443);
    if (state.limitHit || !(port > 0 && port < 65536)) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    let addr;
    try {
      addr = await resolvePublic(host);
    } catch (err) {
      refuse(host, err);
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    let upstream;
    try {
      upstream = await dial(addr.address, port);
    } catch {
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    track(upstream);
    upstream.on("data", (d) => count(d.length));
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head?.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.on("close", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });

  server.on("connection", track);

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve) => {
      for (const s of state.sockets) s.destroy();
      server.close(() => resolve());
    }),
  };
}
