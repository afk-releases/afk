import { describe, expect, it } from "vitest";
import { grafanaUrlRefusal } from "./address";

/** A resolver that answers from a table, so no test reaches DNS. */
const resolver = (table: Record<string, string[]>) => async (host: string) => {
  const found = table[host];
  if (!found) throw new Error(`ENOTFOUND ${host}`);
  return found;
};
const resolve = resolver({
  "grafana.example.com": ["203.0.113.10"],
  "rebind.example.com": ["203.0.113.11", "10.0.0.5"],
  "metadata.example.com": ["169.254.169.254"],
  "loop.example.com": ["::1"],
  "mapped.example.com": ["::ffff:a00:5"],
  "public6.example.com": ["2001:db8::1", "::ffff:cb00:710a"],
});

describe("where afk's server may send a product's Grafana token (AFK-2877)", () => {
  it("takes an https base URL whose host resolves only to public addresses", async () => {
    expect(await grafanaUrlRefusal("https://grafana.example.com", [], resolve)).toBeNull();
    expect(await grafanaUrlRefusal("https://grafana.example.com/grafana/", [], resolve)).toBeNull();
    expect(await grafanaUrlRefusal("https://203.0.113.10", [], resolve)).toBeNull();
  });

  it("refuses a missing GRAFANA_URL", async () => {
    expect(await grafanaUrlRefusal(undefined, [], resolve)).toMatch(/isn't on the product's Credentials card/);
    expect(await grafanaUrlRefusal("  ", [], resolve)).toMatch(/isn't on the product's Credentials card/);
  });

  it("refuses http, a user, a query and a fragment", async () => {
    expect(await grafanaUrlRefusal("http://grafana.example.com", [], resolve)).toMatch(/isn't an https URL/);
    expect(await grafanaUrlRefusal("https://u:p@grafana.example.com", [], resolve)).toMatch(/carries a user/);
    expect(await grafanaUrlRefusal("https://grafana.example.com/?next=x", [], resolve)).toMatch(/query or a fragment/);
    expect(await grafanaUrlRefusal("https://grafana.example.com/?", [], resolve)).toMatch(/query or a fragment/);
    expect(await grafanaUrlRefusal("https://grafana.example.com/#x", [], resolve)).toMatch(/query or a fragment/);
    expect(await grafanaUrlRefusal("not a url", [], resolve)).toMatch(/isn't a URL/);
  });

  it("refuses a loopback, private, link-local or cluster address, by name or by number", async () => {
    for (const url of ["https://127.0.0.1", "https://10.1.2.3", "https://172.20.0.1", "https://192.168.1.1", "https://169.254.169.254", "https://100.100.1.1", "https://[::1]", "https://[fd00::1]"]) {
      expect(await grafanaUrlRefusal(url, [], resolve), url).toMatch(/loopback, private, link-local or cluster address/);
    }
    for (const url of ["https://localhost", "https://grafana", "https://grafana.monitoring.svc", "https://grafana.monitoring.svc.cluster.local", "https://grafana.corp.internal"]) {
      expect(await grafanaUrlRefusal(url, [], resolve), url).toMatch(/local/);
    }
  });

  it("judges the IPv4 address an IPv6 literal carries, in either written form", async () => {
    for (const url of ["https://[::ffff:127.0.0.1]", "https://[::ffff:7f00:1]", "https://[::ffff:a9fe:a9fe]", "https://[::ffff:10.213.47.19]", "https://[::7f00:1]", "https://[64:ff9b::a9fe:a9fe]", "https://[64:ff9b:1::a00:1]", "https://[2002:a00:1::]", "https://[::ffff:0:7f00:1]"]) {
      expect(await grafanaUrlRefusal(url, [], resolve), url).toMatch(/loopback, private, link-local or cluster address/);
    }
    expect(await grafanaUrlRefusal("https://[::ffff:203.0.113.10]", [], resolve)).toBeNull();
    expect(await grafanaUrlRefusal("https://[2001:db8::1]", [], resolve)).toBeNull();
    expect(await grafanaUrlRefusal("https://mapped.example.com", [], resolve)).toMatch(/resolves to a loopback, private/);
    expect(await grafanaUrlRefusal("https://public6.example.com", [], resolve)).toBeNull();
  });

  it("refuses a public name that resolves to an inside address, any one of them", async () => {
    expect(await grafanaUrlRefusal("https://rebind.example.com", [], resolve)).toMatch(/resolves to a loopback, private/);
    expect(await grafanaUrlRefusal("https://metadata.example.com", [], resolve)).toMatch(/resolves to a loopback, private/);
    expect(await grafanaUrlRefusal("https://loop.example.com", [], resolve)).toMatch(/resolves to a loopback, private/);
    expect(await grafanaUrlRefusal("https://nowhere.example.com", [], resolve)).toMatch(/doesn't resolve/);
  });

  it("refuses afk's own host, and never quotes the address back", async () => {
    expect(await grafanaUrlRefusal("https://board.example.com", ["example.com"], resolve)).toMatch(/afk's own host/);
    const said = await grafanaUrlRefusal("http://secret-host.example.com/path", [], resolve);
    expect(said).not.toContain("secret-host");
  });
});
