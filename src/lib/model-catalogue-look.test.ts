import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

/*
 * AFK-4109: a look at the model catalogue builds the pool world once, and
 * answers the catalogue it holds, however old, while one fetch behind the
 * look refreshes it. The CLI's handshake is stood in for here: `asked`
 * counts each promptless query, the fork a real one makes.
 */
const cli = vi.hoisted(() => ({
  asked: 0,
  answer: null as null | (() => Promise<unknown>),
  /** What the CLI's launch does first, standing in for the store reads a real `sessionLaunch` makes. */
  launch: null as null | (() => Promise<unknown>),
  /** The request note in force at each launch and each ask. */
  notes: [] as unknown[],
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: () => {
    cli.asked += 1;
    cli.notes.push(globalThis.__lookNote?.());
    return { supportedModels: () => (cli.answer ? cli.answer() : Promise.resolve([])), close: () => {} };
  },
}));
vi.mock("./session-launch", () => ({
  sessionLaunch: async () => {
    cli.notes.push(globalThis.__lookNote?.());
    await cli.launch?.();
    return { env: {}, settings: {} };
  },
}));

declare global {
  var __lookNote: (() => unknown) | undefined;
}

const { GET: modelsLook } = await import("@/app/api/models/route");
const { GET: settingsLook } = await import("@/app/api/settings/models/route");
const { GET: addAccountLook } = await import("@/app/api/accounts/check/route");
const { afkModels } = await import("./account-check");
const { listModels } = await import("./model-list");
const { memoOf, rememberModels } = await import("./model-catalogue");
const { countStatements } = await import("./store/connection");
const { createAccount } = await import("./store/bound/accounts");
const { createClient } = await import("./store/bound/clients");
const { createProduct } = await import("./store/bound/products");
const { setPool } = await import("./store/bound/pools");
const { listAccounts } = await import("./store/bound/accounts");
const { catalogueAccount } = await import("./model-catalogue");
const { requestNote, withRequestNote } = await import("./request-note");
globalThis.__lookNote = requestNote;

const HOUR = 60 * 60 * 1000;
const model = (value: string) => ({ value, displayName: value, description: "" }) as ModelInfo;

/** A pool world's one statement no other read makes: the second half of `listAccounts`. */
const builds = (statements: string[]) => statements.filter((s) => /SELECT 'client' AS kind/.test(s)).length;

let made = 0;
async function productInPool() {
  const n = `${Date.now().toString(36)}-${++made}`;
  const account = await createAccount(`Look ${n}`, `/tokens/look-${n}.token`);
  const client = await createClient(`Look ${n}`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  const product = await createProduct(`Look ${n}`, { clientId: client.id });
  await setPool({ kind: "product", id: product.id }, [{ accountId: account.id }]);
  return { account, client, product };
}

/** A second look's statements: the first fills what a look keeps, as on a server that has served one. */
async function secondLook(look: () => Promise<Response>) {
  await look();
  const counted = await countStatements(look);
  expect(counted.value.status).toBe(200);
  return counted.statements;
}

afterEach(() => {
  cli.answer = null;
  cli.launch = null;
  cli.notes = [];
  vi.useRealTimers();
});

describe("a look builds the pool world once (AFK-4109)", () => {
  it("at the composer's /api/models for a product", async () => {
    const { product } = await productInPool();
    const statements = await secondLook(() => modelsLook(new Request(`http://x/api/models?product=${product.id}`)));
    expect(builds(statements)).toBe(1);
  });

  it("at Settings › Models for a product", async () => {
    const { product } = await productInPool();
    const statements = await secondLook(() => settingsLook(new Request(`http://x/api/settings/models?product=${product.id}`)));
    expect(builds(statements)).toBe(1);
  });

  it("at Add account's model list, whatever the jobs", async () => {
    const statements = await secondLook(() => addAccountLook(new Request("http://x/api/accounts/check")));
    expect(builds(statements)).toBe(1);
  });

  it("at an account's Check, one chain for each scope its pools reach", async () => {
    const { account } = await productInPool();
    await afkModels(account);
    const counted = await countStatements(() => afkModels(account));
    expect(builds(counted.statements)).toBe(1);
    // Each scope's settings once: All clients, the client and the product.
    expect(counted.statements.filter((s) => /FROM settings WHERE key IN/.test(s))).toHaveLength(3);
  });
});

describe("the refresh behind a look is none of the look's (AFK-4109)", () => {
  it("a look past the catalogue's hour reads what a fresh look reads, and its refresh runs outside the look's note", async () => {
    const { product } = await productInPool();
    const look = () => modelsLook(new Request(`http://x/api/models?product=${product.id}`));
    const account = await catalogueAccount();
    vi.useFakeTimers({ toFake: ["Date"] });
    rememberModels(account.id, [model("old")]);
    const fresh = await secondLook(look);

    vi.setSystemTime(Date.now() + HOUR + 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // The launch reads the store, as a real one does, and the CLI answers only once released.
    cli.launch = () => listAccounts();
    cli.answer = async () => (await held, [model("new")]);
    const asked = cli.asked;
    const note = { statements: 0, bytes: null } as Parameters<typeof withRequestNote>[0];
    const stale = await withRequestNote(note, () => countStatements(look));
    expect(stale.value.status).toBe(200);
    expect(await stale.value.json()).toMatchObject({ models: [model("old")] });

    release();
    await vi.waitFor(() => expect(memoOf(account.id)?.models).toEqual([model("new")]));
    expect(cli.asked - asked).toBe(1);
    // Neither the refresh's statements nor its fork are the look's.
    expect(stale.statements).toHaveLength(fresh.length);
    expect(note.statements).toBe(stale.statements.length);
    expect(note.processes).toBeUndefined();
    expect(cli.notes).toEqual([undefined, undefined]);
  });
});

describe("the pickers' catalogue (AFK-4109)", () => {
  async function anAccount() {
    const n = `${Date.now().toString(36)}-${++made}`;
    return createAccount(`Catalogue ${n}`, `/tokens/catalogue-${n}.token`);
  }

  it("answers a catalogue past its hour at once, and refreshes it once behind the look", async () => {
    const account = await anAccount();
    vi.useFakeTimers({ toFake: ["Date"] });
    rememberModels(account.id, [model("old")]);
    vi.setSystemTime(Date.now() + HOUR + 1);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    cli.answer = async () => (await held, [model("new")]);
    const asked = cli.asked;
    // The CLI hasn't answered, so these could only be answered from what is held.
    expect(await listModels(account)).toEqual([model("old")]);
    expect(await listModels(account)).toEqual([model("old")]);
    release();
    await vi.waitFor(() => expect(memoOf(account.id)?.models).toEqual([model("new")]));
    expect(cli.asked - asked).toBe(1);
    expect(await listModels(account)).toEqual([model("new")]);
    expect(cli.asked - asked).toBe(1);
  });

  it("waits for the CLI only where nothing is held", async () => {
    const account = await anAccount();
    cli.answer = async () => [model("first")];
    const asked = cli.asked;
    expect(await listModels(account)).toEqual([model("first")]);
    expect(cli.asked - asked).toBe(1);
  });

  it("asks again no sooner than a minute after a failure, and gives up on a catalogue two hours past its last good fetch", async () => {
    const account = await anAccount();
    vi.useFakeTimers({ toFake: ["Date"] });
    rememberModels(account.id, [model("kept")]);
    const fetchedAt = Date.now();
    cli.answer = async () => {
      throw new Error("the handshake broke");
    };
    const asked = cli.asked;
    vi.setSystemTime(fetchedAt + HOUR + 1);
    expect(await listModels(account)).toEqual([model("kept")]);
    await vi.waitFor(() => expect(cli.asked - asked).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Within the minute: answered from what is held, and the CLI isn't asked.
    vi.setSystemTime(fetchedAt + HOUR + 30_000);
    expect(await listModels(account)).toEqual([model("kept")]);
    expect(cli.asked - asked).toBe(1);
    // Past it, asked again behind the look.
    vi.setSystemTime(fetchedAt + HOUR + 61_000);
    expect(await listModels(account)).toEqual([model("kept")]);
    await vi.waitFor(() => expect(cli.asked - asked).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Two hours past the last good fetch with every refresh failing, the pickers hear the CLI can't be asked.
    vi.setSystemTime(fetchedAt + 2 * HOUR + 1);
    expect(await listModels(account)).toEqual([]);
    // The resolvers keep it.
    expect(memoOf(account.id)?.models).toEqual([model("kept")]);
    // One good fetch brings it back.
    await vi.waitFor(() => expect(cli.asked - asked).toBe(3));
    cli.answer = async () => [model("back")];
    vi.setSystemTime(fetchedAt + 2 * HOUR + 62_000);
    await listModels(account);
    await vi.waitFor(() => expect(memoOf(account.id)?.models).toEqual([model("back")]));
    expect(await listModels(account)).toEqual([model("back")]);
  });

  it("keeps one record of fetches and failures for every copy of the module a server loads", async () => {
    const account = await anAccount();
    cli.answer = async () => {
      throw new Error("the handshake broke");
    };
    const asked = cli.asked;
    vi.resetModules();
    const other = await import("./model-list");
    expect(other.listModels).not.toBe(listModels);
    // A failure one copy saw holds the other back for the minute.
    expect(await other.listModels(account)).toEqual([]);
    expect(await listModels(account)).toEqual([]);
    expect(cli.asked - asked).toBe(1);
  });
});
