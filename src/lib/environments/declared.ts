import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Product, ProductRepo } from "../domain/products";
import { instanceScope } from "../session-name";
import { cellHost, cellNamespace, placeOfClient, type Place } from "./place";
import { ENVIRONMENT_PATH, ENVIRONMENTS_PORT, EnvironmentSpecError, fill, parseEnvironmentSpec, type EnvironmentName, type EnvironmentSpec, type Fill } from "./spec";

/**
 * What a product declares about its environments (AFK-637), read from the
 * shared checkout of the repo that carries `.afk/environment.yaml`. The
 * checkout is main, as the lander keeps it, so this is main's declaration.
 * Cached by the file's mtime: product views read it on every request.
 */

export interface Declared {
  repo: ProductRepo;
  spec: EnvironmentSpec | null;
  /** Why the file could not be read, where it could not. */
  error: string | null;
}

const g = globalThis as unknown as { __afkEnvSpecs?: Map<string, { mtimeMs: number; declared: Omit<Declared, "repo"> }> };
const cache = (g.__afkEnvSpecs ??= new Map());

/** The product's declaration, or null where no repo carries one. */
export function declaredEnvironment(product: Pick<Product, "repos">): Declared | null {
  for (const repo of product.repos) {
    if (!repo.cloned) continue;
    const file = path.join(/*turbopackIgnore: true*/ repo.localPath, ENVIRONMENT_PATH);
    let mtimeMs: number;
    try {
      mtimeMs = statSync(/*turbopackIgnore: true*/ file).mtimeMs;
    } catch {
      continue;
    }
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === mtimeMs) return { repo, ...hit.declared };
    let declared: Omit<Declared, "repo">;
    try {
      declared = { spec: parseEnvironmentSpec(readFileSync(/*turbopackIgnore: true*/ file, "utf8")), error: null };
    } catch (e) {
      declared = { spec: null, error: e instanceof EnvironmentSpecError ? e.message : `could not read it: ${(e as Error).message}` };
    }
    cache.set(file, { mtimeMs, declared });
    return { repo, ...declared };
  }
  return null;
}

/** This instance's prefix, so the tier's and a scratch server's environments never take the real board's. */
function scopePrefix(): string {
  const scope = instanceScope();
  return scope ? `${scope.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase()}-` : "";
}

function dns(label: string, max: number): string {
  return label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
}

/** A delivery's own host where it fills `${host}` (AFK-1195): `stg.acme-shop.localhost`. Subdomains of it are its too. */
export function hostOf(product: Pick<Product, "slug">, env: EnvironmentName): string {
  return `${env}.${dns(`${scopePrefix()}${product.slug}`, 63)}.localhost`;
}

/**
 * What an environment's names are where it runs (AFK-814): its namespace,
 * host, how a browser reaches it, and the Gateway a route attaches to: in a
 * cell, the cell's own, on 443. Null where it runs nowhere: a client no cell
 * serves, or any on the dev server.
 */
export interface EnvironmentNames {
  place: Place;
  namespace: string;
  host: string;
  scheme: string;
  port: number;
  gateway: Fill["gateway"];
}

export function environmentNames(product: Pick<Product, "slug" | "clientId">, env: string): EnvironmentNames | null {
  const place = placeOfClient(product.clientId);
  if (place.kind !== "cell") return null;
  const e = place.environments;
  return {
    place,
    namespace: cellNamespace(e.cell, product.slug, env),
    host: cellHost(e, product.slug, env),
    scheme: "https",
    port: 443,
    gateway: e.ingress === "gateway" && e.gateway ? e.gateway : { name: "", namespace: "" },
  };
}

/** The placeholders an environment's names fill. */
export function namesFill(names: EnvironmentNames, env: string): Partial<Fill> {
  return { env, namespace: names.namespace, host: names.host, port: names.port, scheme: names.scheme, gateway: names.gateway };
}

/** Where an environment is opened: the file's `open`, filled. */
export function environmentUrl(product: Product, env: EnvironmentName): string {
  const d = declaredEnvironment(product);
  const names = environmentNames(product, env);
  if (!names) return "";
  const fallback = `${names.scheme}://${names.host}${names.port === 443 ? "" : `:${names.port}`}/`;
  if (d?.spec?.kind !== "cluster") return fallback;
  try {
    return fill(d.spec.open, namesFill(names, env));
  } catch {
    return fallback;
  }
}

export { ENVIRONMENTS_PORT };
