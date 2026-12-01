import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The root helper's allow (AFK-9890), with pfctl stubbed: no count of afk's
 * own refuses a list, pf's table and the port range bound it, and duplicates
 * fold before the anchor is written.
 */

const loads: { args: string[]; rules: string }[] = [];
let pfRefuses = "";

vi.mock("node:child_process", async (actual) => ({
  ...(await actual<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], _opts: unknown, cb: (err: unknown, stdout: string, stderr: string) => void) => ({
    stdin: {
      end(rules: string) {
        if (file === "/sbin/pfctl") loads.push({ args, rules });
        queueMicrotask(() => (pfRefuses ? cb(Object.assign(new Error("exit 1"), { code: 1 }), "", pfRefuses) : cb(null, "", "")));
      },
    },
  }),
}));

// The helper reads where its ledger is as it loads, so it is imported once that is set.
const dir = mkdtempSync(path.join(tmpdir(), "afk-helper-allow-"));
process.env.AFK_MAC_HELPER_STATE = dir;
const { answer } = await import("./helper.mts");

const NAME = "afk-lease-600";
const hosts = (n: number) => Array.from({ length: n }, (_, i) => `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`);
const ports = (n: number, from: number) => Array.from({ length: n }, (_, i) => from + i);

beforeEach(() => {
  loads.length = 0;
  pfRefuses = "";
  writeFileSync(path.join(dir, "ledger.json"), JSON.stringify({ next: 601, users: { [NAME]: { uid: 600, createdAt: "2026-10-24T00:00:00.000Z" } } }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("allowing a lease user", () => {
  it("takes 65 hosts and 17 of each port, past the figures it once refused, with duplicates folded", async () => {
    const req = { verb: "allow" as const, name: NAME, hosts: [...hosts(65), "10.0.0.1"], loopbackPorts: [...ports(17, 50_000), 50_000], listenPorts: [...ports(17, 52_000), 52_016] };
    expect(await answer(req)).toEqual({ allowed: 65, loopbackPorts: 17, listenPorts: 17 });
    expect(loads).toHaveLength(1);
    expect(loads[0].args).toEqual(["-a", `com.apple/${NAME}`, "-f", "-"]);
    const { rules } = loads[0];
    expect(rules).toContain(`table <allow> persist { ${hosts(65).join(" ")} }`);
    expect(rules).toContain(`port { ${ports(17, 50_000).join(" ")} } user 600`);
    expect(rules).toContain(`port { ${ports(17, 52_000).join(" ")} } user 600`);
  });

  it("refuses in pfctl's words where pf refuses the table, so the agent hears why", async () => {
    pfRefuses = "pfctl: Cannot allocate memory.";
    await expect(answer({ verb: "allow", name: NAME, hosts: hosts(300), loopbackPorts: [] })).rejects.toThrow("pfctl -a: pfctl: Cannot allocate memory.");
  });

  it("still refuses what is not a list, an address or a port above 1023", async () => {
    await expect(answer({ verb: "allow", name: NAME, hosts: "10.0.0.1" as unknown as string[], loopbackPorts: [] })).rejects.toThrow("allow takes a list of hosts");
    await expect(answer({ verb: "allow", name: NAME, hosts: [], loopbackPorts: [80] })).rejects.toThrow("80 is not a port above 1023");
    await expect(answer({ verb: "allow", name: NAME, hosts: ["printer.local"], loopbackPorts: [] })).rejects.toThrow("printer.local is not an address");
    expect(loads).toEqual([]);
  });
});
