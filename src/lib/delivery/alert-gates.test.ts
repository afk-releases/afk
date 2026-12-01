import { describe, expect, it } from "vitest";
import { alertsItem, cellStartReadings, namesGroup, noEvalItem, NO_EVAL_MS } from "./alert-gates";

const at = new Date("2026-11-23T16:00:00.000Z");
const group = (groupKey: string, label: string, bad = false, firstBadAt: string | null = null) => ({ groupKey, label, state: bad ? ("bad" as const) : ("ok" as const), firstBadAt });

describe("the alerts gate (AFK-9442)", () => {
  it("names a group by its key or by a prefix ending *", () => {
    expect(namesGroup(["hub-server:node-disk"], "hub-server:node-disk")).toBe(true);
    expect(namesGroup(["hub-server:node-disk"], "hub-server:node-disk-2")).toBe(false);
    expect(namesGroup(["cell-disk:*"], "cell-disk:1eb83588")).toBe(true);
    expect(namesGroup(["cell-disk:*"], "buildkit-disk:1eb83588")).toBe(false);
  });

  it("is met while no group it names reads bad, with a line for each", () => {
    const e = alertsItem("alerts", ["hub-server:node-disk", "cell-disk:*"], [
      group("hub-server:node-disk", "The hub's node disk 74% full"),
      group("cell-disk:a", "Dev Squad's cell's Zot disk 30% full"),
      group("gateway-behind:a", "Dev Squad's cell's gateway has applied its orders", true, "2026-11-23T15:00:00.000Z"),
    ]);
    expect(e).toMatchObject({ key: "alerts", met: true, overridable: true, label: "none of 2 alert groups reads bad" });
    expect(e.detail).toEqual(["The hub's node disk 74% full: ok", "Dev Squad's cell's Zot disk 30% full: ok"]);
  });

  it("holds while one reads bad, naming the alert and since when, and an override may lift it", () => {
    const e = alertsItem("alerts", ["hub-server:node-disk", "cell-disk:*"], [group("hub-server:node-disk", "The hub's node disk 87% full", true, "2026-11-23T15:42:10.000Z"), group("cell-disk:a", "Dev Squad's cell's Zot disk 30% full")]);
    expect(e).toMatchObject({ met: false, overridable: true, label: "The hub's node disk 87% full reads bad since 2026-11-23 15:42 UTC" });
    expect(e.detail).toEqual(["The hub's node disk 87% full: bad since 2026-11-23 15:42 UTC", "Dev Squad's cell's Zot disk 30% full: ok"]);
  });

  it("counts several bad groups, the first gone bad first", () => {
    const e = alertsItem("alerts", ["cell-disk:*"], [group("cell-disk:b", "B's Zot disk 91% full", true, "2026-11-23T15:50:00.000Z"), group("cell-disk:a", "A's Zot disk 85% full", true, "2026-11-23T15:10:00.000Z")]);
    expect(e).toMatchObject({ met: false, label: "2 of 2 alert groups read bad" });
    expect(e.detail?.[0]).toBe("A's Zot disk 85% full: bad since 2026-11-23 15:10 UTC");
  });

  it("holds on a key named exactly that has no reading yet, and passes a prefix that matches nothing", () => {
    expect(alertsItem("alerts", ["hub-server:node-disk"], [])).toMatchObject({ met: false, label: "no reading yet of hub-server:node-disk", detail: ["hub-server:node-disk: no reading yet"] });
    expect(alertsItem("alerts", ["gateway-behind:*"], [])).toMatchObject({ met: true, label: "no alert group matches gateway-behind:*" });
  });
});

describe("the cell-start watch as alert groups (AFK-9442)", () => {
  const cells = [{ id: "c1", name: "Acme's cell", clientIds: ["acme"] }, { id: "c2", name: "Globex's cell", clientIds: ["globex"] }];

  it("reads a cell that starts sessions as ok, so a key naming it exactly meets the gate", () => {
    const groups = cellStartReadings("acme", cells, []);
    expect(groups).toEqual([{ groupKey: "cell-start:c1", label: "Acme's cell is starting sessions", state: "ok", firstBadAt: null }]);
    expect(alertsItem("alerts", ["cell-start:c1"], groups)).toMatchObject({ met: true, label: "none of 1 alert group reads bad", detail: ["Acme's cell is starting sessions: ok"] });
  });

  it("reads the same cell bad while its alert is up, labelled with the alert's title", () => {
    const groups = cellStartReadings("acme", cells, [{ id: "c1", title: "Acme's cell isn't starting sessions", at: "2026-11-23T15:30:00.000Z" }]);
    expect(alertsItem("alerts", ["cell-start:c1"], groups)).toMatchObject({ met: false, label: "Acme's cell isn't starting sessions reads bad since 2026-11-23 15:30 UTC" });
  });

  // AFK-9656: a cell's name often names its client, and the gate's lines show on the product's Releases.
  it("reads no row for a cell that doesn't serve the product's client, bad or ok", () => {
    const groups = cellStartReadings("acme", cells, [{ id: "c2", title: "Globex's cell isn't starting sessions", at: "2026-11-23T15:30:00.000Z" }]);
    expect(groups).toEqual([{ groupKey: "cell-start:c1", label: "Acme's cell is starting sessions", state: "ok", firstBadAt: null }]);
    const e = alertsItem("alerts", ["cell-start:*"], groups);
    expect(e).toMatchObject({ met: true, label: "none of 1 alert group reads bad", detail: ["Acme's cell is starting sessions: ok"] });
    expect(JSON.stringify(e)).not.toContain("Globex");
    // A key naming the other cell exactly has no reading, and holds, as any unread key does.
    expect(alertsItem("alerts", ["cell-start:c2"], groups)).toMatchObject({ met: false, label: "no reading yet of cell-start:c2" });
  });

  it("reads no cell-start row for a product whose client no cell serves", () => {
    expect(cellStartReadings("initech", cells, [{ id: "c1", title: "Acme's cell isn't starting sessions", at: "2026-11-23T15:30:00.000Z" }])).toEqual([]);
  });
});

describe("the no-eval gate (AFK-9442)", () => {
  const who = (id: string | null) => `${id}'s eval`;
  const ago = (ms: number) => new Date(at.getTime() - ms).toISOString();

  it("is met with no eval in the cell for 15 minutes", () => {
    const { item, clearsAt } = noEvalItem("no-eval:c1", "Dev Squad's cell", [{ sessionId: "AFK-1", lastAt: ago(NO_EVAL_MS + 1_000), running: false }], who, at);
    expect(item).toMatchObject({ key: "no-eval:c1", met: true, overridable: true, label: "no eval in Dev Squad's cell for 15m" });
    expect(clearsAt).toBeNull();
  });

  it("holds after an eval's last request until 15 minutes have passed, counting down", () => {
    const { item, clearsAt } = noEvalItem("no-eval:c1", "Dev Squad's cell", [{ sessionId: "AFK-1", lastAt: ago(4 * 60_000), running: false }], who, at);
    expect(item).toMatchObject({ met: false, label: "an eval ran in Dev Squad's cell 4m ago: 11m to go", detail: ["AFK-1's eval: last request 2026-11-23 15:56 UTC"] });
    expect(clearsAt).toBe(at.getTime() + 11 * 60_000);
  });

  it("holds while an eval runs, however long since it sent anything, and reads its session once", () => {
    const seen = [
      { sessionId: "AFK-2", lastAt: ago(40 * 60_000), running: true },
      { sessionId: "AFK-2", lastAt: ago(2 * 60_000), running: false },
    ];
    const { item, clearsAt } = noEvalItem("no-eval:c1", "Dev Squad's cell", seen, who, at);
    expect(item).toMatchObject({ met: false, label: "an eval runs in Dev Squad's cell", detail: ["AFK-2's eval: running since 2026-11-23 15:20 UTC"] });
    expect(clearsAt).toBeNull();
  });
});
