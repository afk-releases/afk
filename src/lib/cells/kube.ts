import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request } from "node:https";

/**
 * The hub's own Kubernetes API, from inside its pod (AFK-811), as its service
 * account: afk's server asks its cluster that cert-manager sign a cell's
 * client certificate, and makes and execs into people's shell pods
 * (AFK-1124, `shell-pods/`). Plain HTTPS with the mounted token and CA, so
 * the server carries no Kubernetes client.
 */
export interface Kube {
  get(path: string): Promise<Record<string, unknown> | null>;
  create(path: string, body: unknown): Promise<Record<string, unknown>>;
  /** PUT: an object replaced whole, as it was read with its resourceVersion (AFK-1066's leader slice). */
  replace?(path: string, body: unknown): Promise<Record<string, unknown>>;
  remove(path: string): Promise<void>;
  /** GET as text, for what the API answers in plain text: a pod's log (AFK-4064). */
  text?(path: string): Promise<string>;
}

const SA = "/var/run/secrets/kubernetes.io/serviceaccount";

/** The namespace the server runs in: where its CertificateRequests go. */
export function ownNamespace(): string {
  if (process.env.AFK_CELLS_CERT_NAMESPACE) return process.env.AFK_CELLS_CERT_NAMESPACE;
  try {
    return readFileSync(`${SA}/namespace`, "utf8").trim();
  } catch {
    return "afk";
  }
}

let override: Kube | null = null;

/** For tests: stand the API on a fake; null restores the pod's own. */
export function setKubeForTests(kube: Kube | null): void {
  override = kube;
}

export function kube(): Kube {
  return override ?? inCluster();
}

/**
 * Where the cluster's API is, and how to be let in: the pod's own service
 * account, or `AFK_KUBE_PROXY`, a `kubectl proxy` (started with
 * `--disable-filter`, so exec passes) that a rehearsal of a hub on a Mac
 * points at its own cluster (AFK-1124). Never set on a hub.
 */
export interface KubeEndpoint {
  /** `https://host:port` in a pod, the proxy's `http://…` on a rehearsal. */
  base: string;
  headers(): Record<string, string>;
  ca(): Buffer | undefined;
}

export function kubeEndpoint(): KubeEndpoint {
  const proxy = process.env.AFK_KUBE_PROXY;
  if (proxy) return { base: proxy.replace(/\/+$/, ""), headers: () => ({}), ca: () => undefined };
  const host = process.env.KUBERNETES_SERVICE_HOST;
  const port = process.env.KUBERNETES_SERVICE_PORT ?? "443";
  if (!host) throw new Error("afk is not running in a cluster, so it can't reach the cluster's API");
  return {
    base: `https://${host.includes(":") ? `[${host}]` : host}:${port}`,
    headers: () => ({ authorization: `Bearer ${readFileSync(`${SA}/token`, "utf8").trim()}` }),
    ca: () => readFileSync(`${SA}/ca.crt`),
  };
}

function inCluster(): Kube {
  const endpoint = kubeEndpoint();
  const url = new URL(endpoint.base);
  const send = url.protocol === "http:" ? httpRequest : request;
  const call = (method: string, path: string, body?: unknown, accept = "application/json") =>
    new Promise<{ status: number; json: Record<string, unknown> | null; text: string }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const req = send(
        {
          host: url.hostname.replace(/^\[|\]$/g, ""),
          port: url.port,
          path,
          method,
          ca: endpoint.ca(),
          headers: {
            ...endpoint.headers(),
            accept,
            ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}),
          },
          timeout: 15_000,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          // An answer cut after its headers raises no error on the request, and
          // its timeout goes with the socket, so only the response tells (AFK-8646).
          res.on("error", (e) => reject(new Error(`the cluster's API broke off its answer to ${method} ${path}: ${e.message}`)));
          res.on("data", (c: string) => (text += c));
          res.on("end", () => {
            let json: Record<string, unknown> | null = null;
            try {
              json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
            } catch {
              // Not JSON: the status says enough.
            }
            resolve({ status: res.statusCode ?? 0, json, text });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`the cluster's API did not answer ${method} ${path}`)));
      req.on("error", reject);
      if (data) req.write(data);
      req.end();
    });
  const fail = (what: string, r: { status: number; json: Record<string, unknown> | null; text: string }) =>
    new Error(`${what}: the cluster's API answered ${r.status} ${String(r.json?.message ?? "")}`.trim());
  return {
    async get(path) {
      const r = await call("GET", path);
      if (r.status === 404) return null;
      if (r.status >= 300) throw fail(`GET ${path}`, r);
      return r.json;
    },
    async create(path, body) {
      const r = await call("POST", path, body);
      if (r.status >= 300) throw fail(`POST ${path}`, r);
      return r.json ?? {};
    },
    async replace(path, body) {
      const r = await call("PUT", path, body);
      if (r.status >= 300) throw fail(`PUT ${path}`, r);
      return r.json ?? {};
    },
    async remove(path) {
      const r = await call("DELETE", path);
      if (r.status >= 300 && r.status !== 404) throw fail(`DELETE ${path}`, r);
    },
    async text(path) {
      const r = await call("GET", path, undefined, "text/plain, */*");
      if (r.status >= 300) throw fail(`GET ${path}`, r);
      return r.text;
    },
  };
}
