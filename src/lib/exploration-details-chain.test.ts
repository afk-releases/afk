import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * How many reads in turn the details pane's look waits through (AFK-6307,
 * the Verification standard's rule 2.18): every read it makes answers a
 * second after it is asked, so the seconds a look takes are the links of
 * its longest chain. Main's read its parts in turn, twelve links; a read
 * that needs only the session starts at once, so three remain: the owners'
 * sessions then their todos, and an epic's progress after the epics.
 */
const later = <T>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 1000));

vi.mock("@/lib/store/bound/docs", async (importOriginal) => ({ ...(await importOriginal<object>()), docsTouchedBy: () => later([]) }));
vi.mock("@/lib/store/bound/designs", async (importOriginal) => ({ ...(await importOriginal<object>()), designsDrawnBy: () => later([]) }));
vi.mock("@/lib/store/bound/clients", async (importOriginal) => ({ ...(await importOriginal<object>()), listClients: () => later([]) }));
vi.mock("@/lib/store/bound/epics", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  epicsCreatedBy: (ids: string[]) => later({ [ids[0]]: [] }),
  epicsByIds: () => later(new Map()),
}));
vi.mock("@/lib/store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listProductNames: () => later([]),
  productsCreatedBy: (ids: string[]) => later({ [ids[0]]: [] }),
  todosByIds: () => later(new Map()),
  todosFiledBy: (ids: string[]) => later({ [ids[0]]: [] }),
  epicMemberCounts: () => later({}),
}));
vi.mock("@/lib/store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sessionsByIds: () => later(new Map()),
  sessionCellSized: () => later(null),
}));
vi.mock("@/lib/todo-maps", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  yieldRowsFor: () => later([]),
  epicSummariesFor: () => later([]),
}));
vi.mock("@/lib/spend-figure", async (importOriginal) => ({ ...(await importOriginal<object>()), spendFigure: () => later(null) }));
vi.mock("@/lib/design-cards", async (importOriginal) => ({ ...(await importOriginal<object>()), designCardsOf: () => later([]) }));

afterEach(() => {
  vi.useRealTimers();
});

describe("explorationDetailsFor's longest chain", () => {
  it("waits through three reads in turn, not twelve", async () => {
    const { explorationDetailsFor } = await import("@/lib/exploration-details");
    vi.useFakeTimers();
    let done = false;
    const look = explorationDetailsFor("session-1").then(() => {
      done = true;
    });
    let links = 0;
    while (!done && links < 20) {
      await vi.advanceTimersByTimeAsync(1000);
      links++;
    }
    await look;
    expect(links).toBe(3);
  });
});
