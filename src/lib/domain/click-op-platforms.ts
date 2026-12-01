/**
 * Click-op platforms a product or a client declares (AFK-11816, AFK-11782's
 * plan): the shapes the store keeps and a held change carries. What may be
 * declared is `click-op-platforms.ts`'s, but for the form of a key shape
 * (AFK-11820), which the runner's redacting proxy reads too
 * (`redaction.ts`), so it sits here, where nothing is imported and the
 * browser reads it as well.
 */

/** How afk's code reads the account a page is signed in as: a `<meta>`'s content, an element's text, or a JSON page's field. */
export type AccountReading =
  | { kind: "meta"; name: string }
  | { kind: "text"; selector: string }
  | { kind: "json"; path: string[] };

/**
 * What a declared host is (AFK-11816, decision 19 of AFK-11782's plan, the
 * Security standard's *Click ops › Egress*): the platform's own sign-in,
 * console or asset host; a sign-in provider on another domain it hands off
 * to; a bot-challenge service its pages load; or a third-party font or
 * asset host its pages need to render.
 */
export const HOST_KINDS = ["own", "sign_in", "challenge", "asset"] as const;
export type HostKind = (typeof HOST_KINDS)[number];

/** The methods an inspected declared host may admit. */
export const INSPECT_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

/** A declared platform's host: exact, of one kind, and inspected to some methods and path prefixes where it serves more than its kind names. */
export interface DeclaredHost {
  host: string;
  kind: HostKind;
  inspect?: { methods: string[]; paths: string[] };
}

/** The named sets a declared key's characters come from (AFK-11820); `KEY_CHARS` below holds what each admits. */
export const KEY_CHAR_SETS = ["alphanumeric", "lower_alphanumeric", "hex", "base64url", "base64"] as const;
export type KeyChars = (typeof KEY_CHAR_SETS)[number];

/** The shape of a key a platform's pages show once (AFK-11820): a literal prefix, then `min` to `max` characters of one named set. */
export interface KeyShape {
  prefix: string;
  chars: KeyChars;
  min: number;
  max: number;
}

/** The named sets a key's characters come from, each as a regular expression's class body. */
export const KEY_CHARS: Record<KeyChars, string> = {
  alphanumeric: "A-Za-z0-9",
  lower_alphanumeric: "a-z0-9",
  hex: "0-9A-Fa-f",
  base64url: "A-Za-z0-9_-",
  base64: "A-Za-z0-9+/",
};

/** The most shapes one platform names. */
export const KEY_SHAPES_MAX = 5;

/** A prefix: 3 to 32 characters, letters, digits and `_ . -`. */
const PREFIX = /^[A-Za-z0-9_.-]{3,32}$/;

/** The shortest and longest run a shape may name after its prefix. */
export const KEY_MIN = 16;
export const KEY_MAX = 512;

/** Why a shape's prefix is refused: 3 to 32 letters, digits, `_`, `.` or `-`. */
function prefixProblem(s: KeyShape): string | null {
  return typeof s?.prefix === "string" && PREFIX.test(s.prefix) ? null : `a key's prefix is 3 to 32 letters, digits, _, . or -, not ${JSON.stringify(s?.prefix)}`;
}

/** Why a shape's characters are refused: one of the named sets. */
function charsProblem(s: KeyShape): string | null {
  return Object.hasOwn(KEY_CHARS, s.chars) ? null : `a key's characters are one of ${Object.keys(KEY_CHARS).join(", ")}, not ${JSON.stringify(s.chars)}`;
}

/** Why a shape's length is refused: whole numbers from `KEY_MIN` to `KEY_MAX`, its least no more than its most. */
function lengthProblem(s: KeyShape): string | null {
  const ok = [Number.isInteger(s.min), Number.isInteger(s.max), s.min >= KEY_MIN, s.max <= KEY_MAX, s.min <= s.max].every(Boolean);
  return ok ? null : `a key's length after ${s.prefix} is a range from ${KEY_MIN} to ${KEY_MAX} characters, its least no more than its most`;
}

/** Why one shape is refused, or null: the first of its prefix, its characters and its length that is. */
function shapeProblem(s: KeyShape): string | null {
  for (const check of [prefixProblem, charsProblem, lengthProblem]) {
    const why = check(s);
    if (why) return why;
  }
  return null;
}

/** Why a platform's shapes name one shape twice, or null. */
function twiceProblem(shapes: readonly KeyShape[]): string | null {
  const texts = shapes.map(keyShapeText);
  const twice = texts.find((t, i) => texts.indexOf(t) !== i);
  return twice ? `the key shape ${twice} is named twice` : null;
}

/** Why a platform's shapes are refused before any hold (AFK-11820, criterion 1), or null: up to five, each of the form above, none twice. */
export function keyShapesProblem(shapes: readonly KeyShape[] | undefined): string | null {
  if (shapes === undefined) return null;
  if (!Array.isArray(shapes) || shapes.length > KEY_SHAPES_MAX) return `a platform names ${KEY_SHAPES_MAX} key shapes at most`;
  for (const s of shapes) {
    const why = shapeProblem(s);
    if (why) return why;
  }
  return twiceProblem(shapes);
}

/** A shape in words, as the hold's diff and the tools show it: "fxbo_ then 40 alphanumeric characters". */
export function keyShapeText(s: KeyShape): string {
  const count = s.min === s.max ? `${s.min}` : `${s.min} to ${s.max}`;
  return `${s.prefix} then ${count} ${s.chars.replace("_", " ")} characters`;
}

/**
 * A platform as a session declares it: its pages, its account reading, its
 * hosts, each with its kind, and where it names them, the shapes of the keys
 * its pages show (AFK-11820), which a declaration from before them lacks.
 */
export interface PlatformSpec {
  signIn: string;
  account: { url: string; read: AccountReading };
  signOut: { url: string; press?: string };
  hosts: DeclaredHost[];
  keyShapes?: KeyShape[];
}

/** Where a declaration sits: a product's or a client's, by id and name. */
export interface DeclaredAt {
  scope: "product" | "client";
  id: string;
  name: string;
}

/** Who declared a platform, whose Security lead approved it and when, and the digest of it as the driver reaches it. */
export interface Declarer extends DeclaredAt {
  /** The product whose Security lead approved it, by id, so a read cuts its name to a reader who can't see it (AFK-12454). */
  approverId: string;
  approvedBy: string;
  approvedAt: string;
  digest: string;
}

/** A declared platform as the store keeps it (AFK-11816). */
export interface DeclaredPlatform extends PlatformSpec {
  id: string;
  name: string;
  at: DeclaredAt;
  why: string;
  /** The session that proposed it, by its ref. */
  proposedBy: string;
  /** The product whose Security lead approved it, by id and name. */
  approvedBy: { id: string; name: string };
  approvedAt: string;
}

/**
 * A declaration a session proposed, held for the proposing product's
 * Security lead as a guardrail hold (AFK-11816): written on approve. A
 * removal is written at once and never held.
 */
export interface PlatformChange {
  action: "add" | "change";
  name: string;
  /** Where it would be declared: the proposing product, or its client. */
  at: DeclaredAt;
  /** The declaration as it would be. */
  spec: PlatformSpec;
  /** The declaration as it stands; null for an addition. */
  before: PlatformSpec | null;
  why: string;
  /** Who asked: the session's ref. */
  by: string;
}

/**
 * What a click op's pane draws of where afk's browser goes (AFK-11816, rows
 * P1 to P3), as the driver's plan reads it now: every host the driver
 * reaches with its kind, who declared the platform where a product or a
 * client did, why no plan stands where none does, and the hash Approve
 * sends, which binds a declared platform as drawn.
 */
export interface PaneReach {
  hosts: DeclaredHost[];
  /** The approving product's id and name are null to a reader who can't see that product (AFK-12454). */
  declared: { scope: "product" | "client"; name: string; approverId: string | null; approvedBy: string | null; approvedAt: string } | null;
  refused: string | null;
  hash: string;
}

/** A declared platform as the Settings card draws it (AFK-11817, row C5). */
export interface PlatformRowView {
  name: string;
  why: string;
  hosts: DeclaredHost[];
  /** The page afk reads the signed-in account from. */
  account: string;
  /** The page afk signs out at. */
  signOut: string;
  /** The session that proposed it, by its ref; null to a reader who can't see the approving product (AFK-12454). */
  proposedBy: string | null;
  /** The product whose Security lead approved it, by id and name; both null to a reader who can't see it. */
  approverId: string | null;
  approvedBy: string | null;
  approvedAt: string;
}

/**
 * Whose Security lead approved a declaration, as the card and the click op's
 * pane say it, a product the reader can't see unnamed (AFK-12454), with the
 * apostrophe the surface draws.
 */
export function approverWords(approvedBy: string | null, apostrophe = "'"): string {
  return approvedBy === null ? `the Security lead of a product you can${apostrophe}t see` : `${approvedBy}${apostrophe}s Security lead`;
}

/**
 * The Click-op platforms card on a product's or a client's Settings
 * (AFK-11817, rows C1 to C9): the platforms declared at that level, on a
 * product's the client's beside them, afk's own as lines, and why it does
 * nothing while Click ops or declared platforms are off.
 */
export interface ClickOpPlatformsView {
  own: PlatformRowView[];
  /** The client's declarations, on a product's card alone. */
  client: { name: string; platforms: PlatformRowView[] } | null;
  /** afk's own platforms, a line each: "GitHub: github.com · …". */
  builtIns: string[];
  /** Row C8's line while Click ops, or declared platforms, are off on this AFK; null while both are on. */
  off: string | null;
}
