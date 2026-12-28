// The network guard refuses every local, private or special address and every name that resolves to one, and lets a public one through (k-webtools-1).
import { expect, test } from "bun:test";
import { guardUrl, isBlockedAddress } from "./web-guard";

const PUBLIC = async () => ["93.184.216.34"];

test("blocked addresses: loopback, private, CGNAT, link-local, metadata, unspecified, multicast, unique-local and IPv4-mapped", () => {
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.255",
    "169.254.169.254", "0.0.0.0", "224.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fe80::1%en0", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "not-an-ip",
  ]) expect({ address, blocked: isBlockedAddress(address) }).toEqual({ address, blocked: true });
});

test("public addresses pass, including neighbours of the blocked ranges", () => {
  for (const address of ["93.184.216.34", "8.8.8.8", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "169.253.1.1", "2606:4700::1111", "2001:4860:4860::8888"])
    expect({ address, blocked: isBlockedAddress(address) }).toEqual({ address, blocked: false });
});

test("guardUrl refuses other protocols, local names and private literals, and names only the host", async () => {
  expect(await guardUrl("file:///etc/passwd")).toEqual({ ok: false, reason: "only http and https urls are allowed." });
  expect(await guardUrl("not a url")).toEqual({ ok: false, reason: "the url is not valid." });
  for (const url of ["http://localhost:3000/", "http://printer.local/", "http://db.internal/", "http://[::1]/", "http://2130706433/", "http://0x7f.1/"]) {
    const result = await guardUrl(url, { resolve: PUBLIC });
    expect(result.ok).toBe(false);
  }
  const refused = await guardUrl("http://user:pw@10.0.0.5/admin?token=abc", { resolve: PUBLIC });
  expect(refused).toEqual({ ok: false, reason: "10.0.0.5 is a local or private address." });
});

test("guardUrl resolves a name and refuses it when any address is blocked, or when it does not resolve", async () => {
  const ok = await guardUrl("https://news.example/a?b=1", { resolve: PUBLIC });
  expect(ok.ok && ok.url.href).toBe("https://news.example/a?b=1");
  expect(await guardUrl("https://mixed.example/", { resolve: async () => ["93.184.216.34", "192.168.0.2"] }))
    .toEqual({ ok: false, reason: "mixed.example is a local or private address." });
  expect(await guardUrl("https://gone.example/", { resolve: async () => { throw new Error("ENOTFOUND"); } }))
    .toEqual({ ok: false, reason: "gone.example could not be resolved." });
  expect(await guardUrl("https://empty.example/", { resolve: async () => [] }))
    .toEqual({ ok: false, reason: "empty.example could not be resolved." });
});
