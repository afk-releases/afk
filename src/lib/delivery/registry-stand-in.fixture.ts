import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * A stand-in OCI registry for the suite (AFK-12419): manifests by tag and
 * digest, blobs read whole or by range, chunked and monolithic uploads,
 * and, where it is given a login and a token, sign-in as a registry like
 * ghcr.io asks for it: a 401 with a Bearer challenge naming its `/token`
 * realm, which takes the login and token as Basic auth for a push, and
 * gives an anonymous reader a token only where `anonymousReads` is on.
 * Given a `patchMax`, it refuses a PATCH body over it as ghcr.io refuses one
 * over 4 MiB, with a 416 and ghcr's words (AFK-13441); without one it takes
 * a PATCH of any size. Given `redirect`, a read of a blob, or of a
 * manifest, answers 307 to `/cdn/<repo>/<digest>`, which serves it to anyone,
 * as ghcr.io sends a blob to its CDN (AFK-12421). Served from a test's own
 * process, over HTTP or HTTPS.
 */

const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** ghcr.io's refusal of a PATCH body over its limit, word for word. */
const TOO_LARGE = (max: number) =>
  JSON.stringify({ errors: [{ code: "REQUESTED_RANGE_NOT_SATISFIABLE", message: `the request body is too large and exceeds the maximum permissible limit of ${(max / 2 ** 20).toFixed(2)}MiB` }] });

/** One request as the stand-in reads it. */
interface Asked {
  method: string;
  url: URL;
  auth: string | null;
  body: Buffer;
  header: (name: string) => string;
  reply: (status: number, headers?: Record<string, string>, out?: Buffer) => void;
}

export class StandInRegistry {
  blobs = new Map<string, Map<string, Buffer>>();
  manifests = new Map<string, Map<string, { body: Buffer; type: string }>>();
  uploads = new Map<string, { repo: string; data: Buffer }>();
  /** Every request, `<method> <path>`, and the Authorization it carried, so a test reads what reached it. */
  seen: { line: string; auth: string | null }[] = [];
  /** The length of each PATCH body it took or refused. */
  patches: number[] = [];
  /** Each manifest put, `<repo>:<ref>`. */
  puts: string[] = [];
  /** A manifest read answering another digest than it holds, for a read-back that doesn't match. */
  lie: string | null = null;
  private next = 0;
  private issued = new Map<string, "push" | "pull">();

  constructor(readonly o: { login?: { user: string; token: string }; anonymousReads?: boolean; base?: () => string; patchMax?: number; redirect?: "blobs" | "manifests" } = {}) {}

  blob(repo: string, data: Buffer): { digest: string; size: number } {
    if (!this.blobs.has(repo)) this.blobs.set(repo, new Map());
    this.blobs.get(repo)!.set(sha(data), data);
    return { digest: sha(data), size: data.length };
  }

  manifest(repo: string, ref: string, body: Buffer, type: string): string {
    if (!this.manifests.has(repo)) this.manifests.set(repo, new Map());
    this.manifests.get(repo)!.set(ref, { body, type });
    this.manifests.get(repo)!.set(sha(body), { body, type });
    return sha(body);
  }

  /** The digest `repo:ref` holds, or null. */
  tagged(repo: string, ref: string): string | null {
    const m = this.manifests.get(repo)?.get(ref);
    return m ? sha(m.body) : null;
  }

  /** What a request may do: anything where the registry has no login, else what its Bearer token was issued for. */
  private grant(auth: string | null): "push" | "pull" | null {
    if (!this.o.login) return "push";
    const bearer = /^Bearer (.+)$/.exec(auth ?? "")?.[1];
    return (bearer && this.issued.get(bearer)) || null;
  }

  /** Whether a request may go on: a push needs a push token, a read any token. */
  private may(a: Asked, push: boolean): boolean {
    const g = this.grant(a.auth);
    return push ? g === "push" : g !== null;
  }

  private realm(a: Asked): string {
    return `${this.o.base?.() ?? `http://${a.url.host}`}/token`;
  }

  private challenge(a: Asked, repo: string | null, push: boolean): void {
    const scope = repo ? `,scope="repository:${repo}:${push ? "pull,push" : "pull"}"` : "";
    a.reply(401, { "WWW-Authenticate": `Bearer realm="${this.realm(a)}",service="stand-in"${scope}` }, Buffer.from('{"errors":[{"code":"UNAUTHORIZED"}]}'));
  }

  /** The token endpoint: the login's token as Basic auth earns a push, no sign-in a read where anonymous reads are on. */
  private token(a: Asked): void {
    const basic = /^Basic (.+)$/.exec(a.auth ?? "")?.[1];
    const grant = basic ? this.basicGrant(basic) : this.o.anonymousReads ? "pull" : null;
    if (!grant) return a.reply(401, {}, Buffer.from('{"errors":[{"code":"DENIED"}]}'));
    const t = `t${this.next++}${grant}`;
    this.issued.set(t, grant);
    a.reply(200, { "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ token: t })));
  }

  private basicGrant(basic: string): "push" | null {
    const [user, token] = Buffer.from(basic, "base64").toString().split(":");
    const login = this.o.login!;
    return user === login.user && token === login.token ? "push" : null;
  }

  /** The server's handler, for `createServer`. */
  handler = (req: IncomingMessage, res: ServerResponse): void => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const method = req.method!;
      const a: Asked = {
        method,
        url: new URL(req.url!, "http://127.0.0.1"),
        auth: req.headers.authorization ?? null,
        body: Buffer.concat(parts),
        header: (name) => String(req.headers[name] ?? ""),
        reply: (status, headers = {}, out) => {
          res.writeHead(status, headers);
          res.end(method === "HEAD" ? undefined : out);
        },
      };
      this.seen.push({ line: `${method} ${a.url.pathname}`, auth: a.auth });
      this.route(a);
    });
  };

  private route(a: Asked): void {
    const p = a.url.pathname;
    if (p === "/token" && this.o.login) return this.token(a);
    // A registry that signs in asks for it at its base too, as ghcr.io does, so a client pinging it first learns the realm.
    if (p === "/v2/") return this.may(a, false) ? a.reply(200, {}, Buffer.from("{}")) : this.challenge(a, null, false);
    const routes: [RegExp, (a: Asked, repo: string, ref: string) => void][] = [
      [/^\/cdn\/(.+)\/(sha256:[0-9a-f]{64})$/, this.cdnRoute],
      [/^\/v2\/(.+)\/tags\/(list)$/, this.tagsRoute],
      [/^\/v2\/(.+)\/manifests\/([^/]+)$/, this.manifestRoute],
      [/^\/v2\/(.+)\/blobs\/uploads\/([^/]*)$/, this.uploadRoute],
      [/^\/v2\/(.+)\/blobs\/(sha256:[0-9a-f]{64})$/, this.blobRoute],
    ];
    for (const [re, to] of routes) {
      const m = re.exec(p);
      if (m) return to(a, m[1], m[2]);
    }
    a.reply(400, {}, Buffer.from("unknown"));
  }

  private manifestRoute = (a: Asked, repo: string, ref: string): void => {
    const push = a.method === "PUT";
    if (!this.may(a, push)) return this.challenge(a, repo, push);
    if (push) {
      this.manifest(repo, ref, a.body, a.header("content-type"));
      this.puts.push(`${repo}:${ref}`);
      return a.reply(201, { "Docker-Content-Digest": sha(a.body) });
    }
    const held = this.manifests.get(repo)?.get(ref);
    if (!held) return a.reply(404, {}, Buffer.from('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}'));
    if (this.o.redirect === "manifests") return a.reply(307, { Location: `/cdn/${repo}/${sha(held.body)}` });
    const digest = this.lie === `${repo}:${ref}` ? `sha256:${"0".repeat(64)}` : sha(held.body);
    a.reply(200, { "Content-Type": held.type, "Docker-Content-Digest": digest }, held.body);
  };

  /** A redirected read, as a registry's blob host answers it: what the repository holds at the digest, with no sign-in. */
  private cdnRoute = (a: Asked, repo: string, digest: string): void => {
    const held = this.blobs.get(repo)?.get(digest) ?? this.manifests.get(repo)?.get(digest)?.body;
    return held ? a.reply(200, {}, held) : a.reply(404);
  };

  /** A repository's tags, as a registry lists them: every name it holds a manifest at that isn't a digest. */
  private tagsRoute = (a: Asked, repo: string): void => {
    if (!this.may(a, false)) return this.challenge(a, repo, false);
    const tags = [...(this.manifests.get(repo)?.keys() ?? [])].filter((t) => !t.startsWith("sha256:"));
    a.reply(200, { "Content-Type": "application/json" }, Buffer.from(JSON.stringify({ name: repo, tags })));
  };

  private uploadRoute = (a: Asked, repo: string, id: string): void => {
    if (!this.may(a, true)) return this.challenge(a, repo, true);
    if (a.method === "POST") {
      const u = `u${this.next++}`;
      this.uploads.set(u, { repo, data: Buffer.alloc(0) });
      return a.reply(202, { Location: `/v2/${repo}/blobs/uploads/${u}` });
    }
    const up = this.uploads.get(id);
    if (!up) return a.reply(404);
    if (a.method === "PATCH") return this.patch(a, up, `/v2/${repo}/blobs/uploads/${id}`);
    up.data = Buffer.concat([up.data, a.body]);
    if (sha(up.data) !== a.url.searchParams.get("digest")) return a.reply(400, {}, Buffer.from("digest"));
    this.blob(repo, up.data);
    this.uploads.delete(id);
    a.reply(201);
  };

  /** A PATCH into an upload, its body's length counted: refused with ghcr.io's 416 where it runs past `patchMax`, else added to the upload. */
  private patch(a: Asked, up: { data: Buffer }, loc: string): void {
    this.patches.push(a.body.length);
    const max = this.o.patchMax;
    if (max !== undefined && a.body.length > max) return a.reply(416, { "Content-Type": "application/json" }, Buffer.from(TOO_LARGE(max)));
    up.data = Buffer.concat([up.data, a.body]);
    a.reply(202, { Location: loc, Range: `0-${up.data.length - 1}` });
  }

  private blobRoute = (a: Asked, repo: string, digest: string): void => {
    if (!this.may(a, false)) return this.challenge(a, repo, false);
    const data = this.blobs.get(repo)?.get(digest);
    if (!data) return a.reply(404);
    const r = /^bytes=(\d+)-(\d+)$/.exec(a.header("range"));
    if (a.method === "HEAD") return a.reply(200, { "Content-Length": String(data.length) });
    if (this.o.redirect === "blobs" && !r) return a.reply(307, { Location: `/cdn/${repo}/${digest}` });
    if (!r) return a.reply(200, {}, data);
    a.reply(206, {}, data.subarray(Number(r[1]), Number(r[2]) + 1));
  };
}
