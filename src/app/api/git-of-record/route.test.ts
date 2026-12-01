import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { GitHubAppSecret } from "@/lib/git-of-record";
import { listAllConnections } from "@/lib/store/bound/connections";
import { createProduct, createProductRepo } from "@/lib/store/bound/products";

/**
 * The look of afk's GitHub App's row under Apps and integrations (AFK-5336,
 * AFK-9812): it answers from the reading the server holds while GitHub is
 * held, and the row's return to its tab (`?refresh=1`) does too, with the
 * fresh reading landing off the look. A reading that lands off the look is
 * waited for, never given a fixed time, since a loaded runner outlasts one.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const app: GitHubAppSecret = {
  appId: 42,
  slug: "afk-test",
  name: "afk-test",
  htmlUrl: "https://github.com/apps/afk-test",
  clientId: null,
  owner: "fixture-owner",
  pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  createdAt: "2026-10-09T00:00:00.000Z",
};

vi.mock("@/lib/git-of-record", async (actual) => ({ ...(await actual<typeof import("@/lib/git-of-record")>()), readAppReady: async () => app }));

const { GET } = await import("./route");
const { forgetInstallations, READING_HOLD_MS } = await import("@/lib/git-of-record");
const { appInstallsMoved } = await import("@/lib/connections/app-move");

/** GitHub with each listing of installations held until `release()`, reaching these repos; `calls` counts the listings. */
function heldGitHub(repos: string[], status = 200) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let calls = 0;
  const fetch = async (input: string) => {
    const url = String(input).replace("https://api.github.com", "");
    if (url.startsWith("/app/installations?")) {
      calls++;
      await held;
      if (status !== 200) return Response.json({ message: "Bad credentials" }, { status });
      return Response.json([{ id: 1, account: { login: "fixture-owner" }, repository_selection: "selected" }]);
    }
    if (url.startsWith("/app/installations/1/access_tokens")) {
      return Response.json({ token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    }
    if (url.startsWith("/installation/repositories")) return Response.json({ repositories: repos.map((name) => ({ name })) });
    return Response.json({}, { status: 404 });
  };
  vi.stubGlobal("fetch", fetch);
  return { release, calls: () => calls };
}

const look = async (query = "") => (await GET(new Request(`http://x/api/git-of-record${query}`))).json();
const settle = () => new Promise((r) => setTimeout(r, 20));
/** Looks again until `ready` holds of the look, and answers that look. */
const lookUntil = (ready: (body: Awaited<ReturnType<typeof look>>) => void, query = "") =>
  vi.waitFor(async () => {
    const body = await look(query);
    ready(body);
    return body;
  });

beforeAll(async () => {
  const product = await createProduct("Git of record looks");
  await createProductRepo(product.id, "line", { remoteUrl: "git@github.com:fixture-owner/line.git" });
  await createProductRepo(product.id, "deck", { remoteUrl: "git@github.com:fixture-owner/deck.git" });
  // The move a hub runs at boot: a look only starts it, off the request, so a look that ran it would read no connection yet.
  heldGitHub(["line"]).release();
  await appInstallsMoved();
  expect((await listAllConnections()).filter((c) => c.tool === "github-app").map((c) => c.installationId)).toEqual([1]);
  vi.unstubAllGlobals();
  forgetInstallations();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  forgetInstallations();
});

const reached = (body: { repos: { repo: string; reached: boolean }[] }) => body.repos.filter((r) => r.reached).map((r) => r.repo).sort();

describe("GET /api/git-of-record", () => {
  it("answers a lapsed reading's look without waiting on GitHub, and shows the fresh reading once it lands", async () => {
    heldGitHub(["line"]).release();
    expect(reached(await look())).toEqual(["line"]);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + READING_HOLD_MS + 1 });
    const gh = heldGitHub(["line", "deck"]);
    const first = await look();
    expect(first).toMatchObject({ refreshing: true, error: null });
    expect(reached(first)).toEqual(["line"]);
    gh.release();
    const after = await lookUntil((body) => expect(body.refreshing).toBe(false));
    expect(reached(after)).toEqual(["deck", "line"]);
    expect(gh.calls()).toBe(1);
  });

  it("answers the card's return to its tab from the kept reading, while the fresh one lands off the look", async () => {
    heldGitHub(["line"]).release();
    await look();
    const gh = heldGitHub(["line", "deck"]);
    const [a, b] = await Promise.all([look("?refresh=1"), look("?refresh=1")]);
    for (const body of [a, b]) {
      expect(body.refreshing).toBe(true);
      expect(reached(body)).toEqual(["line"]);
    }
    expect(gh.calls()).toBe(1);
    gh.release();
    expect(reached(await lookUntil((body) => expect(body.refreshing).toBe(false)))).toEqual(["deck", "line"]);
  });

  it("says when its reading was taken, and still draws it beside GitHub's refusal once it is past its hold", async () => {
    heldGitHub(["line"]).release();
    const firstLook = await look();
    const readAt = firstLook.readAt;
    expect(Date.parse(readAt)).toBeLessThanOrEqual(Date.now());
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 40 * 60_000 });
    heldGitHub([], 401).release();
    // Each look past the hold starts another reading, so it waits on the refusal rather than on none in flight.
    const body = await lookUntil((b) => expect(b.error).toMatch(/GitHub said 401 Bad credentials/));
    expect(body.readAt).toBe(readAt);
    expect(reached(body)).toEqual(["line"]);
  });

  it("waits for GitHub's own answer on ?fresh=1, as the rulesets script reads it", async () => {
    heldGitHub(["line"]).release();
    await look();
    const gh = heldGitHub(["line", "deck"]);
    let answered = false;
    const fresh = look("?fresh=1").then((body) => ((answered = true), body));
    await settle();
    expect(answered).toBe(false);
    gh.release();
    expect(reached(await fresh)).toEqual(["deck", "line"]);
  });

  it("lists an owner the App is installed on that no product names, as GitHub's listing gives it, minting no token there (AFK-8605)", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input).replace("https://api.github.com", "");
      asked.push(url);
      if (url.startsWith("/app/installations?")) {
        return Response.json([
          { id: 1, account: { login: "fixture-owner" }, repository_selection: "selected" },
          { id: 2, account: { login: "unnamed-owner" }, repository_selection: "all" },
          { id: 3, account: { login: "chosen-owner" }, repository_selection: "selected" },
        ]);
      }
      if (url.startsWith("/app/installations/1/access_tokens")) {
        return Response.json({ token: "ghs_one", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
      }
      if (url.startsWith("/installation/repositories")) return Response.json({ repositories: [{ name: "line" }] });
      return Response.json({}, { status: 404 });
    });
    const body = await look();
    // Each with its installation's id and the client that holds it (AFK-9812): the move gave the named owner's to the product's client.
    expect(body.owners).toEqual([
      { owner: "fixture-owner", installed: true, id: 1, selection: "selected", repos: 1, names: ["fixture-owner/line"], client: { id: "personal", name: "Personal" } },
      { owner: "chosen-owner", installed: true, id: 3, selection: "selected", named: false, client: null },
      { owner: "unnamed-owner", installed: true, id: 2, selection: "all", named: false, client: null },
    ]);
    expect(asked.filter((u) => /installations\/[23]\//.test(u))).toEqual([]);
    expect(reached(body)).toEqual(["line"]);
  });

  it("shows an owner a product named after the reading once, under its name (AFK-8605)", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      const url = String(input).replace("https://api.github.com", "");
      if (url.startsWith("/app/installations?")) {
        return Response.json([{ id: 4, account: { login: "later-owner" }, repository_selection: "all" }]);
      }
      return Response.json({}, { status: 404 });
    });
    expect((await look()).owners).toContainEqual({ owner: "later-owner", installed: true, id: 4, selection: "all", named: false, client: null });
    const product = await createProduct("Named after the reading");
    await createProductRepo(product.id, "shop", { remoteUrl: "git@github.com:later-owner/shop.git" });
    const owners = (await look()).owners.filter((o: { owner: string }) => o.owner === "later-owner");
    expect(owners).toEqual([{ owner: "later-owner", installed: false }]);
  });
});
