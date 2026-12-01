import { describe, expect, it } from "vitest";
import { afkOwnHosts, privateAddress, researchFetchRefusal, type Resolve } from "./research-fetch";

/**
 * Where an off-cell research runner may fetch (AFK-1007, AFK-870's
 * correction of 19 Oct): the open web, never the M5's own front door,
 * private addresses or afk's hosts.
 */

const resolveTo =
  (table: Record<string, string[]>): Resolve =>
  async (host) => {
    if (!table[host]) throw new Error("ENOTFOUND");
    return table[host];
  };
const dns = resolveTo({ "docs.example.com": ["93.184.216.34"], "sneaky.example.net": ["93.184.216.35", "127.0.0.1"], "tailnet.example.org": ["100.101.102.103"] });
const own = afkOwnHosts(["http://127.0.0.1:2350", "https://afk.dev-squad.example", null, "not a url"]);

describe("an off-cell research fetch (AFK-1007)", () => {
  it("never reaches afk's front door on loopback, or any other local address", async () => {
    for (const url of [
      "http://127.0.0.1:2350/api/todos",
      "http://127.0.0.1:2351/api/status",
      "http://localhost:2350/",
      "http://[::1]:2350/",
      "http://0.0.0.0:2350/",
      "http://10.0.0.5/",
      "http://192.168.1.10/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.7/",
      "http://afk-hub/",
      "http://printer.local/",
      "http://metadata.google.internal/",
      "https://m5.tail1234.ts.net/",
    ]) {
      expect(await researchFetchRefusal(url, own, dns), url).not.toBeNull();
    }
  });

  it("refuses afk's own hosts, names that resolve inside, unresolvable names, other schemes and credentials", async () => {
    expect(await researchFetchRefusal("https://afk.dev-squad.example/api/status", own, dns)).toMatch(/afk's own/);
    expect(await researchFetchRefusal("https://sneaky.example.net/", own, dns)).toMatch(/resolves to 127\.0\.0\.1/);
    expect(await researchFetchRefusal("https://tailnet.example.org/", own, dns)).toMatch(/100\.101\.102\.103/);
    expect(await researchFetchRefusal("https://nowhere.example/", own, dns)).toMatch(/does not resolve/);
    expect(await researchFetchRefusal("file:///etc/passwd", own, dns)).toMatch(/not file:/);
    expect(await researchFetchRefusal("https://user:pw@docs.example.com/", own, dns)).toMatch(/credentials/);
    expect(await researchFetchRefusal("https://93.184.216.34/", own, dns)).toMatch(/by name/);
  });

  it("lets a public site through", async () => {
    expect(await researchFetchRefusal("https://docs.example.com/guide", own, dns)).toBeNull();
  });

  it("knows the public internet from the rest", () => {
    expect(privateAddress("8.8.8.8")).toBe(false);
    expect(privateAddress("2606:4700::1111")).toBe(false);
    expect(privateAddress("::ffff:127.0.0.1")).toBe(true);
    expect(privateAddress("fd12::1")).toBe(true);
    expect(privateAddress("172.20.0.1")).toBe(true);
    expect(privateAddress("not an address")).toBe(true);
  });

  it("judges the IPv4 address an IPv6 one carries, in either written form (AFK-5300)", async () => {
    const carried = resolveTo({ "mapped.example.com": ["::ffff:a00:5"] });
    for (const url of ["http://[::ffff:7f00:1]/", "http://[::ffff:a9fe:a9fe]/latest/meta-data/", "http://[64:ff9b::a9fe:a9fe]/", "http://[2002:a00:1::]/"]) {
      expect(await researchFetchRefusal(url, own, dns), url).toMatch(/private address/);
    }
    expect(await researchFetchRefusal("https://mapped.example.com/", own, carried)).toMatch(/resolves to ::ffff:a00:5/);
    expect(privateAddress("::ffff:0:7f00:1")).toBe(true);
    expect(privateAddress("64:ff9b:1::a00:1")).toBe(true);
    expect(privateAddress("::ffff:203.0.113.10")).toBe(false);
    expect(await researchFetchRefusal("http://[::ffff:203.0.113.10]/", own, dns)).toMatch(/by name/);
  });
});
