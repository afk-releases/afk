// AFK-10224: a click op on afk's own Settings is worded by afk's code from
// its write and the store as it stands, never from the filer's words, and
// its end state is read from the store.

import { describe, expect, it, vi } from "vitest";
import { BY_HUMAN } from "./domain/todos";

// The catalogue the Models card reads, emptied by one case to stand for a CLI afk can't ask (AFK-12463).
const catalogue = vi.hoisted(() => ({ unread: false }));
vi.mock("./model-list", async (importOriginal) => {
  const real = await importOriginal<typeof import("./model-list")>();
  return { ...real, listModels: async (...args: Parameters<typeof real.listModels>) => (catalogue.unread ? [] : await real.listModels(...args)) };
});

const { createProduct, getProduct } = await import("./store/bound/products");
const { createTodo } = await import("./store/bound/todo-writes");
const { createCredential, setCredentialJobs, removeCredential, lapseTodoCredentials } = await import("./store/bound/credentials");
const { readSettingsWrite, settingsWords, settingsWriteMade } = await import("./settings-click-op");
const { createSession } = await import("./store/bound/sessions");

async function world() {
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const product = await createProduct(`Settings ${tag}`);
  const first = await createTodo(product.id, "Rehearse the cell", BY_HUMAN);
  const next = await createTodo(product.id, "Rehearse the teardown", BY_HUMAN);
  const envVar = `FIXTURE_KEY_${tag}`;
  const key = await createCredential({ productId: product.id }, envVar, ["do"], `/nonexistent/${tag}`, [first.id]);
  return { product, first, next, key, envVar };
}

describe("a Settings click op's words (AFK-10224)", () => {
  it("say who can use a key before and after, and what is true once it is done, from the write and the store", async () => {
    const { product, first, next, key, envVar } = await world();
    const w = await readSettingsWrite({ write: "key_reach", key: envVar, todos: [first.ref, next.ref] }, product.id);
    expect(w).toEqual({ write: "key_reach", productId: product.id, credentialId: key.id, envVar, todos: [first.ref, next.ref] });
    expect(await settingsWords(w)).toEqual({
      effect: `The Do on ${next.ref} can use ${envVar} from afk's Credentials, as ${first.ref} already can.`,
      diffLabel: `Who can use ${envVar}`,
      rows: [
        { text: first.ref, change: "kept" },
        { text: next.ref, change: "added" },
      ],
      changes: `afk's Settings › Credentials › ${envVar}`,
      undo: `Take ${next.ref} off the key's reach`,
      step: "Press Approve on this click op: your browser makes the change on afk's Settings.",
    });
  });

  it("say it as the store has it now, so a key changed since filing reads honestly", async () => {
    const { product, first, next, key, envVar } = await world();
    const w = await readSettingsWrite({ write: "key_reach", key: envVar, todos: [next.ref] }, product.id);
    // Since filing, someone else let the key reach both.
    await setCredentialJobs(key.id, ["do"], [first.id, next.id]);
    const words = await settingsWords(w);
    expect(words.rows).toEqual([
      { text: first.ref, change: "removed" },
      { text: next.ref, change: "kept" },
    ]);
    expect(words.effect).toBe(`The Do on ${first.ref} can no longer use ${envVar}.`);
  });

  it("say a key's jobs, and a key's removal, in words", async () => {
    const { product, first, envVar } = await world();
    const jobs = await settingsWords(await readSettingsWrite({ write: "key_jobs", key: envVar, jobs: ["ops_manager", "ux_manager"] }, product.id));
    expect(jobs.rows.map((r) => [r.text, r.change])).toEqual([
      [first.ref, "removed"],
      ["the ops manager", "added"],
      // A role keeps its capitals (AFK-12463).
      ["the UX manager", "added"],
    ]);
    const gone = await settingsWords(await readSettingsWrite({ write: "key_removal", key: envVar }, product.id));
    expect(gone.effect).toContain(`${envVar} leaves afk's Credentials`);
    expect(gone.rows.every((r) => r.change === "removed")).toBe(true);
  });

  it("act on a key's live row, never an older retired row of the same variable (AFK-11740)", async () => {
    const { product, first, next, key, envVar } = await world();
    await lapseTodoCredentials(first.id);
    const live = await createCredential({ productId: product.id }, envVar, ["do"], `/nonexistent/${envVar}-live`, [next.id]);
    for (const write of ["key_reach", "key_jobs", "key_removal"] as const) {
      const w = await readSettingsWrite({ write, key: envVar, todos: [next.ref], jobs: ["do"] }, product.id);
      expect(w).toMatchObject({ credentialId: live.id });
      expect(w).not.toMatchObject({ credentialId: key.id });
    }
  });

  it("refuse a key not on the card, a todo on another product, and a client's key for a reach", async () => {
    const { product, envVar } = await world();
    const other = await world();
    await expect(readSettingsWrite({ write: "key_removal", key: "NO_SUCH_KEY" }, product.id)).rejects.toThrow("no key NO_SUCH_KEY");
    await expect(readSettingsWrite({ write: "key_reach", key: envVar, todos: [other.next.ref] }, product.id)).rejects.toThrow("on this product");
    await expect(readSettingsWrite({ write: "key_reach", key: envVar, scope: "client", todos: [] }, product.id)).rejects.toThrow("a client's key has no todos");
    expect(await getProduct(product.id)).not.toBeNull();
  });

  it("read the end state from the store: made only once the key holds what the write writes", async () => {
    const { product, first, next, key, envVar } = await world();
    const reach = await readSettingsWrite({ write: "key_reach", key: envVar, todos: [first.ref, next.ref] }, product.id);
    expect(await settingsWriteMade(reach)).toBe(false);
    await setCredentialJobs(key.id, ["do"], [first.id, next.id]);
    expect(await settingsWriteMade(reach)).toBe(true);
    const removal = await readSettingsWrite({ write: "key_removal", key: envVar }, product.id);
    expect(await settingsWriteMade(removal)).toBe(false);
    await removeCredential(key.id);
    expect(await settingsWriteMade(removal)).toBe(true);
  });

  it("end only a session on this product, by id or ref: another product's, another client's included, is refused", async () => {
    const { product, first } = await world();
    const other = await world();
    const ours = await createSession("todo", first.id, "Do on the cell");
    const ourExploration = await createSession("product", product.id, "Exploration here");
    const clients = await createSession("client", product.clientId, "The client's own exploration");
    const theirs = await createSession("todo", other.first.id, "Do elsewhere");
    const theirExploration = await createSession("product", other.product.id, "Exploration elsewhere");
    expect(await readSettingsWrite({ write: "session_end", session: ours.id }, product.id)).toEqual({ write: "session_end", sessionId: ours.id });
    expect(await readSettingsWrite({ write: "session_end", session: ourExploration.id }, product.id)).toEqual({ write: "session_end", sessionId: ourExploration.id });
    // A client's session sits above every one of its products, so no product's ops manager names it.
    await expect(readSettingsWrite({ write: "session_end", session: clients.id }, product.id)).rejects.toThrow("on this product");
    await expect(readSettingsWrite({ write: "session_end", session: theirs.id }, product.id)).rejects.toThrow(`no session ${theirs.id} on this product`);
    await expect(readSettingsWrite({ write: "session_end", session: theirExploration.id }, product.id)).rejects.toThrow("on this product");
    if (theirExploration.ref) await expect(readSettingsWrite({ write: "session_end", session: theirExploration.ref }, product.id)).rejects.toThrow("on this product");
  });
});

// AFK-12463: one job's model or effort, at All clients, the ops manager's own client or its own product.
describe("a Settings click op's job_dial", async () => {
  const { catalogueAccount, rememberModels } = await import("./model-catalogue");
  const { setStoredEffort, setStoredModel, storedEffort } = await import("./model-dials");
  const { getClient } = await import("./store/bound/clients");
  const OPUS = { value: "claude-opus-5-5", displayName: "Opus 5.5", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] };
  const SONNET = { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] };
  const HAIKU = { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "" };

  async function dialWorld() {
    rememberModels((await catalogueAccount()).id, [OPUS, SONNET, HAIKU] as never);
    const { product } = await world();
    const client = (await getClient(product.clientId))!;
    return { product, client };
  }

  it("names the dial, the job, the level by id and the value, at the ops manager's own product, client or All clients", async () => {
    const { product, client } = await dialWorld();
    await setStoredModel("tech_lead", "claude-opus-5-5", { kind: "product", id: product.id });
    expect(await readSettingsWrite({ write: "job_dial", dial: "effort", job: "tech_lead", value: "high" }, product.id)).toEqual({
      write: "job_dial",
      dial: "effort",
      job: "tech_lead",
      level: { kind: "product", id: product.id },
      value: "high",
    });
    expect(await readSettingsWrite({ write: "job_dial", dial: "model", job: "ux_manager", level: "client", value: "claude-sonnet-5-5" }, product.id)).toMatchObject({ level: { kind: "client", id: client.id }, value: "claude-sonnet-5-5" });
    expect(await readSettingsWrite({ write: "job_dial", dial: "effort", job: "do", level: "all", value: null }, product.id)).toMatchObject({ level: { kind: "all" }, value: null });
  });

  it("refuses a value Settings › Models wouldn't offer the job there, a job with no row and a write with no value", async () => {
    const { product } = await dialWorld();
    await setStoredModel("ops_manager", "claude-sonnet-5-5", { kind: "product", id: product.id });
    // Sonnet takes no Extra high, so the ops manager's row there offers none.
    await expect(readSettingsWrite({ write: "job_dial", dial: "effort", job: "ops_manager", value: "xhigh" }, product.id)).rejects.toThrow("offers Ops manager an effort of low, medium, high there");
    await expect(readSettingsWrite({ write: "job_dial", dial: "effort", job: "ops_manager", value: "ultra" }, product.id)).rejects.toThrow('not "ultra"');
    await setStoredModel("architect", "claude-haiku-5-5", { kind: "product", id: product.id });
    await expect(readSettingsWrite({ write: "job_dial", dial: "effort", job: "architect", value: "high" }, product.id)).rejects.toThrow("Architect runs Haiku 5.5 there, which takes no effort level");
    await expect(readSettingsWrite({ write: "job_dial", dial: "model", job: "tech_lead", value: "claude-retired-4" }, product.id)).rejects.toThrow("offers no model claude-retired-4");
    await expect(readSettingsWrite({ write: "job_dial", dial: "effort", job: "go_nowhere", value: "high" }, product.id)).rejects.toThrow("names a job with a row");
    await expect(readSettingsWrite({ write: "job_dial", dial: "effort", job: "tech_lead" }, product.id)).rejects.toThrow("gives the value it sets");
    // The same job's row at the product still offers Opus's levels to a job on Opus.
    await setStoredModel("tech_lead", "claude-opus-5-5", { kind: "product", id: product.id });
    expect(await readSettingsWrite({ write: "job_dial", dial: "effort", job: "tech_lead", value: "xhigh" }, product.id)).toMatchObject({ value: "xhigh" });
  });

  it("says the job's value before and after, with where it comes from, in the UX manager's words", async () => {
    const { product } = await dialWorld();
    const at = { kind: "product" as const, id: product.id };
    await setStoredModel("tech_lead", "claude-opus-5-5", at);
    await setStoredEffort("tech_lead", "max");
    const w = await readSettingsWrite({ write: "job_dial", dial: "effort", job: "tech_lead", value: "high" }, product.id);
    expect(await settingsWords(w)).toEqual({
      effect: `The tech lead on ${product.name} starts at High effort from now on, not Max; a session already running keeps its effort.`,
      diffLabel: `The tech lead's effort on ${product.name}`,
      rows: [
        { text: "Max · from All clients", change: "removed" },
        { text: "High", change: "added" },
      ],
      changes: `afk's Settings › ${product.name} › Models › Tech lead`,
      undo: `Clear the tech lead's effort on ${product.name}, back to Max from All clients`,
      step: "Press Approve on this click op: your browser makes the change on afk's Settings.",
    });
    // Made, the look reads it as already so; a clear then reads back to All clients' Max.
    expect(await settingsWriteMade(w)).toBe(false);
    await setStoredEffort("tech_lead", "high", at);
    expect(await settingsWriteMade(w)).toBe(true);
    expect(await storedEffort("tech_lead", at)).toBe("high");
    expect((await settingsWords(w)).effect).toBe(`Nothing changes: the tech lead on ${product.name} already starts at High effort.`);
    const clear = await settingsWords({ ...w, value: null } as typeof w);
    expect(clear.effect).toBe(`The tech lead on ${product.name} takes Max effort from All clients from now on, not High; a session already running keeps its effort.`);
    expect(clear.undo).toBe(`Set the tech lead's effort on ${product.name} back to High`);
    await setStoredEffort("tech_lead", null);
  });

  it("words a value inherited already, a write at All clients, and a model that takes no effort", async () => {
    const { product } = await dialWorld();
    await setStoredModel("ux_manager", "claude-opus-5-5", { kind: "product", id: product.id });
    await setStoredEffort("ux_manager", "xhigh");
    const same = await settingsWords(await readSettingsWrite({ write: "job_dial", dial: "effort", job: "ux_manager", value: "xhigh" }, product.id));
    expect(same.effect).toBe(`The UX manager on ${product.name} already starts at Extra high effort, from All clients; set on ${product.name}, Extra high holds there whatever All clients sets later.`);
    expect(same.rows).toEqual([
      { text: "Extra high · from All clients", change: "removed" },
      { text: "Extra high", change: "added" },
    ]);
    const all = await settingsWords({ write: "job_dial", dial: "effort", job: "ux_manager", level: { kind: "all" }, value: "high" });
    expect(all.effect).toBe("The UX manager starts at High effort everywhere from now on, not Extra high, except where a client or product sets one; a session already running keeps its effort.");
    expect(all.diffLabel).toBe("The UX manager's effort at All clients");
    expect(all.changes).toBe("afk's Settings › Models › UX manager");
    const haiku = await settingsWords(await readSettingsWrite({ write: "job_dial", dial: "model", job: "ux_manager", value: "claude-haiku-5-5" }, product.id));
    expect(haiku.effect).toBe(`The UX manager on ${product.name} starts on Haiku 5.5 from now on, not Opus 5.5, with no effort level, since Haiku 5.5 takes none; a session already running keeps its model.`);
    await setStoredEffort("ux_manager", null);
  });

  it("refuses a model the level's account can't run, and any model while the catalogue can't be read", async () => {
    await dialWorld();
    const { createAccount } = await import("./store/bound/accounts");
    const { createClient } = await import("./store/bound/clients");
    const { setPool } = await import("./store/bound/pools");
    const tag = Math.random().toString(36).slice(2, 8);
    const mapped = await createAccount(`Mapped ${tag}`, `/tokens/mapped-${tag}`, { provider: "bedrock", providerSettings: { region: "eu-west-2" }, modelMap: { "claude-opus-5-5": "eu.opus" } });
    const client = await createClient(`Dials ${tag}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: mapped.id }]);
    const product = await createProduct(`Dials ${tag}`, { clientId: client.id });
    await expect(readSettingsWrite({ write: "job_dial", dial: "model", job: "tech_lead", value: "claude-sonnet-5-5" }, product.id)).rejects.toThrow(`Mapped ${tag} can't run claude-sonnet-5-5`);
    expect(await readSettingsWrite({ write: "job_dial", dial: "model", job: "tech_lead", value: "claude-opus-5-5" }, product.id)).toMatchObject({ value: "claude-opus-5-5" });
    catalogue.unread = true;
    try {
      await expect(readSettingsWrite({ write: "job_dial", dial: "model", job: "tech_lead", value: "claude-opus-5-5" }, product.id)).rejects.toThrow("afk can't read the model catalogue just now");
    } finally {
      catalogue.unread = false;
    }
  });

  it("words a model that won't take the effort that applies, a write at a client, and a clear to the CLI's own pick", async () => {
    const { product, client } = await dialWorld();
    const here = { kind: "product" as const, id: product.id };
    await setStoredModel("security_lead", "claude-opus-5-5", here);
    await setStoredEffort("security_lead", "xhigh", here);
    const sonnet = await settingsWords({ write: "job_dial", dial: "model", job: "security_lead", level: here, value: "claude-sonnet-5-5" });
    expect(sonnet.effect).toBe(`The Security lead on ${product.name} starts on Sonnet 5.5 from now on, not Opus 5.5, at the effort the Claude Code CLI picks, since Sonnet 5.5 takes no Extra high; a session already running keeps its model.`);

    const atClient = { kind: "client" as const, id: client.id };
    await setStoredModel("architect", "claude-opus-5-5", atClient);
    await setStoredEffort("architect", "max");
    try {
      const words = await settingsWords({ write: "job_dial", dial: "effort", job: "architect", level: atClient, value: "high" });
      expect(words.effect).toBe(`The architect on ${client.name} starts at High effort from now on, not Max, except where a product sets one; a session already running keeps its effort.`);
      expect(words.diffLabel).toBe(`The architect's effort on ${client.name}`);
    } finally {
      await setStoredEffort("architect", null);
    }

    await setStoredModel("verify", "claude-opus-5-5", here);
    await setStoredEffort("verify", "high", here);
    const clear = await settingsWords({ write: "job_dial", dial: "effort", job: "verify", level: here, value: null });
    expect(clear.effect).toBe(`Every Verify on ${product.name} starts at the effort the Claude Code CLI picks from now on, not High; a session already running keeps its effort.`);
    expect(clear.rows).toEqual([
      { text: "High", change: "removed" },
      { text: "Auto", change: "added" },
    ]);
    expect(clear.undo).toBe(`Set every Verify's effort on ${product.name} back to High`);
  });
});
