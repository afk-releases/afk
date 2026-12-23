import type { Actor } from "./jobs";
import type { ArtefactPlace } from "./documents";

/**
 * An artefact's version published to its client's Confluence (AFK-14487,
 * the Security standard's *Routes*, an artefact's review link and its
 * publishing): each press, and the page afk made for the artefact.
 */

/** How a press stands: the claim while afk writes, then published or refused. */
export type PublishState = "publishing" | "published" | "refused";

/** One press of Publish to Confluence. */
export interface ArtefactPublish {
  id: string;
  documentId: string;
  version: number;
  place: ArtefactPlace;
  state: PublishState;
  /** The page it wrote, once Confluence made or took it. */
  pageId: string | null;
  /** The page's version in Confluence once afk wrote it. */
  pageVersion: number | null;
  /** Why it was refused, in afk's words or Confluence's. */
  words: string | null;
  by: Actor | null;
  at: string;
  endedAt: string | null;
  /** The edit someone made in Confluence that refused it, where one did (AFK-14492). */
  edit: ConfluenceEdit | null;
  /** Where it took over a page someone made by hand, the page's Confluence version it wrote over (AFK-14937). */
  replacedPageVersion: number | null;
}

/** How a person decided an edit made in Confluence: taken into a version of the artefact, or turned down. */
export type EditDecision = { kind: "taken"; version: number; by: Actor; at: string } | { kind: "turned_down"; by: Actor; at: string };

/**
 * An edit someone made in Confluence to the page afk published (AFK-14492),
 * as a refused publish read it: the page's Confluence version then, who made
 * it and when, the artefact's version afk had published there, and the page
 * read back as markdown, null where it couldn't be. It is the client's
 * words, to read as data. Once a person decides it, a later publish may
 * write over the page while it stands at that version.
 */
export interface ConfluenceEdit {
  /** The press that read it, which a decision names. */
  publishId: string;
  pageVersion: number;
  by: string | null;
  at: string | null;
  /** The artefact's version afk had published to the page, which the edit is read against. */
  base: number | null;
  body: string | null;
  decision: EditDecision | null;
}

/** The page afk made in Confluence for an artefact: found by the artefact, never by its title. */
export interface ArtefactPage {
  pageId: string;
  url: string;
  /** The site and space it is in: `acme.atlassian.net/ARCH`. */
  place: string;
  /** The id of the page it sits under. */
  parent: string;
  /** That page's title, as a publish's check of the parent read it; null where none has yet. */
  parentTitle: string | null;
  title: string;
  /** The artefact's version afk last published there; null where a publish made the page and stopped before it ended. */
  documentVersion: number | null;
  /** The page's own version in Confluence as afk last wrote it. */
  pageVersion: number | null;
}

/**
 * A page someone made by hand that an artefact takes over (AFK-14937), as
 * afk reads it before writing it: its Confluence version, title, who made
 * it, who last changed it and when, and where it sits.
 */
export interface HandPage {
  pageId: string;
  version: number;
  title: string;
  space: string;
  /** The id of the page it sits under, null where it sits at the space's top. */
  parent: string | null;
  createdBy: string | null;
  editedBy: string | null;
  editedAt: string | null;
  url: string;
}

/**
 * The page a person's Merge first read (AFK-14937): the page as it stood,
 * its body as markdown, and who pressed it and when. It is the client's
 * words, to read as data.
 */
export interface PageRead {
  pageId: string;
  pageVersion: number;
  title: string;
  createdBy: string | null;
  editedBy: string | null;
  editedAt: string | null;
  body: string;
  by: Actor | null;
  at: string;
}

/** A page another artefact of the client, or afk's own wiki, already records, refused at the record (AFK-14937). */
export class PageHeld extends Error {
  constructor(
    readonly pageId: string,
    readonly documentId: string | null,
  ) {
    super(`afk already writes page ${pageId} for ${documentId ? "another artefact" : "afk's own wiki"}, so this artefact can't take it over`);
  }
}
