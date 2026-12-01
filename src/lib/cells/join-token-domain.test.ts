import { describe, expect, it, vi } from "vitest";
import { addCell, cellsNamingWildcardDomain, cellWildcardDomain, forgetCell, nameCellWildcardDomain } from "../store/bound/cells";
import { cellWildcard } from "./coordinator";
import { setKubeForTests, type Kube } from "./kube";
import { mintJoinToken, readJoinToken } from "./tokens";
import { mintJoinTokenNaming } from "./wildcard-domain";

// Add a cell… names the domain a cell's wildcard is for (AFK-7716), stored by the id its join token carries.
const ask = async (body?: unknown) => {
  const { POST } = await import("@/app/api/cells/join-tokens/route");
  return POST(new Request("http://hub/api/cells/join-tokens", { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
};

const cellOf = async (res: Response): Promise<string> => {
  const read = readJoinToken(((await res.json()) as { token: string }).token);
  if ("refused" in read) throw new Error(read.refused);
  return read.cellId;
};

describe("a join token's wildcard domain (AFK-7716)", () => {
  it("stores the domain an Admin names against the token's cell, and none where none is named", async () => {
    const named = await ask({ wildcardDomain: " named.join.example.com " });
    expect(named.status).toBe(200);
    expect(await cellWildcardDomain(await cellOf(named))).toBe("named.join.example.com");
    for (const body of [undefined, {}, { wildcardDomain: "" }]) {
      const res = await ask(body);
      expect(res.status).toBe(200);
      expect(await cellWildcardDomain(await cellOf(res))).toBeNull();
    }
  });

  it("refuses a domain that isn't one, and one a joined cell already holds", async () => {
    for (const wildcardDomain of ["Not A Domain", "*.wild.example.com", "nodots", 7]) {
      expect((await ask({ wildcardDomain })).status).toBe(400);
    }
    const first = await ask({ wildcardDomain: "held.join.example.com" });
    await addCell(await cellOf(first), "Held");
    const again = await ask({ wildcardDomain: "held.join.example.com" });
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toMatch(/already named held\.join\.example\.com/);
  });
});

describe("install.sh's join token with a wildcard domain (AFK-7716)", () => {
  const domains = async () => ({ cellsNamingWildcardDomain, nameCellWildcardDomain });

  it("stores the domain on the minted token's cell, so the joined cell is handed the domain's wildcard", async () => {
    vi.stubEnv("AFK_CELL_WILDCARD_DOMAINS", "script.join.example.com");
    setKubeForTests({
      async get(p: string) {
        return p.endsWith("/secrets/cell-wildcard-script-join-example-com")
          ? { data: { "tls.crt": Buffer.from("BY-DOMAIN").toString("base64"), "tls.key": Buffer.from("KEY").toString("base64") } }
          : null;
      },
      async create() {
        return {};
      },
      async remove() {},
    } as Kube);
    try {
      const minted = await mintJoinTokenNaming(domains, " script.join.example.com ", mintJoinToken);
      if ("refused" in minted) throw new Error(minted.refused);
      const read = readJoinToken(minted.token);
      if ("refused" in read) throw new Error(read.refused);
      expect(await cellWildcardDomain(read.cellId)).toBe("script.join.example.com");
      await addCell(read.cellId, "Rehearsal cell");
      expect(await cellWildcard(read.cellId)).toEqual({ certificate: "BY-DOMAIN", key: "KEY" });

      // The next bring-up, while the last cell is still joined, is refused with no token; once it is forgotten, it is minted.
      const mint = vi.fn(mintJoinToken);
      expect(await mintJoinTokenNaming(domains, "script.join.example.com", mint)).toEqual({ refused: expect.stringMatching(/already named script\.join\.example\.com/), code: 1 });
      expect(mint).not.toHaveBeenCalled();
      await forgetCell(read.cellId);
      expect(await mintJoinTokenNaming(domains, "script.join.example.com", mint)).toHaveProperty("token");
    } finally {
      vi.unstubAllEnvs();
      setKubeForTests(null);
    }
  });

  it("mints with no domain where none is given, and refuses one that isn't a domain without opening the store", async () => {
    const store = vi.fn(domains);
    const plain = await mintJoinTokenNaming(store, undefined, mintJoinToken);
    if ("refused" in plain) throw new Error(plain.refused);
    const read = readJoinToken(plain.token);
    if ("refused" in read) throw new Error(read.refused);
    expect(await cellWildcardDomain(read.cellId)).toBeNull();
    expect(await mintJoinTokenNaming(store, "Not A Domain", mintJoinToken)).toEqual({ refused: expect.stringMatching(/no domain/), code: 2 });
    expect(store).not.toHaveBeenCalled();
  });
});
