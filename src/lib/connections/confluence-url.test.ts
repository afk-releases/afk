import { describe, expect, it } from "vitest";
import { shortLinkId, wikiAddress, wikiAddressPath } from "./confluence-url";

/**
 * AFK-10334. A Confluence page's address as `read_wiki_page` takes one by
 * `url`: each form Confluence gives a page, a short link decoded in
 * Confluence's own alphabet and never followed, and the link targets
 * AFK-10318 writes into page text.
 */

const SITE = "acme.atlassian.net";

describe("a page's address (criterion 1)", () => {
  it("reads each form Confluence gives a page, with its site", () => {
    expect(wikiAddress(`https://${SITE}/wiki/spaces/OPS/pages/201/Release+runbook`)).toEqual({ site: SITE, which: { id: "201" }, path: "OPS/pages/201/Release runbook" });
    expect(wikiAddress(`https://${SITE}/wiki/spaces/OPS/pages/201`)).toEqual({ site: SITE, which: { id: "201" }, path: "OPS/pages/201" });
    expect(wikiAddress(`https://${SITE}/wiki/pages/viewpage.action?pageId=201`)).toEqual({ site: SITE, which: { id: "201" }, path: "pages/viewpage.action?pageId=201" });
    expect(wikiAddress(`https://${SITE}/wiki/x/yQ`)).toEqual({ site: SITE, which: { id: "201" }, path: "x/yQ" });
    expect(wikiAddress(`https://${SITE}/wiki/display/OPS/Release+runbook`)).toEqual({ site: SITE, which: { space: "OPS", title: "Release runbook" }, path: "OPS/Release runbook" });
    expect(wikiAddress(`https://${SITE}/wiki/display/OPS/Release%20runbook%20%28v2%29`)).toMatchObject({ which: { space: "OPS", title: "Release runbook (v2)" } });
  });

  it("takes an address without its scheme, a host in capitals, and a fragment or query it doesn't need", () => {
    expect(wikiAddress(`ACME.atlassian.net/wiki/spaces/OPS/pages/201#steps`)).toEqual({ site: SITE, which: { id: "201" }, path: "OPS/pages/201" });
    expect(wikiAddress(`https://${SITE}/wiki/spaces/OPS/pages/201/Release+runbook?focusedCommentId=9`)).toMatchObject({ which: { id: "201" } });
  });

  it("reads an address given as a path alone, with no site", () => {
    expect(wikiAddress("/wiki/spaces/OPS/pages/201")).toEqual({ site: null, which: { id: "201" }, path: "OPS/pages/201" });
    expect(wikiAddress("/wiki/x/yQ")).toEqual({ site: null, which: { id: "201" }, path: "x/yQ" });
  });

  it("reads the link targets page text carries, with no site", () => {
    expect(wikiAddress("confluence:OPS/Release rollback (v2)")).toEqual({ site: null, which: { space: "OPS", title: "Release rollback (v2)" }, path: "OPS/Release rollback (v2)" });
    // The first `/` ends the space, so a title holding one stays whole.
    expect(wikiAddress("confluence:OPS/CI/CD runbook")).toMatchObject({ which: { space: "OPS", title: "CI/CD runbook" } });
    expect(wikiAddress("confluence:12345")).toEqual({ site: null, which: { id: "12345" }, path: "12345" });
  });

  it("takes a target in the angle brackets page text writes it in, as it takes the bare one (AFK-12391)", () => {
    expect(wikiAddress("<confluence:TWD/Desk guides>")).toEqual(wikiAddress("confluence:TWD/Desk guides"));
    expect(wikiAddress(" <confluence:12345> ")).toEqual({ site: null, which: { id: "12345" }, path: "12345" });
    expect(wikiAddress(`<https://${SITE}/wiki/display/OPS/Release runbook>`)).toEqual({ site: SITE, which: { space: "OPS", title: "Release runbook" }, path: "OPS/Release runbook" });
    expect(wikiAddressPath("<confluence:TWD/Desk guides>")).toBe("TWD/Desk guides");
    expect(wikiAddressPath("<confluence:TWD>")).toBe("confluence:TWD");
    // Only one whole pair is taken off, so a bracket inside an address still refuses it.
    expect(wikiAddress("<<confluence:TWD/Desk guides>>")).toHaveProperty("refused");
    expect(wikiAddress("<confluence:TWD/Desk guides")).toHaveProperty("refused");
  });

  it("refuses what names no page, in words naming the forms it takes", () => {
    for (const url of ["confluence:OPS", "confluence:/Title", "confluence:OPS/", `https://${SITE}/wiki/spaces/OPS/overview`, `https://${SITE}/wiki/spaces/OPS/pages/abc`, `https://${SITE}/wiki/pages/viewpage.action?pageId=x`, "ftp://acme.atlassian.net/wiki/x/yQ", "http://[", `https://${SITE}/wiki/display/OPS`]) {
      const said = wikiAddress(url);
      expect(said, url).toHaveProperty("refused");
      expect((said as { refused: string }).refused).toContain("is not the address of a Confluence page: read_wiki_page takes /wiki/spaces/KEY/pages/ID");
    }
  });
});

describe("a short link (criterion 2)", () => {
  it("decodes as the page id, little-endian, in Confluence's alphabet rather than base64url", () => {
    expect(shortLinkId("Fc1bBw")).toBe("123456789");
    // Trailing A's dropped, as Confluence writes a 4-byte id in 5 characters.
    expect(shortLinkId("0-TJU")).toBe("1355412691");
    expect(shortLinkId("LAE")).toBe("300");
    // `-` is base64's `/` and `_` its `+`: base64url would read these as each other.
    expect(shortLinkId("-w")).toBe("255");
    expect(shortLinkId("_w")).toBe("251");
    // Its `=` padding, where a link keeps it, is dropped.
    expect(shortLinkId("0-TJU=")).toBe("1355412691");
  });

  it("is refused where its code doesn't decode, and never followed", () => {
    for (const code of ["", "A", "AAAA", "ab.c", "a/b", "////////////", "___________"]) expect(shortLinkId(code), code).toBeNull();
    expect(wikiAddress(`https://${SITE}/wiki/x/A`)).toEqual({ refused: `https://${SITE}/wiki/x/A is a short link whose code A doesn't decode to a page's id, so afk didn't follow it.` });
  });
});

describe("the row's path (criterion 6)", () => {
  it("is the address from the space key on, decoded, or the address as given where it names no page", () => {
    expect(wikiAddressPath(`https://${SITE}/wiki/spaces/OPS/pages/123/Release+runbook`)).toBe("OPS/pages/123/Release runbook");
    expect(wikiAddressPath(`https://${SITE}/wiki/x/AbCd`)).toBe("x/AbCd");
    expect(wikiAddressPath("confluence:OPS/Release rollback")).toBe("OPS/Release rollback");
    expect(wikiAddressPath(`https://${SITE}/wiki/x/AAAA`)).toBe("x/AAAA");
    expect(wikiAddressPath(`https://${SITE}/wiki/spaces/OPS/overview`)).toBe("spaces/OPS/overview");
    expect(wikiAddressPath(" https://globex.localhost ")).toBe("https://globex.localhost");
    expect(wikiAddressPath("confluence:OPS")).toBe("confluence:OPS");
  });
});
