import { parseAllDocuments, stringify as yamlOf } from "yaml";
import type { ChangeItem } from "../domain/declared-tools";

/**
 * What an ArgoCD target's version changes beyond its app's own diff
 * (AFK-1145, decision 9 of AFK-988's plan): `argocd app diff` shows the
 * resources the app renders, and a sign-off on the image covers no more. Two
 * things decide what that workload may reach, and sit outside it:
 * - `project`: the AppProject the app runs under, as the pointer's repo
 *   declares it, from the commit the pointer names to the version. A root app
 *   applies it from that repo, so moving the pointer is what changes it. Its
 *   live copy isn't read: a project role's token, which is what a delivery
 *   holds, can never read a project. A change that admits a source repo, a
 *   destination or a kind it didn't is marked `reach widened`;
 * - `secrets`: the secret stores the app reads, from its rendered manifests at
 *   both commits. Each store it renders, by its provider and where that reads
 *   (a Key Vault's URL, an OpenBao's server), and each ExternalSecret or
 *   PushSecret by the stores it names. A store it names and doesn't render (a
 *   platform's ClusterSecretStore) is named as outside the app.
 *
 * Only those four kinds of document are ever read out of the manifests: a
 * Secret's data, which `argocd app manifests` prints, never reaches an item,
 * a log or the record.
 */

type Doc = { kind?: unknown; metadata?: { name?: unknown }; spec?: Record<string, unknown> };

function docsOf(text: string): Doc[] {
  return parseAllDocuments(text)
    .filter((d) => d.errors.length === 0)
    .map((d) => d.toJS() as Doc | null)
    .filter((d): d is Doc => !!d && typeof d === "object" && typeof d.kind === "string" && typeof d.metadata?.name === "string");
}

const nameOf = (d: Doc) => d.metadata!.name as string;
const short = (sha: string | null) => (sha ? sha.slice(0, 7) : null);

/* ---------- the AppProject ---------- */

/** The lines an AppProject's spec is, as YAML, for a line diff. */
const specLines = (spec: unknown) => yamlOf(spec ?? {}, { sortMapEntries: true }).trimEnd().split("\n");

/** The lines `before` loses (`-`) and `after` gains (`+`), in order: a longest-common-subsequence diff, small enough for a project's spec. */
export function lineDiff(before: string[], after: string[]): string[] {
  const n = before.length;
  const m = after.length;
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = before[i] === after[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && before[i] === after[j]) (i++, j++);
    else if (j < m && (i === n || lcs[i][j + 1] > lcs[i + 1][j])) out.push(`+ ${after[j++]}`);
    else out.push(`- ${before[i++]}`);
  }
  return out;
}

type Reach = { sourceRepos: string[]; destinations: string[]; clusterResources: string[]; namespaceResources: string[] };

function reachOf(spec: Record<string, unknown> | undefined): Reach {
  const list = (v: unknown) => (Array.isArray(v) ? v : []) as Record<string, unknown>[];
  const kind = (r: Record<string, unknown>) => `${r.group || "core"}/${r.kind}`;
  return {
    sourceRepos: list(spec?.sourceRepos).map(String),
    destinations: list(spec?.destinations).map((d) => `${d.server ?? d.name ?? "*"} ${d.namespace ?? "*"}`),
    clusterResources: list(spec?.clusterResourceWhitelist).map(kind),
    namespaceResources: list(spec?.namespaceResourceWhitelist).map(kind),
  };
}

/** What `after` admits that `before` didn't, as one line, or null where nothing widened. */
export function widenedReach(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): string | null {
  const a = reachOf(before);
  const b = reachOf(after);
  const parts: string[] = [];
  const add = (label: string, was: string[], now: string[]) => {
    const added = now.filter((x) => !was.includes(x));
    if (added.length) parts.push(`${label} + ${added.join(", ")}`);
  };
  add("sourceRepos", a.sourceRepos, b.sourceRepos);
  add("destinations", a.destinations, b.destinations);
  add("clusterResourceWhitelist", a.clusterResources, b.clusterResources);
  add("namespaceResourceWhitelist", a.namespaceResources, b.namespaceResources);
  return parts.length ? `⚠ reach widened: ${parts.join("; ")}` : null;
}

/**
 * Each AppProject named `project` that a file declares differently at `to`
 * than at `from`: `files` maps each changed YAML file's path to its text at
 * both commits (null where it isn't there).
 */
export function projectChanges(
  project: string,
  files: Record<string, { before: string | null; after: string | null }>,
  from: string | null,
  to: string,
  repo: string,
): ChangeItem[] {
  const items: ChangeItem[] = [];
  for (const file of Object.keys(files).sort()) {
    const pick = (text: string | null) => (text === null ? undefined : docsOf(text).find((d) => d.kind === "AppProject" && nameOf(d) === project));
    const was = pick(files[file].before);
    const now = pick(files[file].after);
    if (!was && !now) continue;
    const diff = lineDiff(was ? specLines(was.spec) : [], now ? specLines(now.spec) : []);
    if (diff.length === 0) continue;
    const widened = now ? widenedReach(was?.spec, now.spec) : null;
    items.push({
      adapter: "project",
      what: `AppProject/${project}`,
      where: `${repo} ${file}`,
      from: was ? short(from) : null,
      to: now ? short(to) : null,
      detail: [...(widened ? [widened] : []), ...diff],
    });
  }
  return items;
}

/* ---------- the secret stores ---------- */

const STORES = new Set(["SecretStore", "ClusterSecretStore"]);
const READERS = new Set(["ExternalSecret", "PushSecret"]);

/** A store as one line: its provider and the plain settings that say where it reads. */
function storeLine(spec: Record<string, unknown> | undefined): string {
  const provider = (spec?.provider ?? {}) as Record<string, unknown>;
  const name = Object.keys(provider).sort()[0];
  if (!name) return "no provider";
  const settings = (provider[name] ?? {}) as Record<string, unknown>;
  const plain = Object.keys(settings)
    .sort()
    .filter((k) => ["string", "number", "boolean"].includes(typeof settings[k]))
    .map((k) => `${k}=${settings[k]}`);
  return [name, ...plain].join(" ");
}

type Ref = { kind?: unknown; name?: unknown } | undefined;
const refName = (r: Ref, kind = "SecretStore") => (r && typeof r.name === "string" ? `${typeof r.kind === "string" ? r.kind : kind}/${r.name}` : null);

/** The stores (or generators) an ExternalSecret or PushSecret reads from or writes to. */
function storesNamed(d: Doc): string[] {
  const spec = d.spec ?? {};
  const out = new Set<string>();
  const add = (s: string | null) => s && out.add(s);
  if (d.kind === "ExternalSecret") {
    add(refName(spec.secretStoreRef as Ref));
    for (const e of [...((spec.data as unknown[]) ?? []), ...((spec.dataFrom as unknown[]) ?? [])] as Record<string, Record<string, Ref>>[]) {
      add(refName(e?.sourceRef?.storeRef));
      const g = e?.sourceRef?.generatorRef as Ref;
      if (g && typeof g.name === "string") add(`generator ${typeof g.kind === "string" ? g.kind : "?"}/${g.name}`);
    }
  } else {
    for (const r of ((spec.secretStoreRefs as Ref[]) ?? [])) add(refName(r));
  }
  return [...out].sort();
}

/** What a rendering says about secret stores, by `Kind/name`: never a Secret, never a value. */
function storesOf(manifests: string): Map<string, string> {
  const docs = docsOf(manifests).filter((d) => STORES.has(d.kind as string) || READERS.has(d.kind as string));
  const rendered = new Set(docs.filter((d) => STORES.has(d.kind as string)).map((d) => `${d.kind}/${nameOf(d)}`));
  const out = new Map<string, string>();
  for (const d of docs) {
    const key = `${d.kind}/${nameOf(d)}`;
    if (STORES.has(d.kind as string)) out.set(key, storeLine(d.spec));
    else {
      const named = storesNamed(d).map((s) => (s.startsWith("generator ") || rendered.has(s) ? s : `${s} (outside the app)`));
      out.set(key, named.length ? `reads ${named.join(", ")}` : "names no store");
    }
  }
  return out;
}

/** Each store, ExternalSecret or PushSecret whose line differs between the two renderings. */
export function secretStoreChanges(before: string, after: string, app: string): ChangeItem[] {
  const was = storesOf(before);
  const now = storesOf(after);
  const items: ChangeItem[] = [];
  for (const key of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const a = was.get(key) ?? null;
    const b = now.get(key) ?? null;
    if (a !== b) items.push({ adapter: "secrets", what: key, where: `argocd ${app}`, from: a, to: b });
  }
  return items;
}
