// AFK-10224: the writes a click op on afk's own Settings may carry, the one
// call each makes, and that only the approver's browser sends it.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS_WRITES, type SettingsWrite } from "./domain/click-ops";
import { settingsRequest, settingsScope } from "./settings-call";

const ONE_OF_EACH: SettingsWrite[] = [
  { write: "key_reach", productId: "p1", credentialId: "k1", envVar: "FIXTURE_KEY", todos: ["AFK-6767"] },
  { write: "key_jobs", scope: "client", ownerId: "c1", credentialId: "k2", envVar: "FIXTURE_KEY", jobs: ["do", "ops_manager"] },
  { write: "key_removal", scope: "product", ownerId: "p1", credentialId: "k3", envVar: "FIXTURE_KEY" },
  { write: "client_cell", clientId: "c1", cellId: "cell-2" },
  { write: "account_models", accountId: "a1", modelMap: { "claude-opus-5-5": "fixture-opus" } },
  { write: "cell_resume", cellId: "cell-2" },
  { write: "session_end", sessionId: "s1" },
  { write: "job_dial", dial: "effort", job: "tech_lead", level: { kind: "product", id: "p1" }, value: "high" },
  { write: "product_pace", productId: "p3", usdPerDay: 0 },
];

describe("a Settings click op's writes (AFK-10224)", () => {
  it("are the fixed list: a key's reach, its jobs, its removal, a client's cell, an account's models, a cell's resume, ending a session, a job's dial and a product's pace", () => {
    expect([...SETTINGS_WRITES]).toEqual(["key_reach", "key_jobs", "key_removal", "client_cell", "account_models", "cell_resume", "session_end", "job_dial", "product_pace"]);
    expect(ONE_OF_EACH.map((w) => w.write)).toEqual([...SETTINGS_WRITES]);
  });

  it("each makes the one call a press on Settings makes, with that press's body", () => {
    expect(ONE_OF_EACH.map(settingsRequest)).toEqual([
      { method: "PATCH", path: "/api/products/p1/credentials/k1", body: { jobs: ["do"], todos: ["AFK-6767"] } },
      { method: "PATCH", path: "/api/clients/c1/credentials/k2", body: { jobs: ["do", "ops_manager"] } },
      { method: "DELETE", path: "/api/products/p1/credentials/k3" },
      { method: "PATCH", path: "/api/clients/c1", body: { cellId: "cell-2" } },
      { method: "PATCH", path: "/api/accounts/a1", body: { modelMap: { "claude-opus-5-5": "fixture-opus" } } },
      { method: "PATCH", path: "/api/cells/cell-2", body: { pause: null } },
      { method: "POST", path: "/api/sessions/s1/end" },
      { method: "PATCH", path: "/api/settings/models", body: { job: "tech_lead", effort: "high", product: "p1" } },
      { method: "PUT", path: "/api/products/p3/pace", body: { usdPerDay: 0 } },
    ]);
    // A key's reach set back to none keeps the jobs it has.
    expect(settingsRequest({ ...(ONE_OF_EACH[0] as Extract<SettingsWrite, { write: "key_reach" }>), todos: [] }).body).toEqual({ todos: [] });
    expect(settingsScope(ONE_OF_EACH[3], "p1")).toEqual({ kind: "client", id: "c1" });
    expect(settingsScope(ONE_OF_EACH[4], "p1")).toEqual({ kind: "all" });
    // A job's dial (AFK-12463): the Models card's press at the dial's level, a model or a clear as that press sends it.
    expect(settingsScope(ONE_OF_EACH[7], "p2")).toEqual({ kind: "product", id: "p1" });
    expect(settingsRequest({ write: "job_dial", dial: "model", job: "do", level: { kind: "all" }, value: null })).toEqual({ method: "PATCH", path: "/api/settings/models", body: { job: "do", model: null } });
    expect(settingsRequest({ write: "job_dial", dial: "model", job: "ux_manager", level: { kind: "client", id: "c1" }, value: "claude-sonnet-5-5" }).body).toEqual({ job: "ux_manager", model: "claude-sonnet-5-5", client: "c1" });
    // A pace (AFK-11306): Plan's own PUT, sent at the product it paces, whichever product filed the click op, and null to run it unpaced.
    expect(settingsScope(ONE_OF_EACH[8], "p1")).toEqual({ kind: "product", id: "p3" });
    expect(settingsRequest({ write: "product_pace", productId: "p1", usdPerDay: null }).body).toEqual({ usdPerDay: null });
  });

  it("never reach the kill switch, record retention or the SIEM sink, which stay a person's presses on Settings (decision 32)", () => {
    for (const w of ONE_OF_EACH) {
      const { path: route } = settingsRequest(w);
      expect(route).not.toMatch(/kill-switch|record-retention|retention|siem/);
    }
  });

  it("are sent only from a browser: nothing outside the components imports the call", () => {
    const root = path.join(__dirname, "..");
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) {
          if (name !== "node_modules") walk(file);
        } else if (/\.(ts|tsx|mts)$/.test(name) && /from ["'](@\/lib\/|\.\.?\/)(lib\/)?settings-call["']/.test(readFileSync(file, "utf8"))) {
          importers.push(path.relative(root, file));
        }
      }
    };
    walk(root);
    expect(importers.length).toBeGreaterThan(0);
    for (const file of importers) expect(file, file).toMatch(/^components\/|^lib\/settings-call\.test\.ts$/);
  });
});
