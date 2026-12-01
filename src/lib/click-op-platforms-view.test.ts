// The Click-op platforms card's read (AFK-11817, rows C5 to C8 of
// AFK-11782's plan): a product's own declarations apart from its client's,
// a client's own and never its products', afk's own as a line each, and
// the line while Click ops or declared platforms are off.

import { describe, expect, it } from "vitest";
import { createClient } from "./store/bound/clients";
import { createProduct } from "./store/bound/products";
import { putDeclaredPlatform } from "./store/bound/click-op-platforms";
import { CLICK_OPS_OFF, DECLARED_OFF, setClickOps, setDeclaredPlatforms } from "./click-ops-switch";
import { clientPlatformsView, productPlatformsView } from "./click-op-platforms-view";
import { builtInLines } from "./click-op-platforms-words";

const declare = (name: string, at: { scope: "product" | "client"; id: string }, approvedByProductId: string) =>
  putDeclaredPlatform({
    name,
    at,
    signIn: `https://${name}.test/sign-in`,
    account: { url: `https://${name}.test/account`, read: { kind: "text", selector: "[data-account]" } },
    signOut: { url: `https://${name}.test/sign-out` },
    hosts: [
      { host: `${name}.test`, kind: "own" },
      { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET"], paths: ["/recaptcha/"] } },
    ],
    why: `Acting on ${name}`,
    proposedBy: "FIX-1",
    approvedByProductId,
  });

describe("the Click-op platforms card's read", () => {
  it("parts a product's own declarations from its client's, and a client's own from its products'", async () => {
    const client = await createClient("Fixture");
    const acme = await createProduct("Acme", { clientId: client.id });
    const globex = await createProduct("Globex", { clientId: client.id });
    await declare("boxoffice", { scope: "client", id: client.id }, acme.id);
    await declare("acmeshop", { scope: "product", id: acme.id }, acme.id);
    await declare("globexshop", { scope: "product", id: globex.id }, globex.id);

    const forAcme = await productPlatformsView(acme, "Fixture");
    expect(forAcme.own.map((p) => p.name)).toEqual(["acmeshop"]);
    expect(forAcme.client).toEqual({ name: "Fixture", platforms: [expect.objectContaining({ name: "boxoffice" })] });
    expect(forAcme.client!.platforms[0]).toEqual({
      name: "boxoffice",
      why: "Acting on boxoffice",
      hosts: [
        { host: "boxoffice.test", kind: "own" },
        { host: "www.google.com", kind: "challenge", inspect: { methods: ["GET"], paths: ["/recaptcha/"] } },
      ],
      account: "https://boxoffice.test/account",
      signOut: "https://boxoffice.test/sign-out",
      proposedBy: "FIX-1",
      approverId: acme.id,
      approvedBy: "Acme",
      approvedAt: expect.any(String),
    });

    const forClient = await clientPlatformsView(client.id);
    expect(forClient.own.map((p) => p.name)).toEqual(["boxoffice"]);
    expect(forClient.client).toBeNull();
  });

  it("says Click ops are off before declared platforms, and nothing while both are on (C8)", async () => {
    const client = await createClient("Fixture switches");
    await setClickOps(false);
    expect((await clientPlatformsView(client.id)).off).toBe(CLICK_OPS_OFF);
    await setClickOps(true);
    await setDeclaredPlatforms(false);
    expect((await clientPlatformsView(client.id)).off).toBe(DECLARED_OFF);
    await setDeclaredPlatforms(true);
    expect((await clientPlatformsView(client.id)).off).toBeNull();
  });
});

describe("afk's own platforms as the card's fold words them (C6)", () => {
  it("words each built-in, with those afk's browser doesn't offer said so", () => {
    expect(builtInLines({})).toEqual([
      "GitHub: github.com · github.githubassets.com · avatars.githubusercontent.com",
      "Vercel: vercel.com · assets.vercel.com",
      "AWS: the hosts of your access portal and its region, which each click op names · not offered in afk's browser until afk reads its account",
      "Azure: portal.azure.com · login.microsoftonline.com · aadcdn.msauth.net · hosting.portal.azure.net · reactblade.portal.azure.net · not offered in afk's browser until afk reads its account",
    ]);
  });

  it("adds the stand-in on a copy that serves it", () => {
    expect(builtInLines({ AFK_TIER: "1" }).at(-1)).toBe("Stand-in: this copy's own pages under /stand-in/, on a copy alone");
    expect(builtInLines({ AFK_TIER: "1" })).toHaveLength(5);
  });
});
