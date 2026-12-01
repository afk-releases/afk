import { describe, expect, it } from "vitest";
import { BUILDKIT_DISK_RUNBOOK, ZOT_DISK_RUNBOOK } from "./cells/registry-disk";
import { DISK_GROWTH, type GrowthKey } from "./disk-growth";
import { RUNBOOK as HOME_RUNBOOK } from "./home-disk";
import { OPENBAO_RUNBOOK, RUNBOOK as PG_RUNBOOK } from "./hub-pg-disk";

// Every runbook that tells someone to grow a disk, with the rows for the pools its disk may sit on.
const RUNBOOKS: { name: string; text: string; rows: GrowthKey[] }[] = [
  { name: "afk-pg's data", text: PG_RUNBOOK.data, rows: ["storePool"] },
  { name: "afk-pg's WAL", text: PG_RUNBOOK.wal, rows: ["storePool"] },
  { name: "OpenBao's raft disk", text: OPENBAO_RUNBOOK, rows: ["systemPool"] },
  { name: "the hub's home volume", text: HOME_RUNBOOK, rows: ["systemPool", "azureFiles"] },
  { name: "a cell's Zot", text: ZOT_DISK_RUNBOOK, rows: ["systemPool", "cinder"] },
  { name: "a cell's BuildKit", text: BUILDKIT_DISK_RUNBOOK, rows: ["buildsPool", "cinder"] },
];

const ONLINE = /\bonline\b|expands? in place|grows? in place/i;
const rows = Object.entries(DISK_GROWTH) as [GrowthKey, (typeof DISK_GROWTH)[GrowthKey]][];

describe("disk runbooks hold to the growth table (AFK-4798)", () => {
  it("says online only in a row that grows online", () => {
    for (const [key, row] of rows) expect(ONLINE.test(row.words), key).toBe(row.growth === "online");
  });

  it.each(RUNBOOKS)("$name carries each of its pools' rows whole", ({ text, rows: keys }) => {
    for (const key of keys) expect(text).toContain(DISK_GROWTH[key].words);
  });

  it.each(RUNBOOKS)("$name claims online growth nowhere but in a row's words", ({ text }) => {
    let rest = text;
    for (const [, row] of rows) rest = rest.split(row.words).join("");
    expect(rest).not.toMatch(ONLINE);
  });

  it("would catch a runbook that claims online growth for a pool needing a detach", () => {
    const old = "grow zot-data (managed-csi expands online).";
    let rest = old;
    for (const [, row] of rows) rest = rest.split(row.words).join("");
    expect(rest).toMatch(ONLINE);
  });
});
