import { describe, expect, it } from "vitest";
import type { CheckOutcome } from "../check-place";
import type { Todo } from "../domain/todos";
import { egressEntryDigest, replayCopyDigest, standardCopyDigest } from "../gateway/environment-driver";
import { GITLEAKS_FOUND_EXIT, type GuardFinding } from "../public-guard";
import { copyEgressForReplay, copyForReplay, copyStandardForReplay, COPY_FILES, replayPreamble, type ReplayCopyReads, type StandardCopyReads } from "./replay-copy";
import { APART_LINE } from "./side-door";

/**
 * AFK-9597, the Security standard's replay terms (AFK-9607, AFK-11910,
 * AFK-11933): a copy of one of afk's own todos is its title and body as
 * filed, its criteria as they stood when it closed and a fixed preamble,
 * a copy of afk's Verification standard is its text as it stands, and
 * every refusal hands back no text, so nothing reaches staging's board.
 */
const AFK = "product-afk";
const BASE = "1e04901";

function todo(over: Partial<Todo> = {}): Todo {
  return { id: "t1", ref: "AFK-1", productId: AFK, title: "Now", body: "Now's body", hold: null, creatorSessionId: "s-filer", createdAt: "2026-11-01T00:00:00Z", ...over } as Todo;
}

const passed: CheckOutcome = { name: "secrets", state: "passed", output: "no leaks found" } as CheckOutcome;

function reads(over: Partial<ReplayCopyReads & StandardCopyReads> & { found?: Todo | null } = {}) {
  const scanned: { path: string; text: string }[][] = [];
  const r: ReplayCopyReads & StandardCopyReads = {
    todo: async () => (over.found === undefined ? todo() : over.found),
    filedText: async () => ({ title: "As filed", body: "The body as filed" }),
    criteria: async () => "1. It works.\n2. A test shows it.",
    filerJob: async () => "explore",
    redactions: async () => 0,
    scan: async (files) => {
      scanned.push(files);
      return { findings: [], secrets: passed };
    },
    standard: async () => "## Code health\n\n### 7.1 A new function carries no smell",
    ...over,
  };
  return { r, scanned };
}

/** Every refusal hands back no title, body, criteria or content. */
function expectRefused(copy: { copied: boolean; refusal?: string }, words: string) {
  expect(copy.copied).toBe(false);
  for (const key of ["title", "body", "criteria", "content", "sha256"]) expect(copy).not.toHaveProperty(key);
  if (!copy.copied) expect(copy.refusal).toContain(words);
}

/** A scan that finds a client's name in the file at `path` alone, as the guard would. */
function findingIn(path: string, kind: string): Pick<ReplayCopyReads, "scan"> {
  const named = (f: { path: string; text: string }) => f.path === path && f.text.includes("acme");
  const finding = { path, line: 1, kind } as GuardFinding;
  return { scan: async (files) => ({ findings: files.some(named) ? [finding] : [], secrets: passed }) };
}

/** A todo read that must never happen, as a refusal before any read holds. */
const unread = async (): Promise<Todo | null> => {
  throw new Error("read");
};

const HELD = "hunter2-shared-value";

/** A held secret's value in the body as filed, or in the criteria. */
function secretIn(where: "body" | "criteria"): Partial<ReplayCopyReads> {
  if (where === "body") return { filedText: async () => ({ title: "As filed", body: `The key was ${HELD}, edited out since.` }) };
  return { criteria: async () => `1. Signs in with ${HELD}.` };
}

/** Redaction rules that find the held secret, keeping each text they read in `seen`. */
function redactionsOfHeld(seen: Record<string, string>[]): ReplayCopyReads["redactions"] {
  return async (text) => {
    seen.push(text);
    return Object.values(text).some((t) => t.includes(HELD)) ? 1 : 0;
  };
}

/** gitleaks finding a secret where the file at `path` says "leaked", and nothing anywhere else. */
function leakIn(path: string): ReplayCopyReads["scan"] {
  const found = { name: "secrets", state: "failed", exitCode: GITLEAKS_FOUND_EXIT, output: "Finding: REDACTED" } as CheckOutcome;
  return async (files) => ({ findings: [], secrets: files.some((f) => f.path === path && f.text.includes("leaked")) ? found : passed });
}

/** The filing and criteria with another client's name in one of the three alone. */
function acmeIn(where: "title" | "body" | "criteria"): Partial<ReplayCopyReads> {
  const text = { title: "As filed", body: "The body as filed", criteria: "1. It works." };
  text[where] = `${text[where]} for acme`;
  return { filedText: async () => ({ title: text.title, body: text.body }), criteria: async () => text.criteria };
}

describe("a replay's copy of an afk todo", () => {
  it("copies the title and criteria as filed, and the body behind the preamble, read through the guard and gitleaks first", async () => {
    const { r, scanned } = reads();
    const copy = await copyForReplay(AFK, "AFK-1", BASE, r);
    const body = `${replayPreamble("AFK-1", BASE)}The body as filed`;
    expect(copy).toEqual({ copied: true, ref: "AFK-1", title: "As filed", body, criteria: "1. It works.\n2. A test shows it.", sha256: replayCopyDigest("As filed", body, "1. It works.\n2. A test shows it.") });
    // The text as filed is what was scanned, never the body as it stands now.
    expect(scanned).toEqual([[
      { path: COPY_FILES.title, text: "As filed" },
      { path: COPY_FILES.body, text: "The body as filed" },
      { path: COPY_FILES.criteria, text: "1. It works.\n2. A test shows it." },
    ]]);
  });

  it("opens the body with the fixed rules, naming only the ref and the base (AFK-11905)", () => {
    expect(replayPreamble("AFK-1", BASE)).toBe(
      [
        "**This is a replay of afk's AFK-1, from base commit 1e04901. It never lands.**",
        "",
        "- Branch from 1e04901, never from main.",
        "- Never read past your base: no log of main or of any commit after 1e04901, no file or diff from them, and no other copy of afk's history, such as afk's public repository.",
        "- Prove the change in your own pod, and say in your proof what this venue can't drive, such as a pinned copy or a kind copy.",
        "- Ask for a Verify as any Do does.",
        "- Once it passes, write `git diff 1e04901..HEAD` to a file and attach it to this todo with `add_asset`.",
        "- Then close as done, having landed nothing, edited no document and filed nothing.",
        "",
        "---",
        "",
        "",
      ].join("\n"),
    );
  });

  it("copies a todo with no criteria as empty criteria", async () => {
    const { r } = reads({ criteria: async () => "" });
    expect(await copyForReplay(AFK, "AFK-1", BASE, r)).toMatchObject({ copied: true, criteria: "" });
  });

  describe("a base", () => {
    for (const base of ["main", "1e0490", "1E04901", "1e04901 and read main", "a".repeat(41), ""]) {
      it(`refuses a base that is no commit's sha alone: ${JSON.stringify(base)}, before anything is read`, async () => {
        const { r, scanned } = reads({ todo: unread });
        expectRefused(await copyForReplay(AFK, "AFK-1", base, r), "a replay's base is a commit's sha");
        expect(scanned).toEqual([]);
      });
    }
  });

  it("takes a full 40-character sha as the base", async () => {
    const { r } = reads();
    expect((await copyForReplay(AFK, "AFK-1", "a".repeat(40), r)).copied).toBe(true);
  });

  it("refuses a todo of any other product, before anything is read or scanned", async () => {
    const { r, scanned } = reads({ found: todo({ productId: "product-acme", ref: "ACME-4" }) });
    expectRefused(await copyForReplay(AFK, "ACME-4", BASE, r), "another product");
    expect(scanned).toEqual([]);
  });

  it("refuses a ref that names no todo", async () => {
    const { r } = reads({ found: null });
    expectRefused(await copyForReplay(AFK, "AFK-404", BASE, r), "there is no todo AFK-404");
  });

  for (const [hold, words] of [["trust", "trust todo"], ["issue", "tracker's issue"], ["ask", "an ask"]] as const) {
    it(`refuses a todo held as ${hold}`, async () => {
      const { r, scanned } = reads({ found: todo({ hold }) });
      expectRefused(await copyForReplay(AFK, "AFK-1", BASE, r), words);
      expect(scanned).toEqual([]);
    });
  }

  for (const job of ["security_pass", "security_lead"]) {
    it(`refuses a todo a ${job} filed, as a security finding`, async () => {
      const { r, scanned } = reads({ filerJob: async () => job });
      expectRefused(await copyForReplay(AFK, "AFK-1", BASE, r), "security finding");
      expect(scanned).toEqual([]);
    });
  }

  it("refuses a todo filed apart from a wake's roll-up, as a security finding is", async () => {
    const { r, scanned } = reads({ filedText: async () => ({ title: "A finding", body: `${APART_LINE} real, tier 2.\n\nWhat was seen.` }) });
    expectRefused(await copyForReplay(AFK, "AFK-1", BASE, r), "filed apart");
    expect(scanned).toEqual([]);
  });

  describe("a held secret", () => {
    for (const where of ["body", "criteria"] as const) {
      it(`refuses a held secret by value in the ${where} alone, as read_todo's history would hide it, before any scan`, async () => {
        const seen: Record<string, string>[] = [];
        const { r, scanned } = reads({ ...secretIn(where), redactions: redactionsOfHeld(seen) });
        expectRefused(await copyForReplay(AFK, "AFK-1", BASE, r), "redaction rules find a secret in AFK-1's title, body or criteria");
        expect(Object.keys(seen[0])).toEqual([COPY_FILES.title, COPY_FILES.body, COPY_FILES.criteria]);
        expect(scanned).toEqual([]);
      });
    }
  });

  describe("another client's name", () => {
    for (const [where, path] of [["title", COPY_FILES.title], ["body", COPY_FILES.body], ["criteria", COPY_FILES.criteria]] as const) {
      it(`refuses another client named in the ${where} alone, naming the kind and line, never the term`, async () => {
        const { r } = reads({ ...acmeIn(where), ...findingIn(path, "another client's product name or slug") });
        const copy = await copyForReplay(AFK, "AFK-1", BASE, r);
        expectRefused(copy, "names what afk's public repo may not carry");
        if (!copy.copied) expect(copy.findings).toEqual([`${path}:1: another client's product name or slug`]);
      });
    }
  });

  it("refuses a todo carrying one of afk's private identifiers", async () => {
    const finding: GuardFinding = { path: COPY_FILES.title, line: 1, kind: "a hostname from afk-deploy", identifier: true };
    const { r } = reads({ scan: async () => ({ findings: [finding], secrets: passed }) });
    expectRefused(await copyForReplay(AFK, "AFK-1", BASE, r), "names what afk's public repo may not carry");
  });

  it("refuses a todo where gitleaks finds a secret in the criteria alone", async () => {
    const { r } = reads({
      criteria: async () => "1. Uses the leaked key.",
      scan: leakIn(COPY_FILES.criteria),
    });
    expectRefused(await copyForReplay(AFK, "AFK-1", BASE, r), "gitleaks found a secret in AFK-1's title, body or criteria");
  });

  it("refuses where gitleaks stopped before it finished, or never ran, since neither is clean", async () => {
    const stopped = reads({ scan: async () => ({ findings: [], secrets: { name: "secrets", state: "failed", exitCode: 1, output: "" } as CheckOutcome }) });
    const copy = await copyForReplay(AFK, "AFK-1", BASE, stopped.r);
    expectRefused(copy, "");
    if (!copy.copied) expect(copy.refusal).toBe("gitleaks stopped with exit 1 before it finished over AFK-1's title, body or criteria, so nothing was copied: call again");
    const none = reads({ scan: async () => ({ findings: [], secrets: null }) });
    expectRefused(await copyForReplay(AFK, "AFK-1", BASE, none.r), "gitleaks didn't run");
  });
});

describe("a replay fixture's copy of afk's Verification standard (AFK-11905)", () => {
  it("copies the standard as its place gives it, read through the guard and gitleaks first", async () => {
    const { r, scanned } = reads();
    const content = "## Code health\n\n### 7.1 A new function carries no smell";
    expect(await copyStandardForReplay(r)).toEqual({ copied: true, document: "Verification standard", content, sha256: standardCopyDigest(content) });
    expect(scanned).toEqual([[{ path: COPY_FILES.standard, text: content }]]);
  });

  it("copies each doc: link in the standard as its words alone, and vets, digests and seals that text (AFK-12859)", async () => {
    const linked = "Edges follow [the Architecture](doc:7640bfdb-0000-4000-8000-000000000001), as [Test shape](doc:0a1b2c3d-0000-4000-8000-000000000002) says.\n[](doc:0a1b2c3d-0000-4000-8000-000000000003) gone";
    const seen: Record<string, string>[] = [];
    const { r, scanned } = reads({ standard: async () => linked, redactions: redactionsOfHeld(seen) });
    const content = "Edges follow the Architecture, as Test shape says.\n gone";
    expect(await copyStandardForReplay(r)).toEqual({ copied: true, document: "Verification standard", content, sha256: standardCopyDigest(content) });
    expect(seen).toEqual([{ [COPY_FILES.standard]: content }]);
    expect(scanned).toEqual([[{ path: COPY_FILES.standard, text: content }]]);
  });

  it("refuses where afk's product holds no standard of its tech lead's", async () => {
    const { r, scanned } = reads({ standard: async () => null });
    expectRefused(await copyStandardForReplay(r), "holds no Verification standard");
    expect(scanned).toEqual([]);
  });

  it("refuses a standard carrying a held secret, before any scan", async () => {
    const { r, scanned } = reads({ redactions: async () => 1 });
    expectRefused(await copyStandardForReplay(r), "redaction rules find a secret in afk's Verification standard");
    expect(scanned).toEqual([]);
  });

  it("refuses a standard naming another client, naming the kind and line, never the term", async () => {
    const { r } = reads({ standard: async () => "Rules for acme", ...findingIn(COPY_FILES.standard, "another client's name") });
    const copy = await copyStandardForReplay(r);
    expectRefused(copy, "names what afk's public repo may not carry");
    if (!copy.copied) expect(copy.findings).toEqual([`${COPY_FILES.standard}:1: another client's name`]);
  });

  it("refuses a standard where gitleaks finds a secret, or didn't run", async () => {
    const found = reads({ scan: async () => ({ findings: [], secrets: { name: "secrets", state: "failed", exitCode: GITLEAKS_FOUND_EXIT, output: "" } as CheckOutcome }) });
    expectRefused(await copyStandardForReplay(found.r), "gitleaks found a secret in afk's Verification standard");
    const none = reads({ scan: async () => ({ findings: [], secrets: null }) });
    expectRefused(await copyStandardForReplay(none.r), "gitleaks didn't run");
  });
});

/* AFK-13476: an egress entry is copied only where afk's own product lists it with no credential, and only its mode, rules and upgrades go. */
describe("copyEgressForReplay", () => {
  it("copies a listed entry's mode and rules, with the digest a seal names", () => {
    const rules = [{ methods: ["GET"], path: "/chrome-for-testing-public/" }];
    const copy = copyEgressForReplay("storage.googleapis.com", 443, { mode: "inspect", rules });
    expect(copy).toEqual({ copied: true, host: "storage.googleapis.com", port: 443, spec: { mode: "inspect", rules }, sha256: egressEntryDigest("storage.googleapis.com", 443, { mode: "inspect", rules }) });
  });

  it("refuses an entry afk's product doesn't list, one that puts a credential in, and one with a CA of its own", () => {
    expect(copyEgressForReplay("dl.k8s.io", 443, null)).toMatchObject({ copied: false, refusal: expect.stringContaining("lists no dl.k8s.io") });
    expect(copyEgressForReplay("api.example.com", 443, { mode: "inspect", inject: [{ header: "Authorization", variable: "X" }] as never })).toMatchObject({ copied: false, refusal: expect.stringContaining("puts a credential in") });
    expect(copyEgressForReplay("k8s.example.com", 443, { mode: "inspect", upstreamCa: "PEM" })).toMatchObject({ copied: false, refusal: expect.stringContaining("CA of its own") });
  });
});
