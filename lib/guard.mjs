// Address guard. fontcheck only talks to the public internet: every hostname
// the browser asks for is resolved here, and the connection is refused if any
// address it resolves to is private, local, link-local, reserved or a cloud
// metadata endpoint. The proxy then connects to the exact address it checked,
// so a second DNS answer can't swap in a private one.

import dns from "node:dns/promises";
import net from "node:net";

const blockV4 = new net.BlockList();
for (const [addr, bits] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, includes 169.254.169.254 metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255
]) {
  blockV4.addSubnet(addr, bits, "ipv4");
}

const blockV6 = new net.BlockList();
for (const [addr, bits] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local, includes fd00:ec2::254 metadata
  ["fe80::", 10], // link-local
  ["fec0::", 10], // old site-local
  ["ff00::", 8], // multicast
]) {
  blockV6.addSubnet(addr, bits, "ipv6");
}

// Expand an IPv6 address to 8 numbers. Returns null if it isn't one.
function ipv6Groups(ip) {
  if (net.isIPv6(ip) === false) return null;
  let s = ip.split("%")[0];
  // A trailing dotted IPv4 part becomes two groups.
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    const p = m[2].split(".").map(Number);
    s = m[1] + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, null];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === null ? [] : new Array(8 - h.length - t.length).fill("0");
  const groups = [...h, ...fill, ...t].map((g) => parseInt(g || "0", 16));
  return groups.length === 8 ? groups : null;
}

function v4FromGroups(a, b) {
  return [a >> 8, a & 255, b >> 8, b & 255].join(".");
}

// True only for addresses that are reachable on the public internet.
export function isPublicAddress(ip) {
  if (net.isIPv4(ip)) return !blockV4.check(ip, "ipv4");
  const g = ipv6Groups(ip);
  if (!g) return false;
  // Only global unicast (2000::/3) is public.
  if ((g[0] & 0xe000) !== 0x2000) {
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses
    // carry an IPv4 address; judge that one instead.
    const zeros = g.slice(0, 5).every((x) => x === 0);
    if (zeros && (g[5] === 0xffff || g[5] === 0)) return isPublicAddress(v4FromGroups(g[6], g[7]));
    // NAT64 well-known prefix 64:ff9b::/96 carries an IPv4 address too.
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return isPublicAddress(v4FromGroups(g[6], g[7]));
    }
    return false;
  }
  // 6to4 (2002::/16) embeds an IPv4 address in groups 1 and 2.
  if (g[0] === 0x2002) return isPublicAddress(v4FromGroups(g[1], g[2]));
  return !blockV6.check(g.map((x) => x.toString(16)).join(":"), "ipv6");
}

const BLOCKED_NAMES = [/^localhost$/, /\.localhost$/, /\.local$/, /\.internal$/, /\.home\.arpa$/, /\.lan$/, /\.intranet$/, /\.corp$/];

// Hostname rules that need no DNS: IP literals are judged directly, names
// must have a dot and must not be a local-only suffix.
export function hostProblem(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!h) return "no hostname";
  if (net.isIP(h)) return isPublicAddress(h) ? null : "a private or local address";
  if (!h.includes(".")) return "a local-only hostname";
  if (BLOCKED_NAMES.some((re) => re.test(h))) return "a local-only hostname";
  return null;
}

// Resolve a hostname and return the one address to connect to, or throw an
// error whose .code is BLOCKED or NXDOMAIN.
export async function resolvePublic(hostname) {
  const h = String(hostname).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const problem = hostProblem(h);
  if (problem) throw Object.assign(new Error(problem), { code: "BLOCKED" });
  if (net.isIP(h)) return { address: h, family: net.isIP(h) };
  let answers;
  try {
    answers = await dns.lookup(h, { all: true, verbatim: true });
  } catch (err) {
    throw Object.assign(new Error("that hostname doesn't resolve"), { code: "NXDOMAIN", cause: err });
  }
  if (!answers.length) throw Object.assign(new Error("that hostname doesn't resolve"), { code: "NXDOMAIN" });
  // Strict: one private answer blocks the name, even if others are public.
  if (answers.some((a) => !isPublicAddress(a.address))) {
    throw Object.assign(new Error("a private or local address"), { code: "BLOCKED" });
  }
  // Prefer IPv4; many hosts (Render included) have no IPv6 route out.
  return answers.find((a) => a.family === 4) || answers[0];
}

// Check the address a user typed. Returns { url } or { error }.
export function parseTarget(input) {
  let raw = String(input || "").trim();
  if (!raw) return { error: "Paste a URL to check." };
  if (raw.length > 2048) return { error: "That URL is too long (2,048 characters at most)." };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) raw = "https://" + raw;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { error: "That doesn't look like a URL." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "Only http and https URLs can be checked." };
  }
  if (url.username || url.password) return { error: "URLs with a username or password in them aren't checked." };
  const problem = hostProblem(url.hostname);
  if (problem) return { error: `That URL points at ${problem}, which fontcheck won't open.` };
  url.hash = "";
  return { url };
}
