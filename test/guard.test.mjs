import { test } from "node:test";
import assert from "node:assert/strict";
import { isPublicAddress, parseTarget, hostProblem } from "../lib/guard.mjs";

test("private, local and metadata addresses are not public", () => {
  for (const ip of [
    "127.0.0.1", "10.0.0.8", "172.16.5.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fd00:ec2::254", "fc00::1", "::ffff:127.0.0.1",
    "::ffff:7f00:1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:c0a8:0101::1", "2001:db8::1", "ff02::1",
  ]) assert.equal(isPublicAddress(ip), false, ip);
});

test("ordinary public addresses are public", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "151.101.1.69", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test("typed URLs are checked before any DNS", () => {
  assert.match(parseTarget("http://localhost:3000").error, /local-only/);
  assert.match(parseTarget("http://2130706433/").error, /private or local/); // 127.0.0.1 in decimal
  assert.match(parseTarget("http://0x7f.1/").error, /private or local/);
  assert.match(parseTarget("http://[::1]:80/").error, /private or local/);
  assert.match(parseTarget("http://169.254.169.254/latest/meta-data/").error, /private or local/);
  assert.match(parseTarget("https://metadata.google.internal/").error, /local-only/);
  assert.match(parseTarget("file:///etc/passwd").error, /Only http and https/);
  assert.match(parseTarget("javascript:alert(1)").error, /Only http and https/);
  assert.match(parseTarget("http://a:b@example.com").error, /username or password/);
  assert.equal(parseTarget("example.com").url.href, "https://example.com/");
  assert.equal(hostProblem("intranet"), "a local-only hostname");
});
