// Read a downloaded font file's own format and names (family, PostScript
// name) so it can be matched to the fonts Chromium says it rendered.
// Supports WOFF2, WOFF, TrueType and OpenType. Anything else gets a format
// and no names.

import zlib from "node:zlib";

// WOFF2's table directory refers to common tables by index (spec §5.1).
const WOFF2_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca", "prep",
  "CFF ", "VORG", "EBDT", "EBLC", "gasp", "hdmx", "kern", "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE",
  "GDEF", "GPOS", "GSUB", "EBSC", "JSTF", "MATH", "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt",
  "avar", "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar", "gvar", "hsty", "just", "lcar",
  "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat", "Gloc", "Feat", "Sill",
];

export function sniffFormat(buf) {
  if (!buf || buf.length < 4) return null;
  const sig = buf.toString("latin1", 0, 4);
  if (sig === "wOF2") return "woff2";
  if (sig === "wOFF") return "woff";
  if (sig === "OTTO") return "otf";
  if (sig === "true" || buf.readUInt32BE(0) === 0x00010000) return "ttf";
  if (sig === "ttcf") return "ttc";
  if (buf.length > 36 && buf.readUInt16LE(34) === 0x504c) return "eot";
  return null;
}

function readBase128(buf, pos) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const b = buf[pos.i++];
    value = value * 128 + (b & 0x7f);
    if ((b & 0x80) === 0) return value;
  }
  throw new Error("bad UIntBase128");
}

// Returns a map of tag -> table bytes, for the tables asked for.
function sfntTables(buf, want) {
  const num = buf.readUInt16BE(4);
  const out = {};
  for (let i = 0; i < num; i++) {
    const r = 12 + i * 16;
    const tag = buf.toString("latin1", r, r + 4);
    out[tag] = want.includes(tag) ? buf.subarray(buf.readUInt32BE(r + 8), buf.readUInt32BE(r + 8) + buf.readUInt32BE(r + 12)) : true;
  }
  return out;
}

function woffTables(buf, want) {
  const num = buf.readUInt16BE(12);
  const out = {};
  for (let i = 0; i < num; i++) {
    const r = 44 + i * 20;
    const tag = buf.toString("latin1", r, r + 4);
    if (!want.includes(tag)) { out[tag] = true; continue; }
    const off = buf.readUInt32BE(r + 4);
    const comp = buf.readUInt32BE(r + 8);
    const orig = buf.readUInt32BE(r + 12);
    const data = buf.subarray(off, off + comp);
    out[tag] = comp < orig ? zlib.inflateSync(data) : data;
  }
  return out;
}

function woff2Tables(buf, want) {
  const flavor = buf.toString("latin1", 4, 8);
  const num = buf.readUInt16BE(12);
  const compressedSize = buf.readUInt32BE(20);
  const pos = { i: 48 };
  const dir = [];
  for (let i = 0; i < num; i++) {
    const flags = buf[pos.i++];
    const idx = flags & 0x3f;
    let tag;
    if (idx === 63) { tag = buf.toString("latin1", pos.i, pos.i + 4); pos.i += 4; } else tag = WOFF2_TAGS[idx];
    const version = (flags >> 6) & 3;
    const origLength = readBase128(buf, pos);
    const transformed = tag === "glyf" || tag === "loca" ? version !== 3 : version !== 0;
    const length = transformed ? readBase128(buf, pos) : origLength;
    dir.push({ tag, length });
  }
  if (flavor === "ttcf") throw new Error("collections not read");
  const stream = zlib.brotliDecompressSync(buf.subarray(pos.i, pos.i + compressedSize));
  const out = {};
  let off = 0;
  for (const t of dir) {
    out[t.tag] = want.includes(t.tag) ? stream.subarray(off, off + t.length) : true;
    off += t.length;
  }
  return out;
}

function decodeName(bytes, platformID, encodingID) {
  if (platformID === 0 || platformID === 3) {
    // UTF-16BE
    const swapped = Buffer.from(bytes);
    swapped.swap16();
    return swapped.toString("utf16le");
  }
  if (platformID === 1 && encodingID === 0) return bytes.toString("latin1");
  return null;
}

function readNames(name) {
  const count = name.readUInt16BE(2);
  const strOff = name.readUInt16BE(4);
  const best = {};
  const score = (p, lang) => (p === 3 && lang === 0x409 ? 3 : p === 3 ? 2 : p === 0 ? 1.5 : 1);
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    const platformID = name.readUInt16BE(r);
    const encodingID = name.readUInt16BE(r + 2);
    const lang = name.readUInt16BE(r + 4);
    const nameID = name.readUInt16BE(r + 6);
    const len = name.readUInt16BE(r + 8);
    const off = name.readUInt16BE(r + 10);
    if (![1, 4, 6, 16].includes(nameID)) continue;
    const s = decodeName(name.subarray(strOff + off, strOff + off + len), platformID, encodingID);
    if (!s) continue;
    const sc = score(platformID, lang);
    if (!best[nameID] || best[nameID].sc < sc) best[nameID] = { s: s.replace(/\0/g, "").trim(), sc };
  }
  // Subsetting tools sometimes blank names to "." or similar; treat those as missing.
  const ok = (v) => (v && /[a-z0-9]/i.test(v) && v.length > 1 ? v : null);
  return {
    family: ok((best[16] || best[1])?.s),
    fullName: ok(best[4]?.s),
    postScriptName: ok(best[6]?.s),
  };
}

// Never throws. Returns { format, family, fullName, postScriptName, variable }.
export function readFontMeta(buf) {
  const format = sniffFormat(buf);
  const meta = { format, family: null, fullName: null, postScriptName: null, variable: false };
  try {
    const want = ["name"];
    let tables = null;
    if (format === "woff2") tables = woff2Tables(buf, want);
    else if (format === "woff") tables = woffTables(buf, want);
    else if (format === "ttf" || format === "otf") tables = sfntTables(buf, want);
    if (tables) {
      meta.variable = Boolean(tables.fvar);
      if (tables.name && tables.name !== true) Object.assign(meta, readNames(tables.name));
    }
  } catch {
    // Leave the names empty; the caller says "couldn't tell" where it matters.
  }
  return meta;
}
