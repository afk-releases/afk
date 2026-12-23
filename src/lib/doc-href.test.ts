// Where a document is read, given only the document. Every `[text](doc:<id>)`
// link in the store resolves through here, so an owner this function does not
// know is a link that goes nowhere — TODO-128 was the missing todo branch.
// The list of owners is closed and lives in DocMeta; this file is the
// assertion that the two have not drifted apart again.

import { describe, expect, it } from "vitest";
import type { DocMeta } from "@/lib/domain/documents";
import { docOwnerHref } from "@/lib/doc-href";

type Owner = Exclude<
  {
    [K in keyof DocMeta]-?: DocMeta[K] extends string | null ? K : never;
  }[keyof DocMeta],
  // roleJob rides beside product_id/client_id (AFK-374) rather than being a
  // resolution target of its own — a role-owned doc's href still resolves
  // through its productId or clientId, so it is not one of the owners this
  // test enumerates.
  "title" | "folder" | "createdAt" | "updatedAt" | "id" | "creatorSessionId" | "roleJob" | "acceptedAt"
>;

/** A doc owned by exactly one thing, which is the only shape the store makes. */
function docOwnedBy(owner: Owner, ownerId: string): DocMeta {
  return {
    acceptedAt: null,
    id: "doc-1",
    productId: null,
    clientId: null,
    todoId: null,
    sessionId: null,
    creatorSessionId: null,
    roleJob: null,
    record: false,
    plan: false,
    artefact: false,
    [owner]: ownerId,
    title: "The seam",
    description: "",
    folder: "",
    createdAt: "2026-08-28T00:00:00.000Z",
    updatedAt: "2026-08-28T00:00:00.000Z",
  };
}

/** The path a browser would actually go to, without the query. */
function pathOf(href: string): string {
  return new URL(href, "http://localhost").pathname;
}

describe("docOwnerHref", () => {
  it.each([
    // AFK-834: a product's or a client's Docs, named by the owner's slug.
    ["productId", "afk", "/p/afk-slug/docs"],
    ["clientId", "personal", "/c/personal-slug/docs"],
    ["todoId", "TODO-128", "/todos/TODO-128"],
    // AFK-156: an exploration has no page, and its document names only the
    // session, so the link goes to the resolver that knows where it runs.
    ["sessionId", "a52f2852", "/sessions/a52f2852"],
  ] as [Owner, string, string][])("sends a %s-owned doc to %s", (owner, id, path) => {
    const href = docOwnerHref(docOwnedBy(owner, id), `${id}-slug`)!;
    expect(pathOf(href)).toBe(path);
  });

  // The link has to arrive with the document open, not merely at the page
  // that could open it — which is what ?doc= says, everywhere.
  it("names the document in the query, whichever owner it is", () => {
    for (const owner of ["productId", "clientId", "todoId", "sessionId"] as Owner[]) {
      const href = docOwnerHref(docOwnedBy(owner, "x"), "x")!;
      expect(new URL(href, "http://localhost").searchParams.get("doc")).toBe("doc-1");
    }
  });

  // A path names a product or a client by slug, and a document carries only
  // its owner's id: a caller without the slug sends the link through the
  // resolver, which looks it up, rather than guessing a path.
  it("goes through the resolver for a product's or a client's doc when the slug is not known", () => {
    expect(docOwnerHref(docOwnedBy("productId", "afk"))).toBe("/docs/doc-1");
    expect(docOwnerHref(docOwnedBy("clientId", "personal"))).toBe("/docs/doc-1");
  });

  it("escapes an owner id rather than letting it forge a path", () => {
    const href = docOwnerHref(docOwnedBy("todoId", "a/b?c=d"))!;
    expect(pathOf(href)).toBe("/todos/a%2Fb%3Fc%3Dd");
  });
});
