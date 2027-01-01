// One font check: load a page in a fresh headless Chromium, record every font
// file it downloaded (bytes on the wire, counted once per URL), then ask
// Chromium which fonts it actually drew text with, and match the two.

import { chromium } from "playwright";
import { startProxy } from "./proxy.mjs";
import { readFontMeta } from "./fontmeta.mjs";
import { resolvePublic } from "./guard.mjs";

export const LIMITS = {
  totalMs: 50_000, // the whole check, launch to answer
  navMs: 25_000, // waiting for the page to start (DOMContentLoaded)
  loadMs: 12_000, // then waiting for the load event
  fontsReadyMs: 6_000, // then waiting for document.fonts.ready
  settleMs: 1_500, // then a short pause for late font requests
  maxBytes: 20_000_000, // everything the page downloads, all requests together
  maxTextNodes: 4_000, // elements we ask Chromium about
};

const FONT_URL = /\.(woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const FONT_TYPE = /(^font\/|application\/(x-)?font|application\/vnd\.ms-fontobject)/i;
const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK"]);

const norm = (s) => String(s || "").toLowerCase().replace(/[\s_\-'"]/g, "");

// Subsetting tools sometimes blank a font's names to "." or similar.
const meaningful = (s) => typeof s === "string" && /[a-z0-9]/i.test(s) && s.trim().length > 1;

class CheckError extends Error {}

function friendlyNavError(msg, proxyState) {
  const blockedPrivate = proxyState.blocked.find((b) => b.reason === "private");
  const blockedDns = proxyState.blocked.find((b) => b.reason === "dns");
  if (/ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY/i.test(msg)) {
    if (blockedPrivate) return "That URL redirected to a private or local address, which fontcheck won't open.";
    if (blockedDns) return `A redirect pointed at ${blockedDns.host}, which doesn't resolve.`;
    return "The site didn't answer.";
  }
  if (/Timeout/i.test(msg)) return `The page didn't start loading within ${LIMITS.navMs / 1000} seconds.`;
  if (/ERR_CERT|SSL|ERR_SSL/i.test(msg)) return "The site's TLS certificate couldn't be verified.";
  if (/ERR_CONNECTION_REFUSED/i.test(msg)) return "The site refused the connection.";
  if (/ERR_CONNECTION_(RESET|CLOSED)|ERR_EMPTY_RESPONSE/i.test(msg)) return "The connection dropped before the page arrived.";
  if (/ERR_ABORTED/i.test(msg)) return "That URL didn't open as a page (it may be a file download).";
  if (/ERR_TOO_MANY_REDIRECTS/i.test(msg)) return "That URL redirects in a loop.";
  return "The page couldn't be loaded.";
}

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(undefined), ms))]);
}

async function collectFontFile(req, files, failed) {
  const resp = await req.response();
  if (!resp) return;
  const headers = resp.headers();
  const type = headers["content-type"] || "";
  if (!(req.resourceType() === "font" || FONT_URL.test(req.url()) || FONT_TYPE.test(type))) return;
  const sizes = await req.sizes().catch(() => null);
  const status = resp.status();
  const chain = [];
  for (let r = req.redirectedFrom(); r; r = r.redirectedFrom()) chain.push(r.url());
  if (status < 200 || status >= 300) {
    failed.push({ url: req.url(), error: `answered ${status}` });
    return;
  }
  const body = await resp.body().catch(() => null);
  const meta = body ? readFontMeta(body) : { format: null };
  if (!meta.format && !FONT_TYPE.test(type)) return; // a page that merely ends in .woff, say
  // Bytes on the wire for the body. Uncompressed responses (almost all
  // woff2) are exactly the body we received. Compressed ones use the
  // server's Content-Length, which counts the compressed bytes. Playwright's
  // own figure subtracts an estimated header size, so it's the last resort.
  const encoding = String(headers["content-encoding"] || "identity").toLowerCase();
  const contentLength = Number(headers["content-length"]);
  let bytes = null;
  let bytesSource = null;
  if (encoding === "identity" && body) { bytes = body.length; bytesSource = "body"; }
  else if (Number.isFinite(contentLength) && contentLength > 0) { bytes = contentLength; bytesSource = "content-length"; }
  else if (sizes) { bytes = sizes.responseBodySize; bytesSource = "estimate"; }
  files.push({
    url: req.url(),
    chain,
    bytes,
    bytesSource,
    encoding,
    headerBytes: sizes ? sizes.responseHeadersSize : null,
    contentType: type || null,
    cacheControl: headers["cache-control"] || null,
    meta,
  });
}

// Walk the pierced DOM and return the nodeIds whose text Chromium laid out:
// elements with a non-blank text child, plus ::before/::after/::marker boxes.
function textTargets(root, cap) {
  const out = [];
  let capped = false;
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (n.nodeType === 1 && SKIP_TAGS.has(n.nodeName)) continue;
    if (n.nodeType === 1) {
      if ((n.children || []).some((c) => c.nodeType === 3 && c.nodeValue.trim())) out.push(n.nodeId);
      for (const p of n.pseudoElements || []) out.push(p.nodeId);
    }
    if (out.length >= cap) { capped = true; break; }
    for (const c of n.shadowRoots || []) stack.push(c);
    if (n.contentDocument) stack.push(n.contentDocument);
    const kids = n.children || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return { ids: out.slice(0, cap), capped };
}

async function renderedFonts(cdp, deadline) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const { ids, capped } = textTargets(root, LIMITS.maxTextNodes);
  const seen = new Map();
  const nodes = [];
  let answered = 0;
  let timedOut = false;
  for (let i = 0; i < ids.length; i += 40) {
    if (Date.now() > deadline) { timedOut = true; break; }
    const chunk = ids.slice(i, i + 40);
    const batch = chunk.map((nodeId) =>
      cdp.send("CSS.getPlatformFontsForNode", { nodeId }).catch(() => null));
    const results = await Promise.all(batch);
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (!r) continue;
      answered++;
      if ((r.fonts || []).some((f) => f.isCustomFont)) nodes.push({ nodeId: chunk[j], fonts: r.fonts });
      for (const f of r.fonts || []) {
        const key = `${f.familyName}|${f.postScriptName}|${f.isCustomFont}`;
        const prev = seen.get(key);
        if (prev) prev.glyphCount += f.glyphCount || 0;
        else seen.set(key, { ...f, glyphCount: f.glyphCount || 0 });
      }
    }
  }
  return { fonts: [...seen.values()], nodes, asked: ids.length, answered, capped, timedOut };
}

function decide(files, faces, rendered) {
  const custom = rendered.fonts.filter((f) => f.isCustomFont);
  const blind = rendered.asked > 0 && rendered.answered === 0;

  // Which @font-face rules pointed at each file (Chromium reports this).
  for (const f of files) {
    const urls = new Set([f.url, ...f.chain]);
    f.faces = faces.filter((x) => x.urls.some((u) => urls.has(u)));
  }
  const psMatch = (f) => meaningful(f.meta.postScriptName)
    ? custom.filter((r) => r.postScriptName && norm(r.postScriptName) === norm(f.meta.postScriptName)) : [];
  const famKeys = (f) => [f.meta.family, f.meta.fullName, ...f.faces.map((x) => x.platformFontFamily)].filter(meaningful).map(norm);

  for (const f of files) {
    f.psMatched = psMatch(f);
  }
  for (const f of files) {
    const keys = famKeys(f);
    if (blind) {
      f.verdict = "unknown";
      f.reason = "We couldn't read which fonts the browser drew with.";
      continue;
    }
    if (f.psMatched.length) {
      const twins = files.filter((o) => o !== f && meaningful(o.meta.postScriptName) && norm(o.meta.postScriptName) === norm(f.meta.postScriptName));
      if (twins.length) {
        f.verdict = "unknown";
        f.reason = `${twins.length + 1} downloaded files carry the same internal font name, so we can't say which of them drew the text.`;
      } else {
        f.verdict = "used";
        f.glyphs = f.psMatched.reduce((s, r) => s + r.glyphCount, 0);
        f.reason = "Chromium drew text with this file.";
      }
      continue;
    }
    if (!keys.length) {
      f.verdict = "unknown";
      f.reason = "We couldn't read this file's font names to match it.";
      continue;
    }
    const famMatched = custom.filter((r) => keys.includes(norm(r.familyName)));
    if (famMatched.length) {
      const family = norm(f.meta.family);
      const siblings = files.filter((o) => o !== f && family && norm(o.meta.family) === family);
      if (siblings.some((o) => o.psMatched.length)) {
        f.verdict = "not-used";
        f.reason = "Other files of this family drew text; this one didn't.";
      } else if (!siblings.length) {
        f.verdict = "used";
        f.famMatched = famMatched;
        f.glyphs = famMatched.reduce((s, r) => s + r.glyphCount, 0);
        f.reason = "Matched to the text by family name.";
      } else {
        f.verdict = "unknown";
        f.reason = "Several files share this family name and we couldn't tell which drew the text.";
      }
      continue;
    }
    f.verdict = "not-used";
    f.reason = f.faces.length
      ? "Downloaded and loaded, but no text on the page was drawn with it."
      : "Downloaded, but no text on the page was drawn with it.";
  }
}

// Chromium's FontFace.src may be a URL or the CSS src text; pull out URLs.
function faceUrls(src, base) {
  const raw = String(src || "");
  const found = [...raw.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/g)].map((m) => m[2]);
  const list = found.length ? found : [raw];
  const out = [];
  for (const u of list) {
    try { out.push(new URL(u, base).href); } catch {}
  }
  return out;
}

const STYLE_ORDER = {
  italic: ["italic", "oblique", "normal"],
  oblique: ["oblique", "italic", "normal"],
  normal: ["normal", "oblique", "italic"],
};

function weightRange(w) {
  const parts = String(w || "400").trim().split(/\s+/).map((x) => (x === "normal" ? 400 : x === "bold" ? 700 : Number(x)));
  const lo = Number.isFinite(parts[0]) ? parts[0] : 400;
  const hi = Number.isFinite(parts[1]) ? parts[1] : lo;
  return [Math.min(lo, hi), Math.max(lo, hi)];
}

// CSS Fonts level 4 weight matching, as a cost (lower wins).
function weightCost(w, [lo, hi]) {
  if (w >= lo && w <= hi) return 0;
  const below = hi < w;
  const f = below ? hi : lo;
  if (w >= 400 && w <= 500) {
    if (!below && f <= 500) return f - w;
    if (below) return 1000 + (w - f);
    return 2000 + f;
  }
  if (w < 400) return below ? w - f : 1000 + (f - w);
  return below ? 1000 + (w - f) : f - w;
}

function styleKey(s) {
  const v = String(s || "normal").toLowerCase();
  return v.startsWith("italic") ? "italic" : v.startsWith("oblique") ? "oblique" : "normal";
}

function familyStack(value) {
  return String(value || "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

// For text drawn with a font we couldn't pin to one file by name, work out
// which @font-face the browser picked from the element's computed family,
// weight and style, the same way CSS font matching does.
async function resolveByStyle(cdp, files, faces, rendered, deadline) {
  const claimedKeys = new Set();
  for (const f of files) {
    if (f.verdict !== "used") continue;
    for (const r of f.psMatched || []) claimedKeys.add(`${r.familyName}|${r.postScriptName}`);
    for (const r of f.famMatched || []) claimedKeys.add(`${r.familyName}|${r.postScriptName}`);
  }
  const open = files.filter((f) => f.verdict === "unknown" && f.faces.length);
  if (!open.length) return;
  const targets = rendered.nodes.filter((n) => n.fonts.some((x) => x.isCustomFont && !claimedKeys.has(`${x.familyName}|${x.postScriptName}`)));
  if (!targets.length) return;

  const byFamily = new Map();
  for (const face of faces) {
    const k = norm(face.fontFamily);
    if (!byFamily.has(k)) byFamily.set(k, []);
    byFamily.get(k).push(face);
  }
  const fileOf = (face) => files.find((f) => f.faces.includes(face));
  const hits = new Map(); // file -> glyphs
  const ties = new Set();
  let unresolved = 0;

  for (let i = 0; i < Math.min(targets.length, 1500); i += 40) {
    if (Date.now() > deadline) { unresolved += targets.length - i; break; }
    const chunk = targets.slice(i, i + 40);
    const styles = await Promise.all(chunk.map((n) =>
      cdp.send("CSS.getComputedStyleForNode", { nodeId: n.nodeId }).catch(() => null)));
    chunk.forEach((n, j) => {
      const cs = styles[j]?.computedStyle;
      if (!cs) { unresolved++; return; }
      const get = (name) => cs.find((p) => p.name === name)?.value;
      const fam = familyStack(get("font-family")).map(norm).find((k) => byFamily.has(k));
      if (!fam) { unresolved++; return; }
      const want = Number(get("font-weight")) || 400;
      const order = STYLE_ORDER[styleKey(get("font-style"))];
      let best = [];
      let bestCost = Infinity;
      for (const face of byFamily.get(fam)) {
        const cost = order.indexOf(styleKey(face.fontStyle)) * 10000 + weightCost(want, weightRange(face.fontWeight));
        if (cost < bestCost) { bestCost = cost; best = [face]; } else if (cost === bestCost) best.push(face);
      }
      const bestFiles = [...new Set(best.map(fileOf).filter(Boolean))];
      const glyphs = n.fonts.filter((x) => x.isCustomFont && !claimedKeys.has(`${x.familyName}|${x.postScriptName}`))
        .reduce((s, x) => s + (x.glyphCount || 0), 0);
      if (bestFiles.length === 1) hits.set(bestFiles[0], (hits.get(bestFiles[0]) || 0) + glyphs);
      else if (bestFiles.length > 1) bestFiles.forEach((f) => ties.add(f));
      else unresolved++;
    });
  }
  if (targets.length > 1500) unresolved += targets.length - 1500;

  for (const f of open) {
    if (hits.has(f)) {
      f.verdict = "used";
      f.glyphs = hits.get(f);
      f.reason = "Matched to the text by the family, weight and style the page asked for.";
    } else if (!ties.has(f) && unresolved === 0 && hits.size) {
      f.verdict = "not-used";
      f.reason = "Other files of this family drew text; no text on the page asked for this one's weight and style.";
    }
  }
}

export async function runCheck(url, { debug = false } = {}) {
  const started = Date.now();
  const deadline = started + LIMITS.totalMs;
  const notes = [];

  try {
    await resolvePublic(url.hostname);
  } catch (err) {
    if (err.code === "NXDOMAIN") return { ok: false, error: `${url.hostname} doesn't resolve. Check the spelling?` };
    return { ok: false, error: "That URL points at a private or local address, which fontcheck won't open." };
  }

  const proxy = await startProxy({
    maxBytes: LIMITS.maxBytes,
    onLimit: () => notes.push(`The page passed ${LIMITS.maxBytes / 1e6} MB, so we stopped downloading the rest. Later fonts may be missing.`),
  });
  let browser;
  let killTimer;
  try {
    const killed = new Promise((_, reject) => {
      killTimer = setTimeout(() => reject(new CheckError(`The check took longer than ${LIMITS.totalMs / 1000} seconds, so we stopped it.`)), LIMITS.totalMs);
    });
    const work = (async () => {
      browser = await chromium.launch({
        headless: true,
        timeout: 20_000,
        args: [
          // Every request, including ones the page makes, goes through our proxy.
          `--proxy-server=${proxy.url}`,
          // Chromium normally lets loopback addresses skip a proxy; don't.
          "--proxy-bypass-list=<-loopback>",
          "--disable-quic",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--disable-background-networking",
          "--disable-component-update",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-extensions",
          "--disable-sync",
          "--no-first-run",
          "--mute-audio",
          // One process for all frames: less memory, and the DOM walk can see into iframes.
          "--disable-site-isolation-trials",
          "--disable-features=site-per-process,IsolateOrigins,Translate,OptimizationHints,MediaRouter,DnsOverHttps",
          "--renderer-process-limit=1",
        ],
      });
      const version = browser.version().split(".")[0];
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version}.0.0.0 Safari/537.36`,
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      await context.addInitScript(() => {
        for (const k of ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"]) {
          try { delete window[k]; } catch {}
        }
      });
      // Pictures and video can't change which fonts load, so skip them.
      let skipped = 0;
      await context.route("**/*", (route) => {
        const t = route.request().resourceType();
        if (t === "image" || t === "media") { skipped++; return route.abort("blockedbyclient"); }
        return route.continue();
      });

      const page = await context.newPage();
      context.on("page", (p) => { if (p !== page) p.close().catch(() => {}); });

      const files = [];
      const failed = [];
      const pending = [];
      context.on("requestfinished", (req) => pending.push(collectFontFile(req, files, failed).catch(() => {})));
      context.on("requestfailed", (req) => {
        if (req.resourceType() === "font" || FONT_URL.test(req.url())) {
          failed.push({ url: req.url(), error: req.failure()?.errorText || "failed" });
        }
      });

      const cdp = await context.newCDPSession(page);
      const faces = [];
      cdp.on("CSS.fontsUpdated", (e) => { if (e.font) faces.push(e.font); });
      await cdp.send("DOM.enable");
      await cdp.send("CSS.enable");

      let response;
      try {
        response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: LIMITS.navMs });
      } catch (err) {
        throw new CheckError(friendlyNavError(String(err.message), proxy.state));
      }
      if (response?.headers()["x-fontcheck-blocked"]) {
        throw new CheckError(response.headers()["x-fontcheck-blocked"] === "private"
          ? "That URL redirected to a private or local address, which fontcheck won't open."
          : "A redirect pointed at a hostname that doesn't resolve.");
      }
      const status = response?.status() ?? null;
      if (status && status >= 400) notes.push(`The page answered with status ${status}; these are the fonts of that response.`);

      const loaded = await page.waitForLoadState("load", { timeout: LIMITS.loadMs }).then(() => true, () => false);
      if (!loaded) notes.push(`The page was still loading after ${LIMITS.loadMs / 1000} more seconds; we checked what had arrived.`);
      await withTimeout(page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {}), LIMITS.fontsReadyMs);
      await page.waitForTimeout(LIMITS.settleMs);
      await withTimeout(page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => {}), 2_000);
      await withTimeout(Promise.allSettled(pending), 5_000);

      const rendered = await renderedFonts(cdp, Math.min(deadline - 4_000, Date.now() + 12_000));
      if (rendered.capped) notes.push(`The page has a lot of text; we asked about the first ${LIMITS.maxTextNodes.toLocaleString("en-US")} text blocks.`);
      if (rendered.timedOut) notes.push("We ran out of time reading the rendered text, so some text wasn't checked.");

      const declared = await page.evaluate(() => Array.from(document.fonts).map((f) => ({
        family: f.family.replace(/^["']|["']$/g, ""), weight: f.weight, style: f.style, status: f.status, unicodeRange: f.unicodeRange,
      }))).catch(() => []);

      const finalUrl = page.url();
      const title = await page.title().catch(() => "");

      // Count each font file once, by URL, then decide what each one did.
      const byUrl = new Map();
      for (const f of files) if (!byUrl.has(f.url)) byUrl.set(f.url, f);
      const unique = [...byUrl.values()];
      for (const face of faces) face.urls = faceUrls(face.src, finalUrl);
      decide(unique, faces, rendered);
      await resolveByStyle(cdp, unique, faces, rendered, deadline - 3_000).catch(() => {});

      return { files: unique, failed, faces, rendered, declared, finalUrl, title, status, skipped };
    })();
    work.catch(() => {});
    const r = await Promise.race([work, killed]);
    clearTimeout(killTimer);

    const files = r.files;

    const inline = [];
    for (const face of r.faces) {
      if (!String(face.src).startsWith("data:")) continue;
      if (inline.some((x) => x.family === face.fontFamily && x.weight === face.fontWeight && x.style === face.fontStyle)) continue;
      const drawn = r.rendered.fonts.some((x) => x.isCustomFont && norm(x.familyName) === norm(face.platformFontFamily));
      inline.push({ family: face.fontFamily, weight: face.fontWeight, style: face.fontStyle, drawn });
    }

    const fonts = files.map((f) => {
      const cssFamilies = [...new Set(f.faces.map((x) => x.fontFamily))];
      const weights = [...new Set(f.faces.map((x) => x.fontWeight))];
      const styles = [...new Set(f.faces.map((x) => x.fontStyle))];
      let host = "";
      try { host = new URL(f.url).host; } catch {}
      return {
        url: f.url,
        host,
        crossOrigin: host !== new URL(r.finalUrl).host,
        family: cssFamilies[0] || f.meta.family || null,
        fileFamily: f.meta.family || null,
        postScriptName: f.meta.postScriptName || null,
        weights,
        styles,
        variable: f.meta.variable,
        format: f.meta.format || formatFromHints(f),
        bytes: f.bytes,
        bytesSource: f.bytesSource,
        contentEncoding: f.encoding === "identity" ? null : f.encoding,
        cacheControl: f.cacheControl,
        verdict: f.verdict,
        reason: f.reason,
        glyphs: f.glyphs ?? null,
      };
    }).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));

    const sum = (list) => list.reduce((s, f) => s + (f.bytes || 0), 0);
    const totals = {
      files: fonts.length,
      bytes: sum(fonts),
      usedBytes: sum(fonts.filter((f) => f.verdict === "used")),
      notUsedBytes: sum(fonts.filter((f) => f.verdict === "not-used")),
      unknownBytes: sum(fonts.filter((f) => f.verdict === "unknown")),
      notUsedFiles: fonts.filter((f) => f.verdict === "not-used").length,
      unknownFiles: fonts.filter((f) => f.verdict === "unknown").length,
    };

    // Declared but never fetched. A face that is only another character
    // range of a face that did load (Google Fonts' cyrillic or greek files,
    // say) is counted, not listed.
    const keyOf = (d) => `${norm(d.family)}|${d.weight}|${d.style}`;
    const loadedKeys = new Set(r.declared.filter((d) => d.status === "loaded").map(keyOf));
    const declaredOnly = [];
    let otherRanges = 0;
    for (const d of r.declared) {
      if (d.status !== "unloaded") continue;
      if (loadedKeys.has(keyOf(d))) { otherRanges++; continue; }
      const key = keyOf(d);
      const prev = declaredOnly.find((x) => x.key === key);
      if (prev) prev.ranges++;
      else declaredOnly.push({ key, family: d.family, weight: d.weight, style: d.style, ranges: 1 });
    }
    const renderedWith = r.rendered.fonts.filter((f) => f.isCustomFont)
      .map((f) => ({ family: f.familyName, postScriptName: f.postScriptName || null, glyphs: f.glyphCount }))
      .sort((a, b) => b.glyphs - a.glyphs);
    const systemFonts = [...new Set(r.rendered.fonts.filter((f) => !f.isCustomFont).map((f) => f.familyName))];

    const blockedHosts = {};
    for (const b of proxy.state.blocked) {
      if (b.reason !== "private") continue;
      blockedHosts[b.host] = (blockedHosts[b.host] || 0) + 1;
    }

    return {
      ok: true,
      url: url.href,
      finalUrl: r.finalUrl,
      title: r.title,
      status: r.status,
      elapsedMs: Date.now() - started,
      totals,
      fonts,
      inline,
      failed: dedupeFailed(r.failed),
      declaredNotDownloaded: declaredOnly.map(({ key, ...rest }) => rest),
      otherRangesNotNeeded: otherRanges,
      renderedWith,
      systemFonts,
      blocked: Object.entries(blockedHosts).map(([host, count]) => ({ host, count })),
      skippedImagesAndMedia: r.skipped,
      textBlocksChecked: r.rendered.answered,
      notes,
      ...(debug ? { debugFaces: r.faces.map((x) => ({ family: x.fontFamily, weight: x.fontWeight, style: x.fontStyle, src: String(x.src).slice(0, 300), platform: x.platformFontFamily, unicodeRange: x.unicodeRange })) } : {}),
    };
  } catch (err) {
    clearTimeout(killTimer);
    if (err instanceof CheckError) return { ok: false, error: err.message };
    console.error("check failed", url.href, err);
    return { ok: false, error: "Something went wrong on our side while checking that page." };
  } finally {
    if (browser) await browser.close().catch(() => {});
    await proxy.close().catch(() => {});
  }
}

function formatFromHints(f) {
  const t = f.contentType || "";
  if (/woff2/i.test(t)) return "woff2";
  if (/woff/i.test(t)) return "woff";
  const m = f.url.match(FONT_URL);
  return m ? m[1].toLowerCase() : null;
}

function dedupeFailed(list) {
  const seen = new Map();
  for (const f of list) if (!seen.has(f.url)) seen.set(f.url, f);
  return [...seen.values()];
}
