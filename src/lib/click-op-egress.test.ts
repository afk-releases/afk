import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { StoredClickOp } from "@/lib/domain/click-ops";
import { clickOpVariantsOf } from "@/lib/click-op-egress";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { fileHold, createTodo } from "@/lib/store/bound/todo-writes";
import { setClickOpRunSession, startClickOpRun, updateClickOpRun } from "@/lib/store/bound/click-op-runs";

/*
 * AFK-10220, criterion 7: the gateway's orders give a live click op
 * driver a variant of its own, its platform's hosts and the click op's,
 * tunnelled with nothing put in, a copy's stand-in host inspected to its
 * /stand-in/ paths; and none once its run has ended. What Envoy does with
 * it is `cell-agent/gateway-click-op.envoy.test.ts`'s.
 */
const ORIGIN = "https://do-copy-fixture.example.test";
const PEM = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----";

const op = (o: Partial<StoredClickOp>): StoredClickOp => ({
  effect: "e",
  reach: "r",
  undo: "u",
  platform: "Stand-in",
  account: "fixture-admin",
  hosts: [],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
  approved: null,
  ...o,
});

beforeAll(() => {
  vi.stubEnv("AFK_TIER", "1");
  vi.stubEnv("AFK_URL", ORIGIN);
});
afterAll(() => vi.unstubAllEnvs());

async function live(productId: string, clickOp: StoredClickOp, driver = true) {
  const work = await createTodo(productId, "work", BY_HUMAN);
  const { hold } = await fileHold({
    productId,
    hold: "ask",
    title: "A click op",
    body: "",
    action: null,
    check: null,
    working: { wall: "not_invited", platform: clickOp.platform, why: "w", tried: "https://docs.example.test/api" },
    steps: [{ text: "step" }],
    clickOp,
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  const run = (await startClickOpRun(hold.id, { id: null, name: "Jo" }))!;
  if (!driver) return { run, session: null };
  const session = await createSession("product", productId, "driver", "click_op");
  await setClickOpRunSession(run.id, session.id);
  return { run, session };
}

describe("a click op driver's gateway variant (AFK-10220)", () => {
  it("holds a live driver's hosts, the stand-in inspected to its own paths, and goes when its run ends", async () => {
    const product = await createProduct(`Click op egress ${Math.random()}`);
    const other = await createProduct(`Click op egress other ${Math.random()}`);
    const { run, session } = await live(product.id, op({ hosts: [] }));
    await live(other.id, op({}));
    expect(await clickOpVariantsOf(product.id)).toEqual([
      { session: session!.id, entries: [{ host: "do-copy-fixture.example.test", mode: "inspect", standIn: true, rules: [{ methods: ["GET", "HEAD", "POST"], path: "^/stand-in/.*" }] }], model: true },
    ]);
    await updateClickOpRun(run.id, { state: "done", ended: true });
    expect(await clickOpVariantsOf(product.id)).toEqual([]);
  });

  it("gives a real platform's run its hosts tunnelled, now its driver's guards are all in (AFK-10222)", async () => {
    const product = await createProduct(`Click op egress gh ${Math.random()}`);
    const { session } = await live(product.id, op({ platform: "GitHub", account: "fixture-bot" }));
    expect(await clickOpVariantsOf(product.id)).toEqual([
      { session: session!.id, entries: ["github.com", "github.githubassets.com", "avatars.githubusercontent.com"].map((host) => ({ host, mode: "tunnel" })), model: true },
    ]);
  });
});

describe("a device-code run's gateway variant (AFK-10223, criterion 7)", () => {
  const RUN = { repo: "infra", commit: "0123456789abcdef0123456789abcdef01234567", path: "x.sh" };

  it("holds its provider's hosts alone, tunnelled, under the run's own id, with no model's route, and goes when it ends", async () => {
    const product = await createProduct(`Click op run egress ${Math.random()}`);
    const { run } = await live(product.id, op({ platform: "Azure", account: "ops@fixture.example.test", hosts: ["management.azure.com"], signIn: { kind: "device_code", provider: "Azure" }, run: RUN }), false);
    expect(await clickOpVariantsOf(product.id)).toEqual([
      {
        session: run.id,
        model: false,
        entries: ["login.microsoftonline.com", "management.azure.com", "graph.microsoft.com"].map((host) => ({ host, mode: "tunnel" })),
      },
    ]);
    await updateClickOpRun(run.id, { state: "done", ended: true });
    expect(await clickOpVariantsOf(product.id)).toEqual([]);
  });

  it("inspects a copy's stand-in to its own paths", async () => {
    const product = await createProduct(`Click op run egress stand-in ${Math.random()}`);
    const { run } = await live(product.id, op({ hosts: ["do-copy-fixture.example.test"], signIn: { kind: "device_code", provider: "Stand-in" }, run: RUN }), false);
    expect(await clickOpVariantsOf(product.id)).toEqual([
      { session: run.id, model: false, entries: [{ host: "do-copy-fixture.example.test", mode: "inspect", standIn: true, rules: [{ methods: ["GET", "HEAD", "POST"], path: "^/stand-in/.*" }] }] },
    ]);
  });

  it("inspects a full copy's stand-in at the door's own port inside the cluster, never the browser's forwarded one, trusting the copy's CA for it (AFK-11432)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "stand-in-ca-"));
    await writeFile(path.join(dir, "ca.crt"), `${PEM}\n`);
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://afk.localhost:9443");
    vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", "https://afk.localhost");
    vi.stubEnv("AFK_STAND_IN_CA_FILE", path.join(dir, "ca.crt"));
    vi.stubEnv("AFK_STAND_IN_RUN_ADDRESS", "afk-door.envoy-gateway-system.svc.cluster.local");
    try {
      const product = await createProduct(`Click op run egress full copy ${Math.random()}`);
      const { run } = await live(product.id, op({ hosts: ["afk.localhost"], signIn: { kind: "device_code", provider: "Stand-in" }, run: RUN }), false);
      expect(await clickOpVariantsOf(product.id)).toEqual([
        { session: run.id, model: false, entries: [{ host: "afk.localhost", mode: "inspect", standIn: true, upstreamCa: PEM, address: "afk-door.envoy-gateway-system.svc.cluster.local", rules: [{ methods: ["GET", "HEAD", "POST"], path: "^/stand-in/.*" }] }] },
      ]);
    } finally {
      vi.stubEnv("AFK_BOARD_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_CA_FILE", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ADDRESS", undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flags no other private host as the stand-in: a stand-in run naming one beside the board's gets no variant at all (AFK-11432)", async () => {
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://afk.localhost:9443");
    vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", "https://afk.localhost");
    try {
      const product = await createProduct(`Click op run egress other private ${Math.random()}`);
      await live(product.id, op({ hosts: ["afk.localhost", "db.afk.localhost", "10.0.0.5"], signIn: { kind: "device_code", provider: "Stand-in" }, run: RUN }), false);
      expect(await clickOpVariantsOf(product.id)).toEqual([]);
    } finally {
      vi.stubEnv("AFK_BOARD_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", undefined);
    }
  });

  it("names no address for the stand-in where the chart's is no Service of the cluster's (AFK-11432)", async () => {
    vi.stubEnv("AFK_BOARD_ORIGIN", "https://afk.localhost:9443");
    vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", "https://afk.localhost");
    vi.stubEnv("AFK_STAND_IN_RUN_ADDRESS", "evil.example.com");
    try {
      const product = await createProduct(`Click op run egress no address ${Math.random()}`);
      await live(product.id, op({ hosts: ["afk.localhost"], signIn: { kind: "device_code", provider: "Stand-in" }, run: RUN }), false);
      const [variant] = await clickOpVariantsOf(product.id);
      expect(variant.entries[0]).not.toHaveProperty("address");
    } finally {
      vi.stubEnv("AFK_BOARD_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ORIGIN", undefined);
      vi.stubEnv("AFK_STAND_IN_RUN_ADDRESS", undefined);
    }
  });

  it("gives none to a provider switched off", async () => {
    const product = await createProduct(`Click op run egress aws ${Math.random()}`);
    await live(product.id, op({ platform: "AWS", signIn: { kind: "device_code", provider: "AWS" }, run: RUN }), false);
    expect(await clickOpVariantsOf(product.id)).toEqual([]);
  });
});
