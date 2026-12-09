#!/usr/bin/env node
/**
 * afk's own load for the soak (AFK-5517, part 12 of AFK-5244's plan), which
 * `.afk/load.yaml` declares: the line run on the place a candidate soaks on.
 * afk runs it once after each journey round there, in a pod of the product's
 * cell that leaves as a replay, so the cell's gateway puts in the place's
 * driver token (`delivery/soak-runs.ts`); run by hand, point SOAK_BASE_URL at
 * a board that takes you some other way.
 *
 * Each run, on the fixture board's Fixture product (SOAK_PRODUCT, `fixture`):
 *
 * - files SOAK_TODOS todos (2: Staging's cell holds two sessions at once),
 *   each carrying an afk-script ({@link doScript}) whose scripted Do adds a
 *   note of its own under `soak/` in Fixture's repo, pushes, waits for its
 *   Verify, lands and closes its todo done. Its Verify passes on the
 *   fixture board's scripted key {@link VERIFY_KEY}, which
 *   `e2e/journeys-seed.ts` writes there;
 * - Starts each, and waits SOAK_WAIT_S (720) for all of them, ending the
 *   session of any still open then, so it holds no room past the run;
 * - prints `afk-soak: load <n>`, the todos closed done whose landing
 *   landed, and from `GET /api/status/soak` the board's own memory (MiB),
 *   crashes and long stalls for the version it runs (`soak-read.ts`), each
 *   line only where the board gave the figure, so a missing one holds the
 *   soak rather than passing it, and `afk-soak: proof`, the board's own
 *   release proof of that version, where it gave one (AFK-5519), and
 *   `afk-soak: build`, its build of its own release in its cell, where it
 *   builds one (AFK-12618), and `afk-soak: ends` and `end`, what its store
 *   keeps of each crash it counts (AFK-13579).
 *
 * Where the board is building that release, or waiting to, it waits for the
 * build's end before it files anything, as long as the load's own `timeout:`
 * (`TIMEOUT_MS`) leaves room past its own wait for the todos (`buildWaitMs`),
 * 32 minutes as afk declares it; past that it files
 * nothing and exits 1, so the run counts nothing and the build has the cell
 * alone.
 *
 * It exits 1 where it couldn't file or start the work or read the board's
 * figures, so the run counts nothing. Plain Node, no install: the pod runs it
 * from a bare clone in the `e2e` check's image.
 */

import { buildWaitMs, landed, reportLines, todoBody, waitForBuild } from "./soak-load-script.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main(env = process.env) {
  const base = (env.SOAK_BASE_URL ?? "").replace(/\/$/, "");
  if (!base) throw new Error("SOAK_BASE_URL names no board");
  const slug = env.SOAK_PRODUCT || "fixture";
  const count = Number(env.SOAK_TODOS || 2);
  const waitMs = Number(env.SOAK_WAIT_S || 720) * 1000;
  const api = async (path, init) => {
    const r = await fetch(`${base}${path}`, { redirect: "manual", signal: AbortSignal.timeout(30_000), ...init, headers: { "content-type": "application/json", ...init?.headers } });
    const text = await r.text();
    if (!r.ok) throw new Error(`${init?.method ?? "GET"} ${path} answered ${r.status}: ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  };
  // Kept apart from the board's build of its own release (AFK-12618): a run beside it would load the cell the build is judged in.
  await waitForBuild(() => api("/api/status/soak"), base, { boundMs: buildWaitMs(waitMs), sleep });
  const { products } = await api("/api/products");
  const product = products.find((p) => p.slug === slug);
  if (!product) throw new Error(`${base} has no product ${slug}`);
  const stamp = new Date().toISOString().slice(0, 16);
  const work = [];
  for (let i = 1; i <= count; i++) {
    const { todo } = await api(`/api/products/${product.id}/todos`, { method: "POST", body: JSON.stringify({ title: `Soak load ${stamp} (${i} of ${count}): land a note`, body: todoBody(slug) }) });
    const session = await api(`/api/todos/${todo.id}/sessions`, { method: "POST", body: "{}" });
    console.log(`soak-load: filed ${todo.ref} and started its Do (session ${session.id})`);
    work.push({ ref: todo.ref, id: todo.id, session: session.id, done: false });
  }
  const until = Date.now() + waitMs;
  while (work.some((w) => !w.done) && Date.now() < until) {
    await sleep(15_000);
    for (const w of work.filter((x) => !x.done)) {
      const pane = await api(`/api/todos/${w.id}`).catch(() => null);
      if (pane?.todo?.state !== "closed") continue;
      w.done = true;
      w.outcome = pane.todo.outcome;
      w.landed = landed(await api(`/api/todos/${w.id}/references?landings=1`).catch(() => null));
      console.log(`soak-load: ${w.ref} closed ${w.outcome}, ${w.landed ? "its landing landed" : "with no landing landed"}`);
    }
  }
  for (const w of work.filter((x) => !x.done)) {
    console.log(`soak-load: ${w.ref} still open after ${waitMs / 1000}s, so its Do is ended`);
    await api(`/api/sessions/${w.session}/end`, { method: "POST", body: "{}" }).catch((e) => console.log(`soak-load: couldn't end ${w.ref}'s Do: ${e.message}`));
  }
  const load = work.filter((w) => w.done && w.outcome === "done" && w.landed).length;
  const figures = await api("/api/status/soak");
  console.log(`soak-load: ${base} runs ${figures.version}, read since ${figures.since ?? "never"}`);
  for (const line of reportLines(load, figures)) console.log(line);
}

main().catch((e) => {
  console.error(`soak-load: ${e.message}`);
  process.exit(1);
});
