import { describe, expect, it } from "vitest";
import { type AlertSourceRow } from "@/lib/store/alert-poll";
import { listAlertGroupStates, listAlertSources, markAlertGroupWoken, recordAlertReading, upsertAlertSource } from "@/lib/store/bound/alert-poll";
import { listPlaceProbes, notePlaceProbes } from "@/lib/store/bound/place-readings";
import { createProduct, listProducts, setProductRole } from "@/lib/store/bound/products";
import type { OpsSchedule } from "./ops-schedule-types";
import { parseOpsSchedule } from "./ops-schedule";
import { sweepAlertPoll, type AlertPollWorld } from "./alert-poll-sweep";
import { PLACE_DOWN_RUN, placeDownReadings, placeGroupKey, probeLinesOf, probedServingPlaces, watchedBy, watchedPlaces } from "./watched-places";
import type { PlaceProbeRow } from "./store/place-readings";
import { NO_CHECKS_GROUP_KEY } from "./alert-collectors/uptimerobot";

function schedule(over: Partial<OpsSchedule> = {}): OpsSchedule {
  return {
    soakMs: null, soaks: [], watchMs: null, windows: [], expiryLeadDays: null, rehearsalMs: null, stgHealth: null, prodHealth: null,
    prodActions: [], deliveries: [], probes: [], rollbacks: [], serves: [], servesNone: false, ...over,
  };
}

const row = (over: Partial<PlaceProbeRow>): PlaceProbeRow => ({
  target: "prd", url: "https://x.example.com/", status: "200", ms: 10, at: "2026-11-03T10:00:00.000Z", failures: 0, failingSince: null, ...over,
});

describe("the probed serving places (AFK-2877)", () => {
  it("probes prd through prod_health only where the policy serves prd and probes it no other way", () => {
    const health = schedule({ prodHealth: "https://x.example.com/health", serves: ["prd"] });
    expect(probeLinesOf(health)).toEqual([{ target: "prd", url: "https://x.example.com/health" }]);
    expect(probeLinesOf({ ...health, serves: [] })).toEqual([]);
    expect(probeLinesOf({ ...health, probes: [{ target: "prd", url: "https://x.example.com/" }] })).toEqual([{ target: "prd", url: "https://x.example.com/" }]);
    expect(probedServingPlaces(schedule({ probes: [{ target: "stg", url: "https://s/" }], serves: ["prd"] }))).toEqual([]);
  });

  it(`reads a place down once a URL has failed ${PLACE_DOWN_RUN} minutes in a row, and gives no group before its first reading`, () => {
    const s = schedule({ probes: [{ target: "prd", url: "https://x.example.com/" }, { target: "prd", url: "https://x.example.com/b" }], serves: ["prd"] });
    expect(placeDownReadings(s, [])).toBeNull();
    const two = placeDownReadings(s, [row({ status: "503", failures: PLACE_DOWN_RUN - 1, failingSince: "2026-11-03T09:58:00.000Z" })])!;
    expect(two.map((r) => [r.groupKey, r.bad, r.label])).toEqual([[placeGroupKey("prd"), false, "prd: up"]]);
    const three = placeDownReadings(s, [row({}), row({ url: "https://x.example.com/b", status: "timeout", failures: PLACE_DOWN_RUN })])!;
    expect(three.map((r) => [r.bad, r.label])).toEqual([[true, "prd: down"]]);
  });

  it("reads prd down from its probes where the block's deliver lines serve nobody (AFK-9224)", () => {
    const parsed = parseOpsSchedule("```ops-schedule\nprod_health: https://x.example.com/health\nprobe: prd GET https://x.example.com/ 200\ndeliver: acme-config by ops_manager, ask-destructive\nserves: prd\n```")!;
    expect(parsed.errors).toEqual([]);
    expect(probedServingPlaces(parsed.schedule)).toEqual(["prd"]);
    const down = placeDownReadings(parsed.schedule, [row({ url: "GET https://x.example.com/ 200", status: "503", failures: PLACE_DOWN_RUN })])!;
    expect(down.map((r) => [r.groupKey, r.bad])).toEqual([[placeGroupKey("prd"), true]]);
  });

  it("says why there are no places, ties sources to their place, lists every other source apart, and leaves place_down out", () => {
    const sources = [
      { id: 1, kind: "grafana", label: "Rules", place: "prd", enabled: true, baseUrl: null },
      { id: 2, kind: "uptimerobot", label: "Site", place: null, enabled: false, baseUrl: null },
      { id: 3, kind: "healthchecks", label: "Old", place: "gone", enabled: true, baseUrl: null },
      { id: 4, kind: "cell_disk", label: "Cells' Zot disks", place: null, enabled: true, baseUrl: null },
      { id: 5, kind: "place_down", label: "afk's probe", place: null, enabled: true, baseUrl: null },
    ] as AlertSourceRow[];
    const groups = [
      // An old group the last read no longer returned stays out of the count.
      { sourceId: 1, groupKey: "f/gone", state: "bad", lastReadAt: "2026-11-03T09:00:00.000Z" },
      { sourceId: 1, groupKey: "f/a", state: "bad", lastReadAt: "2026-11-03T09:59:58.000Z" },
      { sourceId: 1, groupKey: "f/b", state: "ok", lastReadAt: "2026-11-03T09:59:59.000Z" },
      { sourceId: 1, groupKey: "__collector__", state: "ok", lastReadAt: "2026-11-03T10:00:00.000Z" },
      { sourceId: 4, groupKey: "__collector__", state: "ok", lastReadAt: "2026-11-03T10:00:00.000Z" },
    ] as Parameters<typeof watchedPlaces>[0]["groups"];
    const s = schedule({ serves: ["prd", "board"], probes: [{ target: "prd", url: "https://x.example.com/" }] });
    const read = watchedPlaces({ accepted: true, schedule: s, sources, groups, probes: [row({})], cardVars: new Set(["GRAFANA_API_TOKEN"]) });
    expect(read.policy).toBe("accepted");
    expect(read.places.map((p) => [p.label, p.probe?.map((u) => u.url) ?? null, p.sources.map((x) => [x.label, x.needs, x.reachable, x.failing, x.returned])])).toEqual([
      ["prd", ["https://x.example.com/"], [["Rules", ["GRAFANA_URL"], true, 1, 2]]],
      ["this board", null, []],
    ]);
    expect(read.unplaced.map((x) => [x.kind, x.label, x.needs, x.returned])).toEqual([
      ["uptimerobot", "Site", ["UPTIMEROBOT_API_KEY"], 0],
      ["healthchecks", "Old", ["HEALTHCHECKS_API_KEY"], 0],
      ["cell_disk", "Cells' Zot disks", [], 0],
    ]);
    const none = new Set<string>();
    expect(watchedPlaces({ accepted: false, schedule: s, sources, groups, probes: [], cardVars: none })).toMatchObject({ policy: "unaccepted", places: [] });
    expect(watchedPlaces({ accepted: true, schedule: schedule({ servesNone: true }), sources: [], groups: [], probes: [], cardVars: none }).policy).toBe("serves_none");
    expect(watchedPlaces({ accepted: true, schedule: schedule(), sources: [], groups: [], probes: [], cardVars: none }).policy).toBe("none_named");
  });
});

describe("an UptimeRobot source's word on whether anything checks its place (AFK-9062)", () => {
  const sources = [{ id: 1, kind: "uptimerobot", label: "Hub checks", place: "prd", enabled: true, baseUrl: null }] as AlertSourceRow[];
  const read = (noChecks: "ok" | "bad", checks: Parameters<typeof watchedPlaces>[0]["groups"]) =>
    watchedPlaces({
      accepted: true,
      schedule: schedule({ serves: ["prd"] }),
      sources,
      groups: [
        ...checks,
        { sourceId: 1, groupKey: NO_CHECKS_GROUP_KEY, state: noChecks, lastReadAt: "2026-11-03T09:59:59.000Z" },
        { sourceId: 1, groupKey: "__collector__", state: "ok", lastReadAt: "2026-11-03T10:00:00.000Z" },
      ] as Parameters<typeof watchedPlaces>[0]["groups"],
      probes: [],
      cardVars: new Set(["UPTIMEROBOT_API_KEY"]),
    }).places[0].sources.map((x) => [x.failing, x.returned]);

  it("counts only the checks while something checks the place, and the word itself as failing once nothing does", () => {
    const paused = [{ sourceId: 1, groupKey: "4", state: "bad", lastReadAt: "2026-11-03T09:59:58.000Z" }] as Parameters<typeof watchedPlaces>[0]["groups"];
    expect(read("ok", paused)).toEqual([[1, 1]]);
    expect(read("bad", [])).toEqual([[1, 1]]);
  });
});

describe("place_down through the alert poll (AFK-2877)", () => {
  it("wakes the ops manager once a run has held past the poll's persistence, not again while it stands, and again on recovery", async () => {
    const product = await createProduct(`Down ${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "ops_manager", true);
    const s = schedule({ probes: [{ target: "prd", url: "https://x.example.com/" }], serves: ["prd"] });
    const source = await upsertAlertSource({ productId: product.id, kind: "place_down", label: "afk's probe" });
    const woken: string[] = [];
    const w: AlertPollWorld = {
      listActiveProducts: async () => (await listProducts("active")).filter((p) => p.id === product.id),
      listAlertSources,
      listAlertGroupStates,
      recordAlertReading,
      markAlertGroupWoken,
      collect: async (src) => (src.id === source.id ? placeDownReadings(s, await listPlaceProbes(product.id)) : null),
      // No ops manager is live, so every word the poll has is a wake.
      tell: async (productId, say, settled) => {
        if (!(await say(null))) {
          await settled({ dropped: true });
          return { dropped: true };
        }
        woken.push(productId);
        await settled({ woke: "s" });
        return { woke: "s" };
      },
    };
    let minute = 0;
    const at = () => new Date(Date.UTC(2026, 10, 3, 10, minute));
    const probe = async (status: string, minutes: number) => {
      for (let i = 0; i < minutes; i++, minute++) {
        await notePlaceProbes(product.id, [{ target: "prd", url: "https://x.example.com/", status, ms: 10, failed: status !== "200" }], at().toISOString());
      }
    };
    const place = async () => (await listAlertGroupStates(product.id)).find((g) => g.groupKey === placeGroupKey("prd"))!;

    await probe("503", PLACE_DOWN_RUN);
    await sweepAlertPoll(at(), w);
    expect((await place()).state).toBe("bad");
    expect(woken).toEqual([]);

    await probe("503", 5);
    await sweepAlertPoll(at(), w);
    expect(woken).toEqual([product.id]);

    await probe("timeout", 5);
    await sweepAlertPoll(at(), w);
    expect(woken).toEqual([product.id]);

    await probe("200", 1);
    await sweepAlertPoll(at(), w);
    expect((await place()).state).toBe("ok");
    expect(woken).toEqual([product.id, product.id]);
  });
});

describe("what watches a delivery's target, as its card names it (AFK-2879)", () => {
  const source = (over: Partial<AlertSourceRow>) => ({ kind: "grafana" as const, label: "Checkout rules", enabled: true, place: "prd", ...over });
  it("is null where the policy doesn't serve the target, empty where nothing watches, and the probe's URLs then switched-on sources otherwise", () => {
    expect(watchedBy(null, "prd", [])).toBeNull();
    expect(watchedBy(schedule({ serves: ["stg"] }), "prd", [source({})])).toBeNull();
    expect(watchedBy(schedule({ serves: ["prd"] }), "prd", [source({ place: "stg" }), source({ enabled: false }), source({ kind: "place_down", label: "afk's probe" })])).toEqual([]);
    const s = schedule({ serves: ["prd"], probes: [{ target: "prd", url: "https://x.example.com/health" }] });
    expect(watchedBy(s, "prd", [source({}), source({ kind: "healthchecks", label: "Nightly" })])).toEqual(["afk's probe · x.example.com/health", "Grafana · Checkout rules", "Healthchecks.io · Nightly"]);
  });
});
