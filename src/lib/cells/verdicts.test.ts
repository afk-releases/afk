import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What becomes of each Sandbox a cell reports (AFK-639), off-cluster: a
 * session's pod is kept running from its dispatch until its runner's first
 * hello, however long its images take to pull (AFK-1034).
 */

const MINUTE = 60_000;
const createdAt = new Date().toISOString();
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Each session's making, its transcript's last write and its cell starts, where a test sets them (AFK-5153).
const made = new Map<string, number>();
const transcripts = new Map<string, number>();
const starts = new Map<string, number | number[]>();
const startsOf = (id: string) => [starts.get(id) ?? []].flat();

vi.mock("../store/bound/kill-switch", () => ({ latestKillSwitchAct: async () => null }));
vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  clientsOfCell: async () => [{ id: "cl1" }],
  getCell: async () => null,
}));
vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async () => null,
}));
// Its CLI booted, but where it never did; made now, but where `made` says (AFK-5153).
const sessionOf = (id: string) => ({
  ...(id.startsWith("do-")
    ? { id, altitude: "todo", attachId: id.startsWith("do-closed") ? "t2" : "t1", job: "do", createdAt }
    : id.startsWith("role-")
      ? { id, altitude: "product", attachId: "p1", job: "ops_manager", createdAt }
      : { id, altitude: "client", attachId: "cl1", createdAt }),
  cliSessionId: id.includes("never") ? null : "0b6d8f0e-1c2a-4e5b-9a7c-3d4e5f6a7b8c",
  ...(made.has(id) ? { createdAt: new Date(made.get(id)!).toISOString() } : {}),
});
// Every store read a poll's verdicts make, by name (AFK-4375).
const reads: string[] = [];
const todoOf = (id: string) => (id === "t1" ? { id, state: "open", productId: "p1" } : id === "t2" ? { id, state: "closed", productId: "p1" } : null);
const productOf = (id: string) => (id === "p1" ? { id, clientId: "cl1", slug: "p" } : null);
const byIds = <T,>(name: string, of: (id: string) => T | null) => async (ids: string[]) => {
  reads.push(name);
  return new Map(ids.flatMap((id) => (of(id) ? [[id, of(id)!] as const] : [])));
};
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getTodo: async (id: string) => (reads.push("getTodo"), todoOf(id)),
  getProduct: async (id: string) => (reads.push("getProduct"), productOf(id)),
  todosByIds: byIds("todosByIds", todoOf),
  productsByIds: byIds("productsByIds", productOf),
  listProductRepos: async () => [],
  listProducts: async () => [],
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async (id: string) => (reads.push("getSession"), sessionOf(id)),
  sessionsByIds: byIds("sessionsByIds", sessionOf),
  lastCellStartBySession: async (ids: string[], before?: string) =>
    Object.fromEntries(
      ids.flatMap((id) => {
        const at = startsOf(id).filter((t) => !before || t < Date.parse(before));
        return at.length > 0 ? [[id, new Date(Math.max(...at)).toISOString()]] : [];
      }),
    ),
}));
vi.mock("./transcripts", () => ({ transcriptWrittenAt: async (id: string) => transcripts.get(id) ?? null }));
vi.mock("../runner-link", () => ({ liveLink: () => undefined, prepareRunner: vi.fn() }));
const revoked: { session: string; at: number }[] = [];
const evalsEnded: { session: string; at: number }[] = [];
vi.mock("../gateway/revocations", () => ({
  revokeGatewayTokens: async (session: string, at: number) => void revoked.push({ session, at }),
  evalEndsWithSession: async (session: string, at: number) => void evalsEnded.push({ session, at }),
}));
vi.mock("./ask", () => ({ askCell: vi.fn() }));
vi.mock("./joining", () => ({ cellInPool: async () => null }));

const { admit, booting, issuedAfter, judgeSandboxes, KEEP_DELETES_PER_POLL, KEEP_ENDED_MS, KEEP_UNSAVED_MS, reportSessions, sandboxVerdicts } = await import("./sessions");
const { researchVerdict } = await import("./research");
const state = (globalThis as unknown as {
  __afkCellSessions: { booting: Map<string, number>; starting: Map<string, unknown>; suspended: Map<string, unknown>; failed: Map<string, { at: number; startedAt: number; disk: boolean }> };
}).__afkCellSessions;

const report = (session: string) => ({
  budget: { memoryBytes: 9 * 1024 ** 3, reserveBytes: 1.5 * 1024 ** 3 },
  sandboxes: [{ session, mode: "Running" as const }],
});

describe("a Sandbox's verdict", () => {
  // Past the grace a freshly started hub gives the runners it adopts.
  const later = Date.now() + 3 * MINUTE;

  it("keeps a booting pod running though its runner hasn't said hello", async () => {
    state.booting.set("s-cold", later + 10 * MINUTE);
    expect(booting("s-cold", later)).toBe(true);
    expect(await sandboxVerdicts("c1", report("s-cold") as never, researchVerdict, later)).toEqual([{ session: "s-cold", mode: "Running" }]);
  });

  it("suspends a conversation whose runner is gone, once its boot is over or has run out", async () => {
    expect(await sandboxVerdicts("c1", report("s-gone") as never, researchVerdict, later)).toEqual([{ session: "s-gone", mode: "Suspended" }]);
    state.booting.set("s-stuck", later - 1);
    expect(await sandboxVerdicts("c1", report("s-stuck") as never, researchVerdict, later)).toEqual([{ session: "s-stuck", mode: "Suspended" }]);
    expect(state.booting.has("s-stuck")).toBe(false);
  });
});

/*
 * AFK-4197: a Do revived just after its turn ends. The earlier pod's Sandbox
 * is still Running in its cell's report while the revive, admitted, mints its
 * gateway token and waits for its gateway's route, before it asks the cell for
 * its pod. Read as a pod to suspend, the earlier one had every token of the
 * session revoked, the new one too, from a second at or after its issue.
 */
describe("a Sandbox whose session is being revived", () => {
  const later = Date.now() + 3 * MINUTE;
  const budget = { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 };
  const placement = (sessionId: string) => ({
    sessionId,
    cellId: "c-revive",
    cellName: "Cell",
    clientId: "cl1",
    clientSlug: "cl",
    productId: null,
    productSlug: null,
    job: "do" as const,
    size: { memoryBytes: 2 * 1024 ** 3, cpuRequestMillis: 1000, cpuLimitMillis: 2000 },
    warm: null,
    todoId: "t1",
  });

  it("keeps the earlier pod running, and revokes nothing, until the new pod is asked for", async () => {
    revoked.length = 0;
    reportSessions("c-revive", { budget, sandboxes: [] } as never);
    const p = placement("do-revive");
    expect(await admit(p as never)).toBe("cold");
    // Its token is minted here, and the cell reports the earlier pod, still Running.
    const earlier = { budget, sandboxes: [{ session: "do-revive", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-revive", earlier as never);
    expect(state.starting.has("do-revive")).toBe(true);
    expect(await sandboxVerdicts("c-revive", earlier as never, researchVerdict, later)).toEqual([{ session: "do-revive", mode: "Running" }]);
    expect(revoked).toEqual([]);
  });

  // AFK-4552 on 3 Nov: a role whose process afk took to move it to another account, revived on the new one.
  it("keeps a role's earlier pod running, and revokes nothing, while its revive after an account move waits for its route", async () => {
    revoked.length = 0;
    const p = { ...placement("role-moved"), job: "ops_manager" as const, todoId: undefined };
    expect(await admit(p as never)).toBe("cold");
    const earlier = { budget, sandboxes: [{ session: "role-moved", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-revive", earlier as never);
    expect(await sandboxVerdicts("c-revive", earlier as never, researchVerdict, later)).toEqual([{ session: "role-moved", mode: "Running" }]);
    expect(revoked).toEqual([]);
    // Nothing starting it, the same role's pod is suspended as before, and its tokens with it.
    const idle = { budget, sandboxes: [{ session: "role-idle", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    expect(await sandboxVerdicts("c-revive", idle as never, researchVerdict, later)).toEqual([{ session: "role-idle", mode: "Suspended" }]);
    expect(revoked).toEqual([{ session: "role-idle", at: later }]);
  });

  it("counts it as the session's pod once the new pod is asked for, booting until its runner says hello", async () => {
    revoked.length = 0;
    const p = placement("do-asked");
    expect(await admit(p as never)).toBe("cold");
    // As the launch does as it asks the cell for the pod.
    (state.starting.get("do-asked") as { asked?: boolean }).asked = true;
    state.booting.set("do-asked", later + 10 * MINUTE);
    const asked = { budget, sandboxes: [{ session: "do-asked", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-revive", asked as never);
    expect(state.starting.has("do-asked")).toBe(false);
    expect(await sandboxVerdicts("c-revive", asked as never, researchVerdict, later)).toEqual([{ session: "do-asked", mode: "Running" }]);
    expect(revoked).toEqual([]);
  });

  it("still suspends, and revokes, the pod of a Do on an open todo that nothing is starting", async () => {
    revoked.length = 0;
    const idle = { budget, sandboxes: [{ session: "do-idle", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-revive", idle as never);
    expect(await sandboxVerdicts("c-revive", idle as never, researchVerdict, later)).toEqual([{ session: "do-idle", mode: "Suspended" }]);
    expect(revoked).toEqual([{ session: "do-idle", at: later }]);
  });
});

/*
 * AFK-7672: an eval's gateway token is revoked under a key of its own, so the
 * run outlives its Do's suspension or preemption, and ends with the session
 * for good: at its Sandbox's Delete, whatever mode the cell reported.
 */
describe("a Do's eval at its Sandbox's verdict", () => {
  const later = Date.now() + 3 * MINUTE;
  const budget = { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 };

  it("goes on while its Do is suspended, the Do's own tokens revoked", async () => {
    revoked.length = 0;
    evalsEnded.length = 0;
    const idle = { budget, sandboxes: [{ session: "do-evals", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-evals", idle as never);
    expect(await sandboxVerdicts("c-evals", idle as never, researchVerdict, later)).toEqual([{ session: "do-evals", mode: "Suspended" }]);
    expect(revoked).toEqual([{ session: "do-evals", at: later }]);
    expect(evalsEnded).toEqual([]);
    // Still suspended at the next poll: nothing more is revoked.
    const suspended = { budget, sandboxes: [{ session: "do-evals", mode: "Suspended" as const, memoryBytes: 2 * 1024 ** 3 }] };
    expect(await sandboxVerdicts("c-evals", suspended as never, researchVerdict, later)).toEqual([{ session: "do-evals", mode: "Suspended" }]);
    expect(revoked).toEqual([{ session: "do-evals", at: later }]);
    expect(evalsEnded).toEqual([]);
  });

  it("ends when a suspended Do's Sandbox is deleted, its todo closed", async () => {
    revoked.length = 0;
    evalsEnded.length = 0;
    const suspended = { budget, sandboxes: [{ session: "do-closed-preempted", mode: "Suspended" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-evals", suspended as never);
    expect(await sandboxVerdicts("c-evals", suspended as never, researchVerdict, later)).toEqual([{ session: "do-closed-preempted", mode: "Delete" }]);
    expect(revoked).toEqual([]);
    expect(evalsEnded).toEqual([{ session: "do-closed-preempted", at: later }]);
  });

  it("ends with a running Do's Sandbox deleted, beside the Do's own tokens", async () => {
    revoked.length = 0;
    evalsEnded.length = 0;
    const running = { budget, sandboxes: [{ session: "do-closed-running", mode: "Running" as const, memoryBytes: 2 * 1024 ** 3 }] };
    reportSessions("c-evals", running as never);
    expect(await sandboxVerdicts("c-evals", running as never, researchVerdict, later)).toEqual([{ session: "do-closed-running", mode: "Delete" }]);
    expect(revoked).toEqual([{ session: "do-closed-running", at: later }]);
    expect(evalsEnded).toEqual([{ session: "do-closed-running", at: later }]);
  });
});

describe("a revived session's gateway token (AFK-4197)", () => {
  it("is issued in a second after its admission, never in it, and never before now", () => {
    // Admitted at 1,000.4 s: a revocation read before then is stamped 1,000 at the latest.
    expect(Math.floor(issuedAfter(1_000_400, 1_000_450) / 1000)).toBe(1_001);
    expect(Math.floor(issuedAfter(1_000_000, 1_000_000) / 1000)).toBe(1_001);
    // Minted seconds later, it is issued then.
    expect(issuedAfter(1_000_400, 1_004_200)).toBe(1_004_200);
  });
});

// Past the grace a freshly started hub gives the runners it adopts.
const t0 = Date.now() + 10 * MINUTE;
const keepBudget = { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 };
const reportOf = (sessions: string[], mode: "Running" | "Suspended" = "Suspended") => ({ budget: keepBudget, sandboxes: sessions.map((session) => ({ session, mode, memoryBytes: 2 * 1024 ** 3 })) }) as never;
const verdict = async (session: string, at: number, mode: "Running" | "Suspended" = "Suspended") => (await sandboxVerdicts("c1", reportOf([session], mode), researchVerdict, at))[0].mode;

/*
 * AFK-5153: how long a cell keeps a suspended Sandbox, and its disk. A Do's
 * on an open todo while the todo is open; any other for KEEP_ENDED_MS from
 * each suspension, longer while the hub holds no transcript from its latest
 * life; a failed start's at once.
 */
describe("a suspended conversation's keep", () => {
  beforeEach(() => {
    state.suspended.clear();
    state.failed.clear();
  });

  it("is two hours from its suspension, then its Sandbox goes where the hub holds its transcript", async () => {
    starts.set("s-saved", t0);
    transcripts.set("s-saved", t0 + 30 * MINUTE);
    expect(KEEP_ENDED_MS).toBe(2 * HOUR);
    expect(await verdict("s-saved", t0 + HOUR, "Running")).toBe("Suspended");
    expect(await verdict("s-saved", t0 + 2 * HOUR + 59 * MINUTE)).toBe("Suspended");
    expect(await verdict("s-saved", t0 + 3 * HOUR)).toBe("Delete");
  });

  it("is started and ended only by verdicts an answer carries (AFK-5322)", async () => {
    revoked.length = 0;
    evalsEnded.length = 0;
    starts.set("s-carried", t0);
    transcripts.set("s-carried", t0 + 30 * MINUTE);
    const judged = (at: number, mode: "Running" | "Suspended" = "Suspended") => judgeSandboxes("c1", reportOf(["s-carried"], mode), researchVerdict, at);
    // Judged suspended at an hour, never carried: its keep hasn't started, so it counts from the carried one at two.
    await judged(t0 + HOUR, "Running");
    expect(revoked).toEqual([]);
    await (await judged(t0 + 2 * HOUR, "Running")).carry();
    expect(revoked).toEqual([{ session: "s-carried", at: t0 + 2 * HOUR }]);
    expect(await verdict("s-carried", t0 + 3 * HOUR + 59 * MINUTE)).toBe("Suspended");
    // Its Delete left out: the keep stands, so the next poll deletes it, and its eval ends only then.
    const left = await judged(t0 + 4 * HOUR);
    expect(left.verdicts).toEqual([{ session: "s-carried", mode: "Delete" }]);
    expect(evalsEnded).toEqual([]);
    expect(await verdict("s-carried", t0 + 4 * HOUR + MINUTE)).toBe("Delete");
    expect(evalsEnded).toEqual([{ session: "s-carried", at: t0 + 4 * HOUR + MINUTE }]);
  });

  it("starts again at each suspension", async () => {
    starts.set("s-again", t0);
    transcripts.set("s-again", t0 + 10 * MINUTE);
    expect(await verdict("s-again", t0 + 10 * MINUTE)).toBe("Suspended");
    // Resumed after 90 minutes, its pod booting, then ended again at 100: a fresh two hours.
    state.booting.set("s-again", t0 + 100 * MINUTE);
    expect(await verdict("s-again", t0 + 90 * MINUTE, "Running")).toBe("Running");
    expect(await verdict("s-again", t0 + 100 * MINUTE, "Running")).toBe("Suspended");
    expect(await verdict("s-again", t0 + 3 * HOUR)).toBe("Suspended");
    expect(await verdict("s-again", t0 + 100 * MINUTE + KEEP_ENDED_MS)).toBe("Delete");
  });

  it("goes on while the hub holds no transcript from its latest life, up to fourteen days from its making", async () => {
    made.set("s-unsaved", t0);
    starts.set("s-unsaved", t0 + DAY);
    transcripts.set("s-unsaved", t0 + HOUR);
    expect(await verdict("s-unsaved", t0 + DAY + HOUR)).toBe("Suspended");
    expect(await verdict("s-unsaved", t0 + DAY + 4 * HOUR)).toBe("Suspended");
    // Put since (a revive that ended cleanly): it goes once the hub looks again.
    transcripts.set("s-unsaved", t0 + DAY + 5 * HOUR);
    expect(await verdict("s-unsaved", t0 + DAY + 4 * HOUR + 5 * MINUTE)).toBe("Suspended");
    expect(await verdict("s-unsaved", t0 + DAY + 4 * HOUR + 11 * MINUTE)).toBe("Delete");
    made.set("s-lost", t0);
    starts.set("s-lost", t0 + DAY);
    expect(await verdict("s-lost", t0 + 2 * DAY)).toBe("Suspended");
    expect(await verdict("s-lost", t0 + 2 * DAY + 3 * HOUR)).toBe("Suspended");
    expect(await verdict("s-lost", t0 + KEEP_UNSAVED_MS)).toBe("Delete");
  });

  it("deletes no more than its cap a poll, the rest kept for the next", async () => {
    const many = Array.from({ length: KEEP_DELETES_PER_POLL + 10 }, (_, i) => `s-many-${i}`);
    for (const s of many) {
      starts.set(s, t0);
      transcripts.set(s, t0 + MINUTE);
    }
    await sandboxVerdicts("c1", reportOf(many), researchVerdict, t0 + MINUTE);
    const first = await sandboxVerdicts("c1", reportOf(many), researchVerdict, t0 + 3 * HOUR);
    expect(first.filter((v) => v.mode === "Delete")).toHaveLength(KEEP_DELETES_PER_POLL);
    const left = first.filter((v) => v.mode === "Suspended").map((v) => v.session);
    expect((await sandboxVerdicts("c1", reportOf(left), researchVerdict, t0 + 3 * HOUR + MINUTE)).every((v) => v.mode === "Delete")).toBe(true);
  });
});

describe("a failed start's Sandbox", () => {
  beforeEach(() => {
    state.suspended.clear();
    state.failed.clear();
  });

  it("goes at the next poll for a session that never booted its CLI, and where its disk was refused", async () => {
    state.failed.set("s-never", { at: t0, startedAt: t0 - 20 * MINUTE, disk: false });
    expect(await verdict("s-never", t0 + MINUTE)).toBe("Delete");
    state.failed.set("s-disk", { at: t0, startedAt: t0 - MINUTE, disk: true });
    expect(await verdict("s-disk", t0 + MINUTE)).toBe("Delete");
  });

  it("goes for a resumed conversation whose last life's transcript the hub holds, the failed start's own counting for nothing", async () => {
    // Its life two days ago put its transcript a day ago; the start that failed ran no CLI.
    starts.set("s-resumed", [t0 - 2 * DAY, t0 - 10 * MINUTE]);
    transcripts.set("s-resumed", t0 - DAY);
    state.failed.set("s-resumed", { at: t0, startedAt: t0 - 20 * MINUTE, disk: false });
    expect(await verdict("s-resumed", t0 + MINUTE)).toBe("Delete");
    // One whose last life put nothing keeps its disk.
    starts.set("s-unput", [t0 - 2 * DAY, t0 - 10 * MINUTE]);
    transcripts.set("s-unput", t0 - 3 * DAY);
    state.failed.set("s-unput", { at: t0, startedAt: t0 - 20 * MINUTE, disk: false });
    expect(await verdict("s-unput", t0 + MINUTE)).toBe("Suspended");
  });

  it("stays for a Do on an open todo, whose disk holds its working files, unless the cloud refused that disk", async () => {
    state.failed.set("do-failed", { at: t0, startedAt: t0 - 20 * MINUTE, disk: false });
    expect(await verdict("do-failed", t0 + MINUTE)).toBe("Suspended");
    expect(await verdict("do-failed", t0 + 30 * DAY)).toBe("Suspended");
    state.failed.set("do-refused", { at: t0, startedAt: t0 - MINUTE, disk: true });
    expect(await verdict("do-refused", t0 + MINUTE)).toBe("Delete");
  });
});

describe("a poll's store reads (AFK-4375)", () => {
  beforeEach(() => {
    state.suspended.clear();
    state.failed.clear();
  });

  const poll = async (n: number) => {
    const sessions = Array.from({ length: n }, (_, i) => [`do-reads-${i}`, `role-reads-${i}`, `s-reads-${i}`][i % 3]);
    reads.length = 0;
    const verdicts = await sandboxVerdicts("c1", reportOf(sessions, "Running"), researchVerdict, t0);
    return { verdicts, reads: [...reads] };
  };

  it("are one read each of the sessions, their todos and their products, whatever the Sandbox count", async () => {
    const few = await poll(3);
    const many = await poll(600);
    expect(few.reads).toEqual(["sessionsByIds", "todosByIds", "productsByIds"]);
    expect(many.reads).toEqual(few.reads);
    // Judged as before: each kept suspended while it may come back.
    expect(many.verdicts.every((v) => v.mode === "Suspended")).toBe(true);
  });
});

describe("a cell past the Sandboxes the hub reads (AFK-4375)", () => {
  it("is warned of once, until its count falls back under", async () => {
    const { log } = await import("../log");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const past = { budget: keepBudget, sandboxes: [], pastCap: 2001 } as never;
    const under = { budget: keepBudget, sandboxes: [] } as never;
    reportSessions("c-past", past);
    reportSessions("c-past", past);
    reportSessions("c-other", past);
    expect(warn.mock.calls.filter(([, m]) => String(m).includes("past the"))).toHaveLength(2);
    reportSessions("c-past", under);
    reportSessions("c-past", under);
    expect(info.mock.calls.filter(([, m]) => String(m).includes("back under"))).toHaveLength(1);
    reportSessions("c-past", past);
    expect(warn.mock.calls.filter(([, m]) => String(m).startsWith("c-past"))).toHaveLength(2);
    warn.mockRestore();
    info.mockRestore();
  });
});
