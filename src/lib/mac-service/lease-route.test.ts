import { expect, it, vi } from "vitest";
import { POST } from "../../app/api/macs/jobs/route";
import { createProduct } from "../store/bound/products";
import { createSession } from "../store/bound/sessions";
import { hello } from "./coordinator";
import { join } from "./joining";
import { mintJoinCode } from "./tokens";
import { MAC_ROLES } from "./types";

const caller = vi.hoisted(() => ({ session: "" }));
vi.mock("./http", async (actual) => ({ ...(await actual<typeof import("./http")>()), sessionOfRequest: async () => caller.session }));

/** A script's lease names the iOS it needs, as open_simulator's `runtime` does (AFK-15312). */
it("POST /api/macs/jobs takes a lease's runtime, and refuses one no Mac has", async () => {
  const product = await createProduct("Lease route");
  caller.session = (await createSession("product", product.id, "Explore")).id;
  const { macId } = await join(mintJoinCode().code);
  const mac = { name: "M4", model: null, memoryGb: 32, host: "127.0.0.1", local: true, agentVersion: "test", buildSlots: 1, simSlots: 1, roles: MAC_ROLES.slice(), leaseUsers: false, unready: null };
  await hello(macId, { ...mac, xcodes: [], runtimes: [{ platform: "iOS", version: "26.5" }, { platform: "iOS", version: "27.2" }], deviceTypes: ["iPhone 17"], devices: [], network: [] }, []);
  const lease = (runtime: string) => POST(new Request("http://afk/api/macs/jobs", { method: "POST", body: JSON.stringify({ kind: "simulator", deviceType: "iPhone 17", runtime }) }));

  const taken = await lease("iOS 27");
  expect(taken.status).toBe(202);
  expect(JSON.stringify(await taken.json())).toContain("Simulator · iPhone 17 · iOS 27");
  const refused = await lease("iOS 28");
  expect(refused.status).toBe(409);
  expect(JSON.stringify(await refused.json())).toContain("the iOS 28 runtime");
});
