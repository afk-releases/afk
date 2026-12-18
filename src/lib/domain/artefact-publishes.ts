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
