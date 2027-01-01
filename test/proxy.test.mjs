import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { startProxy } from "../lib/proxy.mjs";

function connectVia(proxyUrl, target) {
  const { port } = new URL(proxyUrl);
  return new Promise((resolve) => {
    const s = net.connect(Number(port), "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.once("data", (d) => { resolve(d.toString().split("\r\n")[0]); s.destroy(); });
  });
}

function getVia(proxyUrl, target) {
  const { port } = new URL(proxyUrl);
  return new Promise((resolve) => {
    http.get({ host: "127.0.0.1", port: Number(port), path: target, headers: { host: new URL(target).host } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
  });
}

test("the proxy refuses tunnels and requests to local and private addresses", async () => {
  // Something real listening locally, so a refusal can't be a plain connection error.
  const local = http.createServer((q, r) => r.end("secret")).listen(0, "127.0.0.1");
  await new Promise((r) => local.once("listening", r));
  const lport = local.address().port;
  const proxy = await startProxy({ maxBytes: 1e6 });
  try {
    assert.match(await connectVia(proxy.url, `127.0.0.1:${lport}`), /403/);
    assert.match(await connectVia(proxy.url, `localhost:${lport}`), /403/);
    assert.match(await connectVia(proxy.url, "[::1]:443"), /403/);
    assert.match(await connectVia(proxy.url, "169.254.169.254:80"), /403/);
    assert.match(await connectVia(proxy.url, "10.0.0.1:443"), /403/);
    assert.equal(await getVia(proxy.url, `http://127.0.0.1:${lport}/`), 403);
    assert.equal(await getVia(proxy.url, "http://169.254.169.254/latest/meta-data/"), 403);
    assert.equal(proxy.state.blocked.filter((b) => b.reason === "private").length, 7);
  } finally {
    await proxy.close();
    local.close();
  }
});
