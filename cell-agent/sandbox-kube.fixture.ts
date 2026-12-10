import type { Kube } from "./agent.mts";

/**
 * The suite's one stand-in for the cluster's Sandboxes and SandboxClaims
 * (AFK-7448), as the API server keeps them with agent-sandbox's CRDs and no
 * controller running: a write keeps a copy off the wire, a patch is a JSON
 * merge patch (RFC 7386, which a custom resource takes, never a strategic
 * one), and `status` is the status subresource's alone. Every test fake that
 * writes a Sandbox keeps its Sandboxes here, and the cases in
 * sandbox-cases.fixture.ts hold this store to what a real kube-apiserver
 * answers (sandbox-store.test.ts here, sandbox.kube.test.ts there), so a
 * fake that drifts from the API server fails.
 *
 * It answers only for those two kinds. A read of anything else is null and a
 * list of anything else empty, and the test's own fake answers for the rest,
 * asking `holds` which paths are the store's.
 */
export interface SandboxStore {
  /** Whether this store keeps what `path` names. */
  holds(path: string): boolean;
  /** The store as a whole client: `apply` hands its body back and `text` reads nothing, for a test to replace. */
  kube: Kube;
  /** The Sandboxes by name, as stored. */
  sandboxes: Map<string, Record<string, any>>;
  /** The claims by name, as stored. */
  claims: Map<string, Record<string, any>>;
}

const KINDS = { sandboxes: "/apis/agents.x-k8s.io/v1beta1/", sandboxclaims: "/apis/extensions.agents.x-k8s.io/v1beta1/" } as const;

/**
 * What agent-sandbox v1.0.13's Sandbox CRD defaults at the top of a spec, as
 * the API server fills each in on every write that leaves it out. Its other
 * defaults sit inside pod fields no afk Sandbox sets.
 */
export const SANDBOX_SPEC_DEFAULTS = { operatingMode: "Running", shutdownPolicy: "Retain", failedPodPolicy: "Retain" } as const;

const isMap = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

/** RFC 7386 applied to a copy of `target`: maps merge, null removes a key, anything else is replaced whole. */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isMap(patch)) return structuredClone(patch);
  const out: Record<string, any> = isMap(target) ? structuredClone(target) : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = mergePatch(out[k], v);
  }
  return out;
}

/** What the wire carries of a body: a key whose value is undefined never reaches it. */
const wire = <T,>(body: T): T => JSON.parse(JSON.stringify(body));

export function sandboxStore(initial: Record<string, any>[] = []): SandboxStore {
  const sandboxes = new Map<string, Record<string, any>>();
  const claims = new Map<string, Record<string, any>>();
  // /apis/<group>/<version>/namespaces/<ns>/<kind>[/<name>[/status]][?query]
  const parse = (p: string) => {
    const [at, query = ""] = p.split("?");
    const m = /^\/apis\/[^/]+\/[^/]+\/namespaces\/([^/]+)\/(sandboxes|sandboxclaims)(?:\/([^/]+))?(\/status)?$/.exec(at);
    if (!m || !at.startsWith(KINDS[m[2] as keyof typeof KINDS])) return null;
    return { ns: m[1], map: m[2] === "sandboxes" ? sandboxes : claims, name: m[3], status: !!m[4], query: new URLSearchParams(query) };
  };
  // A Sandbox's spec as the API server keeps it, its defaults filled in.
  const defaulted = (map: Map<string, Record<string, any>>, o: Record<string, any>) =>
    map === sandboxes ? { ...o, spec: { ...SANDBOX_SPEC_DEFAULTS, ...o.spec } } : o;
  const notFound = (verb: string, p: string) => new Error(`${verb} ${p}: 404 not found`);
  for (const sb of initial) sandboxes.set(sb.metadata.name, defaulted(sandboxes, wire(sb)));
  return {
    holds: (p) => parse(p) !== null,
    sandboxes,
    claims,
    kube: {
      async get(p) {
        const at = parse(p);
        return at?.name ? structuredClone(at.map.get(at.name) ?? null) : null;
      },
      async list(p) {
        const at = parse(p);
        if (!at || at.name) return [];
        const [key, value] = (at.query.get("labelSelector") ?? "").split("=");
        return [...at.map.values()].filter((o) => !key || o.metadata?.labels?.[key] === value).map((o) => structuredClone(o));
      },
      async create(p, body) {
        const at = parse(p);
        if (!at || at.name) throw new Error(`POST ${p}: 405 not a collection this store keeps`);
        const name = body.metadata?.name;
        if (at.map.has(name)) throw new Error(`POST ${p}: 409 ${name} already exists`);
        // The status subresource's alone: a create sets none.
        const { status: _status, ...kept } = wire(body);
        at.map.set(name, defaulted(at.map, { ...kept, metadata: { ...kept.metadata, namespace: at.ns } }));
        return structuredClone(at.map.get(name)!);
      },
      async patch(p, body, type) {
        const at = parse(p);
        if (!at?.name) throw notFound("PATCH", p);
        if (type === "strategic") throw new Error(`PATCH ${p}: 415 a custom resource takes no strategic merge patch`);
        const held = at.map.get(at.name);
        if (!held) throw notFound("PATCH", p);
        const patched = mergePatch(held, wire(body)) as Record<string, any>;
        // Through the status subresource only status changes; through the object, all but status.
        const next = at.status ? { ...held, status: patched.status } : { ...patched, status: held.status };
        if (next.status === undefined) delete next.status;
        // In place, so a test holding the stored object reads it as patched.
        for (const k of Object.keys(held)) delete held[k];
        Object.assign(held, defaulted(at.map, next));
        return structuredClone(held);
      },
      async remove(p) {
        const at = parse(p);
        if (at?.name) at.map.delete(at.name);
      },
      async apply(_p, body) {
        return body;
      },
      async text() {
        return "";
      },
    },
  };
}
