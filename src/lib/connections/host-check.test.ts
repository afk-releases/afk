import { describe, expect, it } from "vitest";
import { checkGitHost, clusterDomain, plainHost, proxyFor, proxyRefusal, PROXIED_LOOKUP, type Env, type HostWorld } from "./host-check";
import { ConnectionRefused, HostUnresolved } from "./types";

/**
 * The git host check every git connection shares (AFK-9808's term 4,
 * AFK-9972): on a direct hub it resolves, refuses inside and pins; on a hub
 * behind the installation's proxy it refuses inside literals in any encoding
 * and local or cluster names, refuses an inside answer, leaves a name the
 * server can't resolve to the proxy, and pins nothing.
 */

const PROXIED = { HTTPS_PROXY: "http://proxy.acme.example:3128", NO_PROXY: "localhost,127.0.0.1,.svc,.cluster.local,10.0.0.1,git.direct.acme.example" };
const RESOLV = "nameserver 10.96.0.10\nsearch afk.svc.cluster.local svc.cluster.local cluster.local\noptions ndots:5\n";

/** A world whose names resolve as `answers` says (a missing name resolves to nothing), under `env`. */
function world(env: Env, answers: Record<string, string[] | "hang"> = {}, resolvConf = RESOLV): HostWorld & { asked: string[] } {
  const asked: string[] = [];
  return {
    env,
    asked,
    resolve: async (host) => {
      asked.push(host);
      const a = answers[host];
      if (a === "hang") return new Promise(() => {});
      if (!a) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
      return a;
    },
    resolvConf: () => resolvConf,
  };
}

const INSIDE = "resolves to a loopback, private, link-local or cluster address.";

describe("a direct hub", () => {
  it("resolves, refuses an inside answer or none, and pins the addresses it checked, as AFK-9786 landed it", async () => {
    const w = world({}, { "github.com": ["140.82.121.3", "2606:50c0:8000::153"], "git.acme.dev": ["10.0.0.4"] });
    expect(await checkGitHost("github.com", 443, { world: w })).toEqual({ pin: "github.com:443:140.82.121.3,[2606:50c0:8000::153]", address: "140.82.121.3", proxy: null });
    await expect(checkGitHost("git.acme.dev", 443, { world: w })).rejects.toThrow(`git.acme.dev ${INSIDE}`);
    await expect(checkGitHost("nowhere.acme.dev", 443, { world: w })).rejects.toThrow("nowhere.acme.dev doesn't resolve, so afk can't reach it.");
    // A literal is its own target: nothing is pinned, since curloptResolve's host field takes no IPv6 literal (AFK-10036).
    expect(await checkGitHost("140.82.121.3", 8443, { world: w })).toEqual({ pin: null, address: "140.82.121.3", proxy: null });
    expect(await checkGitHost("[2606:50c0:8000::153]", 443, { world: w })).toEqual({ pin: null, address: "2606:50c0:8000::153", proxy: null });
  });

  it("refuses a name that finds no address as HostUnresolved, and an inside answer as a plain refusal (AFK-10701)", async () => {
    const w = world({}, { "git.acme.dev": ["10.0.0.4"] });
    const none = await checkGitHost("nowhere.acme.dev", 443, { world: w }).catch((e: unknown) => e);
    expect(none).toBeInstanceOf(HostUnresolved);
    expect(none).toBeInstanceOf(ConnectionRefused);
    const inside = await checkGitHost("git.acme.dev", 443, { world: w }).catch((e: unknown) => e);
    expect(inside).toBeInstanceOf(ConnectionRefused);
    expect(inside).not.toBeInstanceOf(HostUnresolved);
  });

  it("refuses a lookup that outruns the deadline in the caller's words", async () => {
    const w = world({}, { "slow.acme.dev": "hang" });
    const late = (who: string) => new Error(`${who} was late`);
    await expect(checkGitHost("slow.acme.dev", 443, { world: w, deadline: Date.now() + 30, late })).rejects.toThrow("slow.acme.dev was late");
  });
});

describe("a hub behind the installation's proxy", () => {
  it("leaves a name the server can't resolve to the proxy, naming it, and pins nothing", async () => {
    const w = world(PROXIED);
    expect(await checkGitHost("github.com", 443, { world: w })).toEqual({ pin: null, address: null, proxy: "proxy.acme.example:3128" });
    expect(w.asked).toEqual(["github.com"]);
  });

  it("checks a host git reaches itself, as SSH always is (AFK-9811), as a direct hub does, proxy or not", async () => {
    const w = world(PROXIED, { "git.acme.dev": ["8.8.4.4"] });
    expect(await checkGitHost("git.acme.dev", 22, { world: w, direct: true })).toEqual({ pin: "git.acme.dev:22:8.8.4.4", address: "8.8.4.4", proxy: null });
    await expect(checkGitHost("nowhere.acme.dev", 22, { world: w, direct: true })).rejects.toThrow("nowhere.acme.dev doesn't resolve, so afk can't reach it.");
  });

  it("still refuses a name the server resolves inside, and pins nothing for one it resolves outside", async () => {
    const w = world(PROXIED, { "git.acme.dev": ["192.168.4.4"], "gitlab.acme.dev": ["8.8.4.4"] });
    await expect(checkGitHost("git.acme.dev", 443, { world: w })).rejects.toThrow(`git.acme.dev ${INSIDE}`);
    expect(await checkGitHost("gitlab.acme.dev", 443, { world: w })).toEqual({ pin: null, address: null, proxy: "proxy.acme.example:3128" });
  });

  it("refuses an inside address in every encoding", async () => {
    const w = world(PROXIED);
    for (const host of ["127.0.0.1", "127.1", "0x7f.1", "0x7f000001", "2130706433", "017700000001", "0177.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "[::1]", "::1", "[::ffff:127.0.0.1]", "::ffff:7f00:1", "fd00::1", "fe80::1", "0.0.0.0"]) {
      await expect(checkGitHost(host, 443, { world: w }), host).rejects.toThrow(INSIDE);
    }
    expect(w.asked).toEqual([]);
  });

  it("refuses a local or cluster name before asking DNS, the cluster's own domain read from the pod's search list", async () => {
    const custom = "search afk.svc.k8s.acme.example svc.k8s.acme.example k8s.acme.example\n";
    for (const [host, conf] of [
      ["localhost", RESOLV],
      ["localhost.", RESOLV],
      ["gitea", RESOLV],
      ["gitea.afk.svc", RESOLV],
      ["gitea.afk.svc.cluster.local", RESOLV],
      ["box.localhost", RESOLV],
      ["box.home.arpa", RESOLV],
      ["box.internal", RESOLV],
      ["gitea.afk.k8s.acme.example", custom],
    ] as const) {
      const w = world({ HTTPS_PROXY: PROXIED.HTTPS_PROXY }, {}, conf);
      await expect(checkGitHost(host, 443, { world: w }), host).rejects.toThrow(/is a local or cluster name\.$/);
      expect(w.asked, host).toEqual([]);
    }
  });

  it("keeps the whole direct check for a host NO_PROXY sends past the proxy", async () => {
    const w = world(PROXIED, { "git.direct.acme.example": ["203.0.113.7"] });
    expect(await checkGitHost("git.direct.acme.example", 443, { world: w })).toEqual({ pin: "git.direct.acme.example:443:203.0.113.7", address: "203.0.113.7", proxy: null });
    await expect(checkGitHost("other.git.direct.acme.example", 443, { world: w })).rejects.toThrow("doesn't resolve, so afk can't reach it.");
  });

  it("stops waiting on a hanging lookup and leaves the name to the proxy, rather than spending the Check's time", async () => {
    const was = PROXIED_LOOKUP.ms;
    PROXIED_LOOKUP.ms = 20;
    try {
      const w = world(PROXIED, { "github.com": "hang" });
      const started = Date.now();
      expect(await checkGitHost("github.com", 443, { world: w, deadline: Date.now() + 8_000 })).toEqual({ pin: null, address: null, proxy: "proxy.acme.example:3128" });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      PROXIED_LOOKUP.ms = was;
    }
  });
});

describe("which proxy git takes", () => {
  it("reads the environment as curl does: the lower-case name first, then ALL_PROXY, past NO_PROXY", () => {
    expect(proxyFor("github.com", {})).toBeNull();
    expect(proxyFor("github.com", { https_proxy: "http://a:1", HTTPS_PROXY: "http://b:2" })?.host).toBe("a:1");
    expect(proxyFor("github.com", { ALL_PROXY: "c:3" })?.host).toBe("c:3");
    expect(proxyFor("github.com", { HTTPS_PROXY: "http://b:2", NO_PROXY: "*" })).toBeNull();
    expect(proxyFor("api.github.com", { HTTPS_PROXY: "http://b:2", NO_PROXY: "github.com" })).toBeNull();
    expect(proxyFor("api.github.com", { HTTPS_PROXY: "http://b:2", no_proxy: ".github.com" })).toBeNull();
    expect(proxyFor("notgithub.com", { HTTPS_PROXY: "http://b:2", NO_PROXY: "github.com" })?.host).toBe("b:2");
    expect(proxyFor("GitHub.com.", { HTTPS_PROXY: "http://b:2", NO_PROXY: "github.com" })).toBeNull();
  });

  it("names the proxy by host and port alone where git's words say it is why", async () => {
    const w = world({ HTTPS_PROXY: "http://user:secret@proxy.acme.example:3128" });
    const { proxy } = await checkGitHost("github.com", 443, { world: w });
    expect(proxy).toBe("proxy.acme.example:3128");
    expect(proxyRefusal("github.com", proxy, "fatal: unable to access 'https://github.com/a/b/': CONNECT tunnel failed, response 403")).toBe(
      "afk reaches github.com through the installation's proxy at proxy.acme.example:3128, which didn't let it through: fatal: unable to access 'https://github.com/a/b/': CONNECT tunnel failed, response 403.",
    );
    expect(proxyRefusal("github.com", proxy, "remote: Repository not found.")).toBeNull();
    expect(proxyRefusal("github.com", null, "Received HTTP code 403 from proxy after CONNECT")).toBeNull();
  });
});

describe("the host's plain form", () => {
  it("decodes every encoding a URL's parser takes, and reads the cluster's domain from the search list", () => {
    expect(plainHost("0x7f.1")).toBe("127.0.0.1");
    expect(plainHost("[::FFFF:127.0.0.1]")).toBe("::ffff:7f00:1");
    expect(plainHost("GitHub.COM.")).toBe("github.com");
    expect(clusterDomain(RESOLV)).toBe("cluster.local");
    expect(clusterDomain("nameserver 1.1.1.1\n")).toBeNull();
  });
});
