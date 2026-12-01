/**
 * What the split files of the cells' sessions suite share (AFK-9566). Importing
 * this mocks `./ask`, the cells and products bindings and `./joining`, stubs
 * `AFK_PRODUCT_SESSION_SIZES`, and loads the modules under test after both,
 * so a test file imports it before any other module of afk's: vitest hoists
 * each `vi.mock` here within this file alone, and keeps the test file's own
 * import order.
 */
import { vi } from "vitest";

/**
 * Sessions in cells (AFK-639), off-cluster: what each job is sized at, how a
 * cell places them, how a boot is moved into a pod, and what a
 * ticket is traded for. The agent's side is `cell-agent/agent.test.ts`.
 */
vi.mock("./ask", () => ({ askCell: vi.fn() }));
// The clients a cell serves and their products, for its warm orders.
vi.mock("../store/bound/cells", async (orig) => ({
  ...(await orig<typeof import("../store/bound/cells")>()),
  clientsOfCell: vi.fn(async () => [{ id: "client" }]),
  personStartsInCell: vi.fn(async () => [{ clientId: "client", productSlug: null, starts: 1 }]),
}));
vi.mock("../store/bound/products", async (orig) => ({
  ...(await orig<typeof import("../store/bound/products")>()),
  listProducts: vi.fn(async () => []),
}));
vi.mock("./joining", () => ({
  cellInPool: async (token: string) => (token === "afkcell.c1" ? "c1" : token === "afkcell.c2" ? "c2" : null),
}));

// An installation's own sizes (AFK-1051), read once as the module loads.
vi.stubEnv(
  "AFK_PRODUCT_SESSION_SIZES",
  JSON.stringify({
    "acme-shop": {
      do: { cpuRequestMillis: 500, cpuLimitMillis: 4000, memoryBytes: 12 * 1024 ** 3 },
      conversation: { cpuRequestMillis: 100, cpuLimitMillis: 1000, memoryBytes: 3 * 1024 ** 3 },
    },
    "split-shop": {
      conversation: { cpuRequestMillis: 100, cpuLimitMillis: 2000, memoryBytes: 1.5 * 1024 ** 3, memoryLimitBytes: 4.5 * 1024 ** 3 },
    },
  }),
);
export const sessions = await import("./sessions");
export const dbModule = { ...(await import("../store/bound/cells")) };
export const podBootModule = await import("./pod-boot");
export const sessionState = await import("./session-state");
export const { POD_STUCK_MS } = sessionState;
export const { sessionSecretsDir } = await import("../session-secrets");
export const { admit, byPersonUse, podRefusal, cellPools, forStart, cellUse, neverHeld, parseProductSizes, placeByNode, podResources, reportSessions, released, sizeFor, SESSION_SIZES, unbound, UNBOUND_HOLD_MS, warmHeld, warmOrders, warmPlan, warmPlanByNode, warmPoolFor, warmPoolSize, warmReady } = sessions;
export const { relocate, secretFiles } = podBootModule;

export const GiB = 1024 ** 3;
export const budget = { memoryBytes: 9 * GiB, reserveBytes: 1.5 * GiB };
