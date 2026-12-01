import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { githubStandIn, type GitHubStandIn } from "./server";

/**
 * The GitHub stand-in (AFK-10410) reached as a client's code host: a
 * fixture connection only an Admin at All clients makes, its reach the
 * stand-in's origin and its credential a token there, and a product's use
 * of it reading the repo with that token, through the same connection code
 * a GitHub Enterprise Server's would take. Apart from `server.test.ts`,
 * since only this needs the store.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-stand-in-connection-"));
  for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
});

vi.mock("../../src/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../../src/lib/store/bound/clients")), ...(await import("../../src/lib/store/bound/products")), ...(await import("../../src/lib/store/bound/connections")) };
const { connectClient, useConnection } = await import("../../src/lib/connections/connect");

const tag = () => Math.random().toString(36).slice(2, 8);
let gh: GitHubStandIn;
let token: string;

beforeAll(async () => {
  gh = await githubStandIn();
  await gh.state.addRepo({ repo: "acme/app" });
  token = gh.state.addToken({ login: "afk-bot" });
});
afterAll(() => gh.close());

const reach = (credential: Record<string, string>) => ({ tool: "git" as const, reach: gh.origin, credential, lapsesAt: null });

describe("a fixture connection to the stand-in", () => {
  it("is made at All clients and read through by a product's use, with the token; refused elsewhere, and with a wrong token", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    await expect(connectClient(client.id, reach({ user: "x-access-token", token }), { personId: null })).rejects.toThrow(
      "A plain-HTTP fixture on this machine is an Admin at All clients' to add.",
    );
    const conn = await connectClient(client.id, reach({ user: "x-access-token", token }), { personId: null, fixtures: true });
    expect(conn).toMatchObject({ tool: "git", reach: gh.origin, fixture: true, identity: { kind: "unnamed", name: new URL(gh.origin).host } });

    const product = (await db.getProduct((await db.createProduct(`App ${tag()}`, { managed: false, clientId: client.id })).id))!;
    const before = gh.seen.length;
    const use = await useConnection(product, conn.id, { kind: "code", place: gh.gitUrl("acme/app"), public: false }, undefined, true);
    expect(use).toMatchObject({ connectionId: conn.id });
    // The use's check read the repo over git, with the token.
    expect(gh.seen.slice(before)).toContain("GET /acme/app.git/info/refs?service=git-upload-pack 200");

    const wrong = await connectClient(client.id, reach({ user: "x-access-token", token: "ghp_wrong" }), { personId: null, fixtures: true });
    await expect(useConnection(product, wrong.id, { kind: "code", place: gh.gitUrl("acme/app"), public: false }, undefined, true)).rejects.toThrow(/^The token can't read .*acme\/app\.git: 127\.0\.0\.1 said /);
  });
});
