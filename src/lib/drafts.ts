/**
 * What a person has typed and not yet sent, kept in this browser (AFK-3092):
 * the composers and the text on cards keep their drafts when the box leaves
 * the screen, across a reload and across closing the browser.
 *
 * Text is in `localStorage`, files in IndexedDB, since `localStorage` holds
 * about 5 MB for the whole site and one screenshot can fill it. Every draft
 * belongs to the person signed in (`draftsFor`, from `YouProvider`), so two
 * people on one browser never see each other's, and with nobody signed in
 * nothing is kept. Nothing here reaches the server.
 *
 * Storage is a nicety, never a fault: where the browser refuses it (quota, a
 * private window), each call does nothing and the box works as it always did.
 * A draft untouched for `DRAFT_DAYS` is dropped, on read and by `sweepDrafts`.
 */

/** A box's text, and whatever else the box keeps beside it (a start box's model, effort and where). */
export interface Draft {
  text: string;
  extra?: Record<string, unknown>;
  /** When it was last typed, in ms. */
  at: number;
}

/** A file a composer holds, as the composer's tray draws it. */
export interface DraftFile {
  name: string;
  mediaType: string;
  /** base64, as the upload carries it */
  data: string;
  /** `data:` URL, for an image's thumbnail */
  dataUrl: string | null;
}

export const DRAFT_DAYS = 30;
const DRAFT_MS = DRAFT_DAYS * 24 * 60 * 60 * 1000;
const PREFIX = "afk.draft:";

/**
 * Where files are kept: IndexedDB in a browser. A port so a test can stand a
 * shelf in memory where jsdom has no IndexedDB.
 */
export interface FileShelf {
  get(key: string): Promise<{ files: DraftFile[]; at: number } | null>;
  put(key: string, value: { files: DraftFile[]; at: number }): Promise<void>;
  remove(key: string): Promise<void>;
  /** Every key kept, with when it was last written. */
  entries(): Promise<{ key: string; at: number }[]>;
}

let person: string | null = null;
let shelf: FileShelf | null | undefined;

/** Whose drafts are read and written from here on: the person signed in, or null for nobody, who keeps none. */
export function draftsFor(personId: string | null): void {
  // The server draws the page too, and keeps no one's drafts.
  if (typeof window === "undefined" || personId === person) return;
  person = personId;
  if (personId) void sweepDrafts();
}

/** Stand another file shelf in (a test's), or null for none. */
export function setFileShelf(next: FileShelf | null): void {
  shelf = next;
}

function storageKey(key: string): string | null {
  return person ? `${PREFIX}${person}:${key}` : null;
}

function stale(at: unknown, now: number): boolean {
  return typeof at !== "number" || now - at > DRAFT_MS;
}

/** The draft kept under `key`, or null where there is none, it has gone stale, or storage refuses. */
export function readDraft(key: string): Draft | null {
  const at = storageKey(key);
  if (!at) return null;
  try {
    const raw = localStorage.getItem(at);
    if (!raw) return null;
    const draft = JSON.parse(raw) as Draft;
    if (typeof draft?.text !== "string" || stale(draft.at, Date.now())) {
      localStorage.removeItem(at);
      return null;
    }
    return draft;
  } catch {
    return null;
  }
}

/** Keep `text` (and `extra`) under `key`; an empty draft removes it. */
export function writeDraft(key: string, text: string, extra?: Record<string, unknown>): void {
  const at = storageKey(key);
  if (!at) return;
  try {
    if (text.length === 0 && !extra) {
      localStorage.removeItem(at);
      return;
    }
    localStorage.setItem(at, JSON.stringify({ text, ...(extra ? { extra } : {}), at: Date.now() } satisfies Draft));
  } catch {
    // Refused: the box works as it did, holding only what is on screen.
  }
}

/**
 * Remove the draft under `key` and its files. With `sent`, the text goes only
 * where it is still the text sent, so words typed while a send was out
 * survive it; the files went with the send either way.
 */
export function clearDraft(key: string, sent?: string): void {
  const at = storageKey(key);
  if (!at) return;
  void fileShelf()?.remove(at).catch(() => {});
  try {
    if (sent !== undefined) {
      const kept = readDraft(key);
      if (kept && kept.text.trim() !== sent.trim()) return;
    }
    localStorage.removeItem(at);
  } catch {
    // Nothing kept, or nothing to clear.
  }
}

/** The keys of every draft kept under `prefix`, for pruning a session's cards. */
export function draftKeys(prefix: string): string[] {
  const at = storageKey(prefix);
  if (!at) return [];
  const own = storageKey("")!;
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(at)) keys.push(k.slice(own.length));
    }
  } catch {
    // Nothing to list.
  }
  return keys;
}

/** The files kept under `key`, or none. */
export async function readDraftFiles(key: string): Promise<DraftFile[]> {
  const at = storageKey(key);
  const s = fileShelf();
  if (!at || !s) return [];
  try {
    const kept = await s.get(at);
    if (!kept) return [];
    if (stale(kept.at, Date.now())) {
      await s.remove(at);
      return [];
    }
    return Array.isArray(kept.files) ? kept.files : [];
  } catch {
    return [];
  }
}

/** Keep `files` under `key`; none removes them. */
export async function writeDraftFiles(key: string, files: DraftFile[]): Promise<void> {
  const at = storageKey(key);
  const s = fileShelf();
  if (!at || !s) return;
  try {
    if (files.length === 0) await s.remove(at);
    else await s.put(at, { files, at: Date.now() });
  } catch {
    // Refused (a screenshot past the quota): the files stay on screen only.
  }
}

/**
 * Drop every draft of `personId`'s, text and files: Sign out's, before it
 * leaves for the door. Resolves once the files have gone too.
 */
export async function clearPersonDrafts(personId: string): Promise<void> {
  const own = `${PREFIX}${personId}:`;
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(own)) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    // Nothing kept.
  }
  const s = fileShelf();
  if (!s) return;
  try {
    const entries = await s.entries();
    await Promise.all(entries.filter((e) => e.key.startsWith(own)).map((e) => s.remove(e.key)));
  } catch {
    // Nothing kept, or nothing reachable.
  }
}

/** Drop every draft, anyone's, untouched for `DRAFT_DAYS`. */
export async function sweepDrafts(now = Date.now()): Promise<void> {
  try {
    const old: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(PREFIX)) continue;
      try {
        if (stale((JSON.parse(localStorage.getItem(k) ?? "null") as Draft | null)?.at, now)) old.push(k);
      } catch {
        old.push(k);
      }
    }
    for (const k of old) localStorage.removeItem(k);
  } catch {
    // Storage refused.
  }
  const s = fileShelf();
  if (!s) return;
  try {
    const entries = await s.entries();
    await Promise.all(entries.filter((e) => stale(e.at, now)).map((e) => s.remove(e.key)));
  } catch {
    // Nothing reachable.
  }
}

/* ---------- IndexedDB ---------- */

const DB = "afk-drafts";
const STORE = "files";

function fileShelf(): FileShelf | null {
  if (shelf !== undefined) return shelf;
  shelf = typeof indexedDB === "undefined" ? null : indexedDbShelf();
  return shelf;
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function indexedDbShelf(): FileShelf {
  let opened: Promise<IDBDatabase> | null = null;
  const db = () => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    // A refused open (a private window) is tried again on the next call.
    opened.catch(() => (opened = null));
    return opened;
  };
  const store = async (mode: IDBTransactionMode) => (await db()).transaction(STORE, mode).objectStore(STORE);
  return {
    get: async (key) => (await request((await store("readonly")).get(key))) ?? null,
    put: async (key, value) => void (await request((await store("readwrite")).put(value, key))),
    remove: async (key) => void (await request((await store("readwrite")).delete(key))),
    entries: async () => {
      const s = await store("readonly");
      const [keys, values] = await Promise.all([request(s.getAllKeys()), request(s.getAll())]);
      return keys.map((k, i) => ({ key: String(k), at: (values[i] as { at?: number })?.at ?? 0 }));
    },
  };
}

/* ---------- cards ---------- */

/**
 * Where a session's card keeps its text: `card:<session>:` then the card's
 * own key — a live card's request id, `stored:<id>` for a stored card — and,
 * for a question's Other answer, `q:<question text>` after it. A live
 * question asked through `ask_questions` is keyed by its text alone, as the
 * answer form keys it, since its queue outlives any one request.
 */
export function cardDraftPrefix(sessionId: string): string {
  return `card:${sessionId}:`;
}

/** A question's Other answer, under a card's key (`card:<session>:`, `card:<session>:<request>:`). */
export function questionDraftKey(prefix: string, question: string): string {
  return `${prefix}q:${question}`;
}

/** What a session's panel shows waiting, as far as it has loaded. */
export interface CardsShown {
  /** The stored cards have loaded, and these are their ids. */
  stored: string[] | null;
  /** The live transcript has loaded (no reconnect under way). */
  liveLoaded: boolean;
  /** The pending call, if any, and whether it is the live question's. */
  pending: { requestId: string; question: boolean } | null;
  /** The live question queue: on screen and still to come. */
  questions: string[];
  /** Questions the queue has settled. */
  settled: string[];
}

/**
 * The card drafts a session's panel no longer shows waiting, so they go
 * (AFK-3092). Judged only on loaded state: a stored card's once the stored
 * cards have loaded without it; a live card's once the live view has loaded
 * with another call pending, or none. A live question's survives the gap
 * between an answer and the next question, while the call is still pending,
 * and goes once the queue has settled it, another card holds the slot, or
 * nothing is pending and no question waits.
 */
export function cardDraftsGone(sessionId: string, keys: string[], shown: CardsShown): string[] {
  const prefix = cardDraftPrefix(sessionId);
  return keys.filter((key) => {
    if (!key.startsWith(prefix)) return false;
    const rest = key.slice(prefix.length);
    if (rest.startsWith("q:")) {
      if (!shown.liveLoaded) return false;
      const question = rest.slice(2);
      if (shown.settled.includes(question)) return true;
      if (shown.questions.includes(question)) return false;
      return shown.pending ? !shown.pending.question : true;
    }
    if (rest.startsWith("stored:")) {
      if (!shown.stored) return false;
      const id = rest.slice("stored:".length).split(":")[0];
      return !shown.stored.includes(id);
    }
    if (!shown.liveLoaded) return false;
    return shown.pending?.requestId !== rest.split(":")[0];
  });
}
