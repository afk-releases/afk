import { AsyncLocalStorage } from "node:async_hooks";
import childProcess from "node:child_process";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

/**
 * What a call reaches outside the process (AFK-1744): each subprocess it
 * starts and each fetch it makes, counted as `countStatements` counts what
 * it asks of the store. Releases' cost on afk's board was git calls and
 * health fetches, which no statement count sees (AFK-1672).
 *
 * The suite's alone: importing it wraps `node:child_process`, `fetch` and
 * `node:http`'s and `node:https`'s requests,
 * and a call outside `countOutside` passes straight through.
 * Import this before anything that holds a `promisify(execFile)` of its own,
 * which would keep the unwrapped function.
 */

/** One call's reach: each subprocess as `cmd arg…`, and each fetch or HTTP request as its URL's origin and path. */
export interface Outside {
  spawned: string[];
  fetched: string[];
}

const counting = new AsyncLocalStorage<Outside>();

const SPAWNERS = ["execFile", "exec", "spawn", "fork", "execFileSync", "execSync", "spawnSync"] as const;

let installed = false;

function install() {
  if (installed) return;
  installed = true;
  const cp = childProcess as unknown as Record<string, unknown>;
  for (const name of SPAWNERS) {
    const original = cp[name] as ((...args: unknown[]) => unknown) & { [promisify.custom]?: unknown };
    const wrapped = function (this: unknown, ...args: unknown[]) {
      note(args);
      return original.apply(this, args);
    } as typeof original;
    const custom = original[promisify.custom] as ((...args: unknown[]) => unknown) | undefined;
    if (custom) {
      Object.defineProperty(wrapped, promisify.custom, {
        value: (...args: unknown[]) => {
          note(args);
          return custom(...args);
        },
      });
    }
    cp[name] = wrapped;
  }
  syncBuiltinESMExports();

  for (const [scheme, mod] of [["http:", http], ["https:", https]] as const) {
    const m = mod as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of ["request", "get"]) {
      const original = m[name];
      m[name] = function (this: unknown, ...args: unknown[]) {
        const c = counting.getStore();
        if (c) c.fetched.push(requestUrl(scheme, args[0]));
        return original.apply(this, args);
      };
    }
  }
  syncBuiltinESMExports();

  const fetchBefore = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const c = counting.getStore();
    if (c) {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      c.fetched.push(`${url.origin}${url.pathname}`);
    }
    return await fetchBefore(input, init);
  }) as typeof fetch;
}

/** Where a `request(url | options, …)` goes, as a fetch's origin and path. */
function requestUrl(scheme: string, target: unknown): string {
  if (typeof target === "string" || target instanceof URL) {
    const url = new URL(target);
    return `${url.origin}${url.pathname}`;
  }
  const o = (target ?? {}) as { protocol?: string; host?: string; hostname?: string; port?: number | string; path?: string };
  const host = o.hostname ?? o.host ?? "localhost";
  return `${o.protocol ?? scheme}//${host}${o.port ? `:${o.port}` : ""}${(o.path ?? "/").split("?")[0]}`;
}

function note(args: unknown[]) {
  const c = counting.getStore();
  if (!c) return;
  const [cmd, rest] = args;
  const argv = Array.isArray(rest) ? rest.filter((a): a is string => typeof a === "string") : [];
  c.spawned.push([String(cmd), ...argv].join(" ").slice(0, 200));
}

install();

/** Run `fn`, counting what it reaches outside the process. */
export async function countOutside<T>(fn: () => Promise<T>): Promise<{ value: T } & Outside> {
  install();
  const c: Outside = { spawned: [], fetched: [] };
  const value = await counting.run(c, fn);
  return { value, ...c };
}
