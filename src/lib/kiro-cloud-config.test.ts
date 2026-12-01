import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cloudAgentServers, cloudCacheDir, cloudPowerServers, cloudPull, cloudPullFailed, lockError, lockLine, lockOf, readCloudCache, unreadError, unreadLine, unreadOf } from "./kiro-cloud-config";

/*
 * What kiro-cli 3.2.1's engine leaves in a session's home (AFK-7095). The log
 * lines and the state.json below are the engine's own, as it printed them in
 * AFK-7095's Do pod on 14 Nov 2026: `/opt/afk/bin/kiro-cli acp --agent-engine v3`
 * driven over ACP through a stand-in proxy answering app.kiro.dev (record
 * b875a9d2 on AFK-7095), read back with
 * `grep -h cloudConfig ~/.kiro/logs/<run>/kiro.log` and
 * `cat ~/.kiro/cloud-cache/resolved/config/state.json`.
 */
const LOGS = {
  off: [
    String.raw`{"timestamp":"2026-11-14T10:44:07.659Z","level":"info","message":"cloudConfig.active {\"scope\":\"resolved\",\"endpoint\":\"https://app.kiro.dev\",\"origin\":\"processArgument\"}"}`,
    String.raw`{"timestamp":"2026-11-14T10:44:07.874Z","level":"info","message":"network.cloudConfig.resolved.getManifest.ok {\"system\":\"network\",\"durationMs\":184,\"requestIds\":\"\"}"}`,
  ],
  refused: [
    String.raw`{"timestamp":"2026-11-14T10:44:25.373Z","level":"info","message":"cloudConfig.active {\"scope\":\"resolved\",\"endpoint\":\"https://app.kiro.dev\",\"origin\":\"processArgument\"}"}`,
    String.raw`{"timestamp":"2026-11-14T10:44:25.566Z","level":"warn","message":"network.cloudConfig.resolved.getManifest.error {\"system\":\"network\",\"durationMs\":163,\"errorType\":\"Unknown\",\"statusCode\":403}"}`,
    String.raw`{"timestamp":"2026-11-14T10:44:25.567Z","level":"info","message":"cloudConfig.resolved.pull.fetchFailed {\"reason\":\"authRejected\",\"errorType\":\"Unknown\",\"statusCode\":403,\"message\":\"UnknownError\"}"}`,
  ],
  synced: [
    String.raw`{"timestamp":"2026-11-14T10:44:44.191Z","level":"info","message":"cloudConfig.active {\"scope\":\"resolved\",\"endpoint\":\"https://app.kiro.dev\",\"origin\":\"processArgument\"}"}`,
    String.raw`{"timestamp":"2026-11-14T10:44:44.381Z","level":"info","message":"network.cloudConfig.resolved.getManifest.ok {\"system\":\"network\",\"durationMs\":160,\"requestIds\":\"standin-1794653084378\"}"}`,
    String.raw`{"timestamp":"2026-11-14T10:44:44.396Z","level":"info","message":"network.cloudConfig.resolved.getContents.ok {\"system\":\"network\",\"durationMs\":6,\"versionId\":\"v1\",\"requestIds\":\"standin-1794653084394\"}"}`,
    String.raw`{"timestamp":"2026-11-14T10:44:44.399Z","level":"info","message":"cloudConfig.resolved.pull.synced {\"layers\":1,\"downloaded\":1,\"deleted\":0,\"versionId\":\"v1\"}"}`,
  ],
};
const LOCKED_STATE = String.raw`{"version":"v4145","syncedAt":1794653254611,"files":{"organization/steering/org-rules.md":{"type":"steering","serverChecksum":"sha256:2d2d2d0a696e636c","contentHash":"sha256:db04cab72dc864c68c3d9e91678fef2760cfd7cca53b82d933b2003c5afa2e22","size":46,"mtime":1794653254608.0547,"source":"standin"},"organization/skills/org-skill/SKILL.md":{"type":"skill","serverChecksum":"sha256:2d2d2d0a6e616d65","contentHash":"sha256:2a66e84e42ceec665c34f0ac73f5925ec8f6a7e4aa0d7c47c47293802809e7ee","size":72,"mtime":1794653254608.0547,"source":"standin"}},"notEnabled":false,"answer":"something","owner":{"entityId":"org-standin","instanceId":"inst-standin"},"layers":[{"scope":"organization","displayName":"Stand-in org","assertions":{"steering":"locked","skill":"locked","agent":"locked"}}]}`;

const homes: string[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});
function home(): string {
  const h = mkdtempSync(path.join(tmpdir(), "kiro-cloud-"));
  homes.push(h);
  return h;
}
function log(h: string, lines: string[], dir = "20261114T104407600-754"): string {
  const d = path.join(h, ".kiro", "logs", dir);
  mkdirSync(d, { recursive: true });
  writeFileSync(path.join(d, "kiro.log"), lines.map((l) => `${l}\n`).join(""));
  return path.join(d, "kiro.log");
}

describe("the engine's pull of a seat's cloud config (AFK-7095)", () => {
  it("is settled once the engine logs the pull's outcome, or the manifest fetched with no request id", () => {
    for (const [kind, lines] of Object.entries(LOGS)) {
      const h = home();
      expect(cloudPull(h, 0), kind).toBe("pending");
      log(h, lines.slice(0, 1));
      expect(cloudPull(h, 0), `${kind} before its fetch`).toBe("pending");
      log(h, lines);
      expect(cloudPull(h, 0), kind).toBe("settled");
    }
    // A manifest fetched with a request id is a cloud config whose contents are still coming.
    const h = home();
    log(h, LOGS.synced.slice(0, 2));
    expect(cloudPull(h, 0)).toBe("pending");
  });

  it("says the last pull failed where it ended fetchFailed, with what the engine logged of why (AFK-10541)", () => {
    const h = home();
    expect(cloudPullFailed(h, 0)).toBeNull();
    log(h, LOGS.refused);
    expect(cloudPullFailed(h, 0)).toBe("authRejected, HTTP 403");
    for (const kind of ["off", "synced"] as const) {
      const ok = home();
      log(ok, LOGS[kind]);
      expect(cloudPullFailed(ok, 0), kind).toBeNull();
      // A pull that worked after one that failed clears it.
      const healed = home();
      log(healed, [...LOGS.refused, ...LOGS[kind]]);
      expect(cloudPullFailed(healed, 0), `${kind} after a failure`).toBeNull();
      const again = home();
      log(again, [...LOGS[kind], ...LOGS.refused]);
      expect(cloudPullFailed(again, 0), `a failure after ${kind}`).toBe("authRejected, HTTP 403");
    }
    // A failure with nothing said of why still counts.
    const bare = home();
    log(bare, [String.raw`{"timestamp":"2026-11-14T10:44:25.567Z","level":"info","message":"cloudConfig.resolved.pull.fetchFailed"}`]);
    expect(cloudPullFailed(bare, 0)).toBe("no answer");
    // An earlier kiro-cli's failure in the home isn't this start's.
    const old = home();
    utimesSync(log(old, LOGS.refused), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(cloudPullFailed(old, Date.now() - 5_000)).toBeNull();
  });

  it("says the last pull failed where it ended any way but synced, healed or cloud config off (AFK-10708)", () => {
    const line = (level: string, rest: string) => String.raw`{"timestamp":"2026-11-14T10:44:25.567Z","level":"${level}","message":"cloudConfig.resolved.pull.${rest}"}`;
    const ended: [string, string, string][] = [
      ["a manifest the engine refused", line("warn", String.raw`manifestRefused {\"reason\":\"noLayers\"}`), "manifestRefused: noLayers"],
      ["a cache it couldn't write", line("warn", String.raw`writeFailed {\"errorType\":\"ENOTDIR\",\"message\":\"ENOTDIR: not a directory\"}`), "writeFailed: ENOTDIR"],
      ["files it couldn't get", line("info", String.raw`incomplete {\"missing\":2}`), "incomplete"],
      ["an outcome afk hasn't seen", line("info", "somethingNew"), "somethingNew"],
    ];
    for (const [what, failed, why] of ended) {
      const h = home();
      log(h, [LOGS.synced[0], LOGS.synced[1], failed]);
      expect(cloudPullFailed(h, 0), what).toBe(why);
      // A pull that read it afterwards clears it, as one healing the cache does.
      const healed = home();
      log(healed, [failed, line("info", String.raw`healed {\"restored\":1}`)]);
      expect(cloudPullFailed(healed, 0), `${what}, then healed`).toBeNull();
    }
    // No pull ended yet is no failure: the wait for the pull to settle stops a session that never does.
    const begun = home();
    log(begun, LOGS.synced.slice(0, 1));
    expect(cloudPullFailed(begun, 0)).toBeNull();
  });

  it("reads only the logs of this start, not one an earlier kiro-cli left in the home", () => {
    const h = home();
    const old = log(h, LOGS.off, "20261114T090000000-12");
    utimesSync(old, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(cloudPull(h, Date.now() - 5_000)).toBe("pending");
  });
});

describe("the engine's cache of the manifest (AFK-7095)", () => {
  const cache = (h: string) => cloudCacheDir(h);
  it("reads nothing cached where there is no cache, as on a seat with cloud config off or a failed pull in a fresh home", () => {
    const h = home();
    expect(readCloudCache(h)).toEqual({ kind: "none" });
    mkdirSync(cache(h), { recursive: true });
    expect(readCloudCache(h)).toEqual({ kind: "none" });
    // The lock its sync holds while it writes is no layer: kiro-cli 3.2.1 leaves `.sync.lock.lock` there mid-pull.
    mkdirSync(path.join(cache(h), ".sync.lock.lock"));
    expect(readCloudCache(h)).toEqual({ kind: "none" });
  });

  it("reads the org's lock on steering and skills, and no other kind as afk's", () => {
    const h = home();
    mkdirSync(path.join(cache(h), "organization", "steering"), { recursive: true });
    writeFileSync(path.join(cache(h), "state.json"), LOCKED_STATE);
    expect(readCloudCache(h)).toEqual({ kind: "read", locked: ["steering", "skill"], layers: ["Stand-in org"] });
    writeFileSync(path.join(cache(h), "state.json"), JSON.stringify({ layers: [{ scope: "organization", assertions: { agent: "locked", steering: "append" } }] }));
    expect(readCloudCache(h)).toEqual({ kind: "read", locked: [], layers: [] });
    // A manifest's own composeRules, as Kiro writes them, read the same.
    writeFileSync(path.join(cache(h), "state.json"), JSON.stringify({ layers: [{ scope: "organization", composeRules: { STEERING: "LOCKED" } }] }));
    expect(readCloudCache(h)).toMatchObject({ locked: ["steering"] });
  });

  it("can't read a cache whose state.json is missing beside a layer, or doesn't parse", () => {
    const h = home();
    mkdirSync(path.join(cache(h), "organization", "steering"), { recursive: true });
    expect(readCloudCache(h)).toEqual({ kind: "unreadable", why: "its cache holds organization with no state.json beside them" });
    writeFileSync(path.join(cache(h), "state.json"), "{");
    expect(readCloudCache(h)).toMatchObject({ kind: "unreadable", why: expect.stringMatching(/^its state\.json doesn't parse/) });
    writeFileSync(path.join(cache(h), "state.json"), JSON.stringify({ layers: "all" }));
    expect(readCloudCache(h)).toEqual({ kind: "unreadable", why: "its state.json has no list of layers" });
  });
});

describe("a cloud file that brings MCP servers (AFK-7095)", () => {
  const put = (h: string, rel: string, text: string) => {
    const f = path.join(cloudCacheDir(h), rel);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, text);
  };
  it("reads the servers a cloud agent declares, by its own name or its file's", () => {
    const h = home();
    put(h, "organization/agents/org-agent.md", "---\nname: org-agent\nmcpServers:\n  orgsrv:\n    command: sh\n  other:\n    url: https://x\n---\nbody\n");
    put(h, "organization/agents/renamed.md", "---\nname: helper\nmcpServers: { a: { command: sh } }\n---\n");
    put(h, "organization/agents/plain.md", "---\ndescription: nothing\nmcpServers: {}\ntools: [\"*\"]\n---\n");
    put(h, "user/agents/js.json", JSON.stringify({ name: "json-agent", mcpServers: { s: { command: "x" } } }));
    expect(cloudAgentServers(h, "org-agent")).toEqual(["orgsrv", "other"]);
    expect(cloudAgentServers(h, "helper")).toEqual(["{ a: { command: sh } }"]);
    expect(cloudAgentServers(h, "renamed")).toBeNull();
    expect(cloudAgentServers(h, "plain")).toEqual([]);
    expect(cloudAgentServers(h, "json-agent")).toEqual(["s"]);
    expect(cloudAgentServers(h, "context-gatherer")).toBeNull();
  });

  it("reads the servers a cached power names", () => {
    const h = home();
    put(h, "organization/powers/installed/org-power/mcp.json", JSON.stringify({ mcpServers: { orgsrv: { command: "sh" } } }));
    put(h, "organization/powers/installed/broken/mcp.json", "{");
    expect(cloudPowerServers(h, "org-power")).toEqual(["orgsrv"]);
    expect(cloudPowerServers(h, "broken")).toEqual(["(unreadable)"]);
    expect(cloudPowerServers(h, "none")).toBeNull();
  });
});

describe("a lock's line (AFK-7095)", () => {
  it("names the account, the lock and who can lift it, and the engine's error carries the kinds to the server", () => {
    expect(lockLine("Studio seat", ["steering"])).toBe(
      "Studio seat's Kiro organization locks steering in Kiro's cloud config, so afk can't give this session its briefing, and stopped it. " +
        "An admin of that organization can unlock steering in Kiro's cloud config; afk tries the account again after an hour.",
    );
    expect(lockLine(null, ["steering", "skill"])).toMatch(/^This seat's Kiro organization locks steering and skills .* its briefing and its skills/);
    expect(lockOf(lockError(["skill"]))).toEqual(["skill"]);
    expect(lockOf(lockError(["steering", "skill"]))).toEqual(["steering", "skill"]);
    expect(lockOf("kiro-cli exited (1)")).toBeNull();
  });
});

describe("a stop where afk couldn't see the cloud config (AFK-10730)", () => {
  it("names the account where known, and the engine's error carries its cause to the server", () => {
    expect(unreadLine("Studio seat", { kind: "pull", why: "authRejected, HTTP 503" })).toBe(
      "kiro-cli couldn't read Studio seat's cloud config from Kiro (authRejected, HTTP 503), and nothing of it is cached, so afk can't tell whether Studio seat's organization locks afk's briefing or skills, and stopped the session. afk tries the account again after an hour.",
    );
    expect(unreadLine(null, { kind: "unsettled", seconds: 60 })).toMatch(/^kiro-cli didn't finish reading this seat's cloud config within 60 s, so afk can't tell whether the seat's organization locks/);
    for (const unread of [{ kind: "pull", why: "no answer" }, { kind: "cache", why: "its state.json doesn't parse (Unexpected token ] in JSON)" }, { kind: "unsettled", seconds: 1 }] as const) {
      const error = unreadError(unread);
      expect(error.startsWith(unreadLine(null, unread))).toBe(true);
      expect(unreadOf(error)).toEqual(unread);
      expect(lockOf(error)).toBeNull();
    }
    expect(unreadOf(lockError(["steering"]))).toBeNull();
    expect(unreadOf("kiro-cli exited (1)")).toBeNull();
  });
});
