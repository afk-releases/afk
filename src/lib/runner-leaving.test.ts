import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySync, type Exchange } from "./memory-sync";
import { leave } from "./runner-leaving";

/**
 * A server as a runner's ending meets it: a store of memory files, and a
 * token that the end clears, after which every call is refused as the
 * runner routes refuse it.
 */
function server() {
  const files = new Map<string, string>();
  let known = true;
  const calls: string[] = [];
  const exchange: Exchange = async (req) => {
    calls.push("memory");
    if (!known) throw new Error(`Rejected {"error":"not this session's runner"}`);
    for (const f of req.put) files.set(f.name, f.content);
    for (const n of req.delete) files.delete(n);
    return { files: [...files].map(([name, content]) => ({ name, content })) };
  };
  return {
    files,
    calls,
    exchange,
    report: async () => {
      calls.push(known ? "usage" : "usage refused");
    },
    end: () => {
      calls.push("end");
      known = false;
    },
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("a runner leaving (AFK-776)", () => {
  it("syncs a write no hook saw and reports its usage before its end clears its token", async () => {
    const srv = server();
    const dir = mkdtempSync(path.join(tmpdir(), "afk-runner-leaving-"));
    dirs.push(dir);
    const sync = new MemorySync(dir, srv.exchange);
    await sync.sync({ force: true });
    const logged: unknown[][] = [];

    await leave({
      // A script the session left running writes, after the last hook's sync, then is reaped.
      reap: async () => {
        writeFileSync(path.join(dir, "late.md"), "written by a background script");
        return ["node late.mjs"];
      },
      sync: () => sync.sync({ force: true }),
      report: srv.report,
      end: (reaped) => {
        expect(reaped).toEqual(["node late.mjs"]);
        srv.end();
      },
      shutting: () => false,
      log: (...args) => logged.push(args),
    });

    expect(srv.files.get("late.md")).toBe("written by a background script");
    expect(srv.calls).toEqual(["memory", "memory", "usage", "end"]);
    expect(logged).toEqual([]);
  });

  it("skips the sync when it is already shutting down, and still ends", async () => {
    const srv = server();
    let synced = false;
    await leave({
      reap: async () => [],
      sync: async () => {
        synced = true;
      },
      report: srv.report,
      end: srv.end,
      shutting: () => true,
      log: () => {},
    });
    expect(synced).toBe(false);
    expect(srv.calls).toEqual(["usage", "end"]);
  });

  it("ends even where the reap fails", async () => {
    const srv = server();
    let reaped: string[] | null = null;
    await leave({
      reap: async () => {
        throw new Error("no tree");
      },
      sync: null,
      report: srv.report,
      end: (r) => (reaped = r),
      shutting: () => false,
      log: () => {},
    });
    expect(reaped).toEqual([]);
  });
});
