import { describe, expect, it } from "vitest";
import { createClient, getClient, listClients, updateClient } from "@/lib/store/bound/clients";
import { clientSlug } from "./client-slug";

describe("clientSlug", () => {
  it("is the name made a path segment, suffixed past a taken one", () => {
    expect(clientSlug("Acme Limited", [])).toBe("acme-limited");
    expect(clientSlug("Acme Limited", ["acme-limited"])).toBe("acme-limited-2");
    expect(clientSlug("Acme Limited", ["acme-limited", "acme-limited-2"])).toBe("acme-limited-3");
  });
});

/* AFK-829: a client is born with its slug, unique, and keeps it through a rename. */
describe("a client's slug", () => {
  it("is minted at creation, unique among clients, and frozen", async () => {
    const stamp = Date.now();
    const a = await createClient(`Acme ${stamp}`);
    const b = await createClient(`acme ${stamp}!`);
    expect(a.slug).toBe(`acme-${stamp}`);
    expect(b.slug).toBe(`acme-${stamp}-2`);
    await updateClient(a.id, { name: `Acme Renamed ${stamp}` });
    expect((await getClient(a.id))?.slug).toBe(`acme-${stamp}`);
    expect((await listClients()).find((c) => c.id === "personal")?.slug).toBe("personal");
  });
});
