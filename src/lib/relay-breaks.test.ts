import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { HANDED_BACK_ENV, ownedRoots } from "./handed-back-reads";
import { relaysIn } from "./relay-breaks";

/**
 * Every relay in the tree passes an upstream break on, by both of rule 2.31's
 * routes (Verification standard, AFK-10629): what a relay is, and what each
 * route reads, are `relay-breaks.ts`'s.
 *
 * It reads every non-test `.ts`, `.mts`, `.cjs`, `.mjs` and `.js` file in the
 * tree, and every chart template under `deploy/`, as text.
 */

const ROOT = path.resolve(__dirname, "../..");
const SKIPPED = new Set(["node_modules", ".git", ".next"]);
const HANDED_BACK = ownedRoots(JSON.parse(process.env[HANDED_BACK_ENV] || "[]") as string[]);

/** Whether the walk leaves a file or directory out: what no check reads, the store's copy and what a check hands back. */
const leftOut = (name: string, rel: string) => SKIPPED.has(name) || rel === "docs/store" || HANDED_BACK.some((r) => rel === r || rel.startsWith(`${r}/`));

/** Whether a file is read: a non-test source, or a chart template. */
const read = (rel: string) => (/\.(ts|mts|cjs|mjs|js)$/.test(rel) && !/\.test\./.test(rel)) || /^deploy\/.*\/templates\/[^/]+\.yaml$/.test(rel);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = path.relative(ROOT, full);
    if (leftOut(name, rel)) continue;
    if (statSync(full).isDirectory()) sources(full, out);
    else if (read(rel)) out.push(rel);
  }
  return out;
}

const relays = sources(ROOT).flatMap((file) => relaysIn(readFileSync(path.join(ROOT, file), "utf8")).map((r) => ({ file, ...r })));

describe("the tree's relays", () => {
  it("are found, each of those known by its file", () => {
    const count = (file: string) => relays.filter((r) => r.file === file).length;
    expect({
      kiro: count("src/lib/kiro-fence.ts"),
      pod: count("src/lib/pod-forwarder.ts"),
      page: count("src/lib/page-relay.ts"),
      vm: count("mac-agent/vm-runner.mts"),
      cell: count("cell-agent/agent.mts"),
      templates: count("cell-agent/templates.mts"),
      recorder: count("plugin/afk/driving/http-rec.cjs"),
      zot: count("deploy/hub/chart/templates/zot.yaml"),
    }).toEqual({ kiro: 1, pod: 1, page: 1, vm: 1, cell: 2, templates: 2, recorder: 1, zot: 1 });
  });

  it("each pass an upstream break on, where it closes mid-body and where it resets after the headers", () => {
    const missing = relays.flatMap((r) => [
      ...(r.closes ? [] : [`${r.file}:${r.line}: \`${r.answer}\` closing incomplete leaves its client's answer open: destroy it on \`${r.answer}\`'s close where \`${r.answer}.complete\` is false (rule 2.31)`]),
      ...(r.resets ? [] : [`${r.file}:${r.line}: the upstream request's error past the headers doesn't destroy its client's answer: \`if (res.headersSent) res.destroy()\` in its error listener (rule 2.31)`]),
    ]);
    expect(missing).toEqual([]);
  });
});

describe("the relay reader", () => {
  const one = (text: string) => {
    const found = relaysIn(text);
    expect(found).toHaveLength(1);
    return { closes: found[0]!.closes, resets: found[0]!.resets };
  };

  it("fails a pipe with no close guard, whose error listener ends the answer once the headers are out (the Mac VM's proxy before AFK-10629)", () => {
    expect(
      one(`const up = httpRequest(opts, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { Connection: "close" });
    res.end();
  });`),
    ).toEqual({ closes: false, resets: false });
  });

  it("fails an error listener that writes words into the answer once the headers are out (the push forwarder and recorder before AFK-10629)", () => {
    expect(
      one(`const up = send(url, opts, (r) => {
        res.writeHead(r.statusCode ?? 502, out);
        r.once("close", () => {
          if (!r.complete) res.destroy();
        });
        r.pipe(res);
      });
      up.on("error", (e) => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        res.end(\`\${e.message}\\n\`);
      });`),
    ).toEqual({ closes: true, resets: false });
  });

  it("passes a close guard reading complete, and an error listener that destroys past the headers", () => {
    expect(
      one(`const up = httpRequest(opts, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.once("close", () => {
      if (!r.complete) res.destroy();
    });
    r.pipe(res);
  });
  up.on("error", (e) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(502).end();
  });`),
    ).toEqual({ closes: true, resets: true });
  });

  it("passes an error listener on the upstream answer that destroys (the Kiro fence)", () => {
    expect(
      one(`up.on("response", (r) => {
    res.writeHead(r.statusCode ?? 502, back);
    r.pipe(res);
    r.on("error", (e) => {
      res.destroy();
    });
  });
  up.on("error", (e) => {
    if (res.headersSent) res.destroy();
    else say(502, "unreachable");
  });`),
    ).toEqual({ closes: true, resets: true });
  });

  it("passes a pipeline whose callback destroys, and a one-line error listener (the hub's Zot gate)", () => {
    expect(
      one(`const up = http.request(opts, (r) => {
  res.writeHead(r.statusCode, r.statusMessage, pass(r.rawHeaders));
  pipeline(r, res, (err) => err && res.destroy(err));
});
up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));`),
    ).toEqual({ closes: true, resets: true });
    // A pipeline whose callback only logs passes no break on.
    expect(
      one(`const up = http.request(opts, (r) => {
  res.writeHead(r.statusCode, r.headers);
  pipeline(r, res, (err) => err && console.log(err));
});`),
    ).toEqual({ closes: false, resets: false });
  });

  it("passes an error listener that calls a function of the file's own that destroys past the headers (each forwarder's refuse)", () => {
    const refuse = `function refuse(res, status, words) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status).end(words);
}
`;
    const relay = `out.on("response", (r) => {
  res.writeHead(r.statusCode ?? 502, r.statusMessage, r.rawHeaders);
  r.once("close", () => {
    if (!r.complete) res.destroy();
  });
  r.pipe(res);
});
out.on("error", () => refuse(res, 502, "unreachable"));`;
    expect(one(refuse + relay)).toEqual({ closes: true, resets: true });
    // A refuse that ends the answer whatever was sent passes nothing.
    expect(one(`function refuse(res, status, words) {\n  if (!res.headersSent) res.writeHead(status);\n  res.end(words);\n}\n${relay}`)).toEqual({ closes: true, resets: false });
  });

  it("reads no relay where the upstream status is copied but nothing is piped, or a fixed status is written", () => {
    expect(relaysIn(`res.writeHead(r.statusCode ?? 502, r.headers);\nres.end(JSON.stringify(body));`)).toEqual([]);
    expect(relaysIn(`res.writeHead(200, { "content-type": "application/x-tar" });\nup.pipe(res);`)).toEqual([]);
  });
});
