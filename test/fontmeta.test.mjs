import { test } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { readFontMeta, sniffFormat } from "../lib/fontmeta.mjs";

// A name table with family (1), full name (4) and PostScript name (6) in
// Windows UTF-16BE, built by hand so the tests need no font files.
function nameTable(family, full, ps) {
  const strs = [[1, family], [4, full], [6, ps]].map(([id, s]) => {
    const b = Buffer.from(s, "utf16le"); b.swap16(); return [id, b];
  });
  const head = Buffer.alloc(6 + strs.length * 12);
  head.writeUInt16BE(0, 0); head.writeUInt16BE(strs.length, 2); head.writeUInt16BE(head.length, 4);
  let off = 0;
  strs.forEach(([id, b], i) => {
    const r = 6 + i * 12;
    head.writeUInt16BE(3, r); head.writeUInt16BE(1, r + 2); head.writeUInt16BE(0x409, r + 4);
    head.writeUInt16BE(id, r + 6); head.writeUInt16BE(b.length, r + 8); head.writeUInt16BE(off, r + 10);
    off += b.length;
  });
  return Buffer.concat([head, ...strs.map(([, b]) => b)]);
}

function sfnt(name) {
  const h = Buffer.alloc(12 + 16);
  h.writeUInt32BE(0x00010000, 0); h.writeUInt16BE(1, 4);
  h.write("name", 12, "latin1"); h.writeUInt32BE(28, 20); h.writeUInt32BE(name.length, 24);
  return Buffer.concat([h, name]);
}

function woff(name) {
  const comp = zlib.deflateSync(name);
  const h = Buffer.alloc(44 + 20);
  h.write("wOFF", 0, "latin1"); h.writeUInt32BE(0x00010000, 4); h.writeUInt16BE(1, 12);
  h.write("name", 44, "latin1"); h.writeUInt32BE(64, 48); h.writeUInt32BE(comp.length, 52); h.writeUInt32BE(name.length, 56);
  return Buffer.concat([h, comp]);
}

function woff2(name, extra) {
  // Directory: an 'OS/2' table (index 6) of `extra` bytes, then 'name' (index 5).
  const stream = Buffer.concat([Buffer.alloc(extra), name]);
  const comp = zlib.brotliCompressSync(stream);
  const base128 = (n) => { const out = []; do { out.unshift((n & 0x7f) | (out.length ? 0x80 : 0)); n >>>= 7; } while (n); return Buffer.from(out); };
  const dir = Buffer.concat([Buffer.from([6]), base128(extra), Buffer.from([5]), base128(name.length)]);
  const h = Buffer.alloc(48);
  h.write("wOF2", 0, "latin1"); h.writeUInt32BE(0x00010000, 4); h.writeUInt16BE(2, 12); h.writeUInt32BE(comp.length, 20);
  return Buffer.concat([h, dir, comp]);
}

const NAME = nameTable("Test Sans", "Test Sans Bold", "TestSans-Bold");
const WANT = { family: "Test Sans", fullName: "Test Sans Bold", postScriptName: "TestSans-Bold" };

test("reads names from TrueType, WOFF and WOFF2", () => {
  for (const [fmt, buf] of [["ttf", sfnt(NAME)], ["woff", woff(NAME)], ["woff2", woff2(NAME, 300)]]) {
    const m = readFontMeta(buf);
    assert.equal(m.format, fmt);
    assert.deepEqual({ family: m.family, fullName: m.fullName, postScriptName: m.postScriptName }, WANT);
  }
});

test("garbage is not a font and does not throw", () => {
  assert.equal(sniffFormat(Buffer.from("<html>nope</html>")), null);
  const m = readFontMeta(Buffer.from("wOF2 but truncated"));
  assert.equal(m.format, "woff2");
  assert.equal(m.postScriptName, null);
});
