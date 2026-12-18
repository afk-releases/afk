import { z } from "zod";
import { artefactPlaceOf } from "../store/bound/doc-versions";
import { artefactPageOf } from "../store/bound/artefact-publishes";
import { PAGE_ID, SPACE_KEY } from "../connections/confluence";
import { movedRefusal, spaceOfPage } from "../artefact-publish";
import type { ArtefactPlace } from "../domain/documents";

/**
 * Where an artefact goes in its client's Confluence (AFK-14487, the
 * Security standard's *Routes*, an artefact's publishing): a space's key and
 * the id of the page it goes under, on the site its product's publish use
 * names. The session writing the artefact chooses it, anywhere that site's
 * account can write, and may change it until the artefact's first publish.
 * afk keeps exactly those two, never a URL or a host.
 */

const CONFLUENCE_HINT =
  "On an artefact only: where it goes in the client's Confluence when an Admin of the product publishes it, as `{ space, parent }`: the space's key (`ARCH`) and the id of the page it goes under (the digits in that page's address). Set the place the client's documentation calls for. Left out, the version keeps the place the one before named; null clears it. Once the artefact is published its place is fixed, and a write naming another is refused.";

/** `confluence`, as create_doc, edit_doc and update_doc take it. */
export const confluenceField = {
  confluence: z
    .object({ space: z.string().min(1).max(255), parent: z.string().min(1).max(20) })
    .nullable()
    .optional()
    .describe(CONFLUENCE_HINT),
};

/** A place as a write names it, checked: a space's key and a page's id, each as Confluence writes one. */
function checked(named: ArtefactPlace): ArtefactPlace {
  const place = { space: named.space.trim(), parent: named.parent.trim() };
  if (!SPACE_KEY.test(place.space)) throw new Error(`${named.space} is not a Confluence space's key: name it as the space's address does, such as ARCH. Nothing was written.`);
  if (!PAGE_ID.test(place.parent)) throw new Error(`${named.parent} is not a Confluence page's id: name the parent page by the digits in its address. Nothing was written.`);
  return place;
}

/** A write's clear of the place, as the JSON its version keeps: refused once afk has published the artefact's page. */
function cleared(page: { pageId: string } | null): string {
  if (page) throw new Error(`afk published this artefact as page ${page.pageId}, so its place in Confluence is fixed and can't be cleared. Nothing was written.`);
  return "{}";
}

/**
 * The place an artefact's write names, checked, as the JSON its version
 * keeps: undefined where it names none, `{}` where it clears it. Refused off
 * an artefact, and, once afk has published the artefact's page, any place
 * but the page's own, a clear included, naming the page.
 */
export async function placeFor(doc: { id: string | null; artefact: boolean }, named: ArtefactPlace | null | undefined): Promise<string | undefined> {
  if (named === undefined) return undefined;
  if (!doc.artefact) throw new Error("confluence is an artefact's alone: only an artefact is published to the client's Confluence. Nothing was written.");
  const page = doc.id ? await artefactPageOf(doc.id) : null;
  if (named === null) return cleared(page);
  const place = checked(named);
  if (movedRefusal(page, place)) {
    throw new Error(`afk published this artefact as page ${page!.pageId}, under page ${page!.parent} in space ${spaceOfPage(page!)}, so its place in Confluence is fixed and can't move to page ${place.parent} in space ${place.space}. Nothing was written.`);
  }
  return JSON.stringify(place);
}

/** An artefact's read with the place in Confluence its version records, at `version` where given; any other document as it came. */
export async function withPlace<T extends { artefact: boolean }>(read: T, id: string, version?: number): Promise<T & { confluence?: ArtefactPlace }> {
  if (!read.artefact) return read;
  const place = await artefactPlaceOf(id, version);
  return place ? { ...read, confluence: place } : read;
}
