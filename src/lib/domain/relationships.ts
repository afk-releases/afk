import type { Actor, RoleJob } from "./jobs";

/*
 * Relationships between a client's products, and the consultations on
 * their changes (AFK-2428, AFK-2429): the architect's topic, in a slice of
 * its own so a change to it reaches only the modules that use it
 * (AFK-14389). Moved unchanged from `sessions.ts`.
 */

/** What a relationship between two products gives (AFK-2428). */
export const RELATIONSHIP_KINDS = ["api", "data", "hosting", "access", "other"] as const;

export type RelationshipKind = (typeof RELATIONSHIP_KINDS)[number];

/** Each kind as the page and the Inbox name it. */
export const RELATIONSHIP_KIND_LABEL: Record<RelationshipKind, string> = {
  api: "API",
  data: "Data",
  hosting: "Hosting",
  access: "Access",
  other: "Other",
};

/**
 * The roles a relationship of this kind is consulted with (AFK-2428): the
 * architect always, the ops manager on hosting, the Security lead on access
 * and data. A record may name others beside them.
 */
export function relationshipRoles(kind: RelationshipKind, others: readonly RoleJob[] = []): RoleJob[] {
  const roles: RoleJob[] = ["architect"];
  if (kind === "hosting") roles.push("ops_manager");
  if (kind === "access" || kind === "data") roles.push("security_lead");
  for (const r of others) if (!roles.includes(r)) roles.push(r);
  return roles;
}

/**
 * One relationship between two products of a client (AFK-2428, P3 of
 * AFK-2399's plan): what the provider gives the consumer. Written only by an
 * accepted Architecture change, `product_relationships`.
 */
export interface Relationship {
  id: string;
  providerId: string;
  consumerId: string;
  kind: RelationshipKind;
  /** What crosses, in a line. */
  crosses: string;
  /** Where it is defined: a repo path or a URL; empty where none is named. */
  contract: string;
  /** Path globs in the provider's repos whose change touches it. */
  evidence: string[];
  /** The roles consulted on it, the kind's own first. */
  roles: RoleJob[];
  /** The product whose architect recorded it: the provider's, or the consumer's where the provider had none. */
  recordedBy: string;
  amendmentId: string | null;
  acceptedAt: string;
  /** The person whose Accept wrote it, and their name then; null where no person did. */
  acceptedBy: Actor | null;
  /** Which ref counts as a release, where the provider is unmanaged and its contract is watched (AFK-2660); null where it isn't. */
  release: RelationshipRelease | null;
  /** The release the consumer is on, where a release ref is named. */
  pin: RelationshipPin | null;
  /** What the contract sweep last read in the provider's mirror (AFK-2660), and whom it woke. */
  watch: RelationshipWatch | null;
  /** What the consumer's architect last said a release means. */
  releaseRead: RelationshipReleaseRead | null;
}

/**
 * Which ref of an unmanaged provider's mirrored repo counts as a release
 * (AFK-2660, U12 of AFK-2418's plan): its default branch, where only a
 * commit that changes the contract's path counts, or tags matching a glob,
 * ordered by version as git's `v:refname` orders them.
 */
export type RelationshipRelease = { repo: string; ref: "main" } | { repo: string; ref: "tags"; pattern: string };

/**
 * The release a consumer is on: a tag, or a commit of the provider's
 * default branch. The relationship's write names the first; the consumer's
 * architect moves it, naming the consumer's commit and the file that shows
 * the new version (`commit` and `file`, null on the write's own pin).
 */
export interface RelationshipPin {
  release: string;
  commit: string | null;
  file: string | null;
  at: string;
}

/** The newest release the sweep read past or at the pin, with the ones between, and the release it last woke the consumer's architect for. */
export interface RelationshipWatch {
  newest: string;
  newestAt: string;
  /** The releases past the pin before the newest, oldest first. */
  between: string[];
  /** Whether the newest is past the pin. */
  past: boolean;
  /** Whether the contract's path changed from the pin to the newest; null where it couldn't be read. */
  contractChanged: boolean | null;
  wokeFor: string | null;
  wokeAt: string | null;
}

/** What the consumer's architect said a release means: a phrase that follows "the <consumer> architect". */
export interface RelationshipReleaseRead {
  release: string;
  finding: string;
  at: string;
}

/**
 * A relationship write an Architecture change carries (AFK-2428): `set`
 * records it, or edits the one already recorded for its provider, consumer
 * and kind; `remove` takes that one away. Checked as drafted, applied by
 * the change's Accept in the same transaction as its text.
 */
export type RelationshipWrite =
  | {
      action: "set";
      providerId: string;
      consumerId: string;
      kind: RelationshipKind;
      crosses: string;
      contract: string;
      evidence: string[];
      /** Every role consulted, the kind's own included. */
      roles: RoleJob[];
      /**
       * Which ref counts as a release (AFK-2660): null takes it away; absent
       * (as on a write drafted before it) leaves what is recorded.
       */
      release?: RelationshipRelease | null;
      /** The consumer's first pin, with a release ref; absent keeps the one recorded. */
      pin?: string;
    }
  | { action: "remove"; providerId: string; consumerId: string; kind: RelationshipKind };

/** A relationship as a page or a tool shows it: each end by name. */
export interface RelationshipView extends Relationship {
  provider: { id: string; name: string; slug: string };
  consumer: { id: string; name: string; slug: string };
}

/**
 * A client's landscape (AFK-2433): its products, and the accepted
 * relationships among them, as *How its products connect* on its Overview
 * draws them. A person is sent only the products they read, and only the
 * relationships whose both ends they read.
 */
export interface ClientLandscape {
  /**
   * `managed` is false on a product another team runs (AFK-2661), which the
   * drawing outlines dashed, and `team` names that team (AFK-14305); both
   * absent on one afk runs.
   */
  products: { id: string; name: string; slug: string; archived: boolean; managed?: false; team?: string }[];
  relationships: RelationshipView[];
}

/** What a role consulted on a relationship's change answers (AFK-2429). */
export const CONSULT_VERDICTS = ["agree", "object"] as const;

export type ConsultVerdict = (typeof CONSULT_VERDICTS)[number];

/**
 * One role a consultation asked, on the product at the relationship's other
 * end (AFK-2429): `asked` holds the consultation until it gives its verdict;
 * `off` (not taking questions there) and `unreachable` (on, and the question
 * couldn't reach it) hold nothing, and the card says nobody was asked.
 */
export interface ConsultationAsk {
  productId: string;
  productName: string;
  role: RoleJob;
  state: "asked" | "off" | "unreachable";
  verdict: ConsultVerdict | null;
  words: string | null;
  askedAt: string;
  answeredAt: string | null;
}

/** A relationship by its key, as a consultation on a touching change names it. */
export interface RelationshipKey {
  providerId: string;
  consumerId: string;
  kind: RelationshipKind;
}

/**
 * A consultation (AFK-2429, P4 of AFK-2399's plan): the roles on the other
 * side of a relationship asked before its change reaches the user. About an
 * Architecture change's relationship writes (`amendment`), bound to the
 * amendment once filed, or about a change touching recorded relationships
 * without changing them (`change`), recorded against its todo and branch so
 * its Verify reads it.
 */
export interface Consultation {
  id: string;
  /** The product whose architect asks. */
  productId: string;
  sessionId: string | null;
  subject: "amendment" | "change";
  /** What changes and why, as the asker put it to each role. */
  what: string;
  writes: RelationshipWrite[];
  touches: RelationshipKey[];
  todoId: string | null;
  branch: string | null;
  amendmentId: string | null;
  createdAt: string;
  asks: ConsultationAsk[];
}

/** Whether every role a consultation reached has answered. */
export function consultationAnswered(c: Pick<Consultation, "asks">): boolean {
  return c.asks.every((a) => a.state !== "asked" || a.verdict !== null);
}
