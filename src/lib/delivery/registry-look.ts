import { type Outside, Registry, sha256 } from "./registry-client";
import { sigTag } from "./registry-push";
import { ACCEPT, DIGEST, Refused, type Side, Zot } from "./zot-copy";

/**
 * What the registry copy's process reads without copying (AFK-12419): what
 * a hub's Zot holds of a release and what the outside registry holds at
 * each tag, which evaluate judges, and each tag read back after a copy,
 * which verify judges. In the copy's process, as registry-push.ts is.
 */

/** What the server asks of the hub's Zot before it judges: an artefact by digest, or by tag where the version's values name only a tag. */
export interface LookItem {
  name: string;
  from: string;
  /** Its digest, where the release file or the values name it. */
  digest: string | null;
  /** Its tag in the hub's Zot, read where no digest is named: the chart's version. */
  tag?: string;
  /** For a chart read by tag, the package its manifest must carry as a layer: the values' `cells.chart.digest`. */
  package?: string;
}

/** What the hub's Zot holds of each look item: its digest, its signature's digest, or what is missing. */
export interface Looked {
  name: string;
  digest: string | null;
  signature: string | null;
  missing: string | null;
}

/** A tag in the registry, `<repository>:<tag>`, and the digest it reads at, or null where the registry holds no such tag. */
export type Held = Record<string, string | null>;

const MANIFEST_MAX = 4 << 20;

/** The digest the manifest an item's tag names reads at, where it carries the package the values name; null where the tag isn't there. */
async function digestByTag(src: Zot, it: LookItem): Promise<string | null> {
  if (!it.tag) return null;
  const r = await src.req(`manifest ${it.from}:${it.tag}`, "GET", `/v2/${it.from}/manifests/${it.tag}`, { Accept: ACCEPT }, undefined, MANIFEST_MAX);
  if (r.status !== 200) return null;
  const layers = (JSON.parse(r.body.toString()) as { layers?: { digest?: string }[] }).layers ?? [];
  // The manifest the tag names must carry the package the version's values name, as the cell's agent checks it.
  if (it.package && !layers.some((l) => l.digest === it.package)) throw new Refused(`${src.side.name}'s Zot holds ${it.from}:${it.tag} at a manifest that doesn't carry the package ${it.package} the version's values name`);
  return sha256(r.body);
}

/** The digest of the signature cosign's tag holds beside `digest`, or null. */
async function signatureOf(src: Zot, repo: string, digest: string): Promise<string | null> {
  const sig = await src.req(`head ${repo}:${sigTag(digest)}`, "HEAD", `/v2/${repo}/manifests/${sigTag(digest)}`, { Accept: ACCEPT });
  const d = sig.status === 200 ? sig.headers.get("docker-content-digest") : null;
  return d && DIGEST.test(d) ? d : null;
}

/** What the hub's Zot holds of one item. */
async function lookItem(src: Zot, it: LookItem): Promise<Looked> {
  const digest = it.digest ?? (await digestByTag(src, it));
  if (!digest) return { name: it.name, digest: null, signature: null, missing: `${it.from}:${it.tag}` };
  const held = await src.req(`head ${it.from}@${digest.slice(0, 19)}`, "HEAD", `/v2/${it.from}/manifests/${digest}`, { Accept: ACCEPT });
  if (held.status !== 200) return { name: it.name, digest, signature: null, missing: `${it.from}@${digest}` };
  return { name: it.name, digest, signature: await signatureOf(src, it.from, digest), missing: null };
}

/**
 * What the hub's Zot holds of each item, and every tag the registry holds
 * for `tags`: what the server judges a version by before it copies
 * anything. An item missing from the hub's Zot is named by what is gone.
 */
export async function lookOut(o: { source: Side; outside: Outside; items: LookItem[]; tags: string[]; log: (line: string) => void }): Promise<{ items: Looked[]; held: Held }> {
  const items: Looked[] = [];
  if (o.items.length) {
    const src = new Zot(o.source, o.log);
    try {
      await src.up();
      for (const it of o.items) items.push(await lookItem(src, it));
    } finally {
      src.down();
    }
  }
  const dst = new Registry(o.outside, false);
  const held: Held = {};
  for (const t of o.tags) {
    const colon = t.lastIndexOf(":");
    held[t] = await dst.tagged(t.slice(0, colon), t.slice(colon + 1));
  }
  return { items, held };
}

/** The registry read as Verify reads it: with no sign-in until it answers no anonymous read, then with the token. */
class ReadBack {
  private reg: Registry;
  anonymous = true;
  constructor(
    private readonly o: Outside,
    private readonly log: (line: string) => void,
  ) {
    this.reg = new Registry(o, true);
  }

  /** The digest `<repo>:<tag>` reads at, signing in where it reads nothing or is refused anonymously, as a private package is. */
  async tagged(repo: string, tag: string): Promise<string | null> {
    if (!this.anonymous) return this.reg.tagged(repo, tag);
    const at = await this.reg.tagged(repo, tag).catch((e: unknown) => {
      if (e instanceof Refused) return e;
      throw e;
    });
    if (typeof at === "string") return at;
    this.log(`${this.o.host} answers no anonymous read of ${repo} (${at ? at.message : "it read nothing there"}): read back with the token`);
    this.reg = new Registry(this.o, false);
    this.anonymous = false;
    return this.reg.tagged(repo, tag);
  }
}

/**
 * Each tag read back from the registry and held to the digest copied:
 * with no credential where the registry answers an anonymous read, else
 * with the token, and says which. Throws naming the first that reads
 * another digest, or none.
 */
export async function readBack(o: { outside: Outside; expect: { to: string; tag: string; digest: string }[]; log: (line: string) => void }): Promise<{ anonymous: boolean }> {
  const reader = new ReadBack(o.outside, o.log);
  for (const e of o.expect) {
    const at = await reader.tagged(e.to, e.tag);
    if (at !== e.digest) throw new Error(`${o.outside.host}/${e.to}:${e.tag} reads ${at ?? "nothing"}, not the ${e.digest} copied`);
  }
  const how = reader.anonymous ? "with no sign-in" : "with the token, since it answers no anonymous read";
  o.log(`✓ ${o.expect.length} tag${o.expect.length === 1 ? "" : "s"} read back from ${o.outside.host} at the digests copied, ${how}`);
  return { anonymous: reader.anonymous };
}
