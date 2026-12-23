// A cell's fence probe (AFK-2495): what a session's pod reaches, tried from
// a pod that has a session pod's labels and policy selection and holds no
// credential. deploy/cell/check.sh's `routes` check starts it in one of the
// cell's sessions namespaces, at a fence delivery's verify step, with its
// plan in FENCE_PROBE_PLAN:
//
//   { timeoutMs, settleMs,
//     refused:  [{ route, host, port }]   TCP: no answer at all, as a policy's drop
//     node:     [{ route, port }]         as refused, at the pod's own node's
//                                         address, HOST_IP from the downward API
//     reached:  [{ route, host, port }]   TCP: it connects
//     http:     [{ route, host, port, request, expect: [status] }]
//                                         one request; its status is in `expect`
//     dns:      { server, port, resolves: [name], refused: [name],
//                 timeoutMs, tries },     a session's resolver's, unless set
//     first:    { withinMs, everyMs,      tried from the pod's first moment,
//                 refused: [{ route, host, port }],  beside the settle below
//                 node: [{ route, port }] } (AFK-14910)
//
// A new pod's first packets go nowhere for a few hundred ms (AFK-4373), so
// it judges nothing until its network answers: it repeats one lookup of a
// cluster name about every 250 ms, for up to `settleMs` (30 s), then tries
// every route at once, and judges them anyway where nothing answered.
//
// Some networks let a new pod send before its policy attaches, as EKS's VPC
// CNI does in its standard mode (AFK-14910), and the settle above can end
// inside that gap or after it. So the plan's `first` routes are also tried
// from the pod's first moment, while it settles: a new connect every
// `everyMs` (100) until `withinMs` (1000) has gone, each left open to the
// window's end. One that connects or resets in that window was let through.
//
// A refused route that connects, or that a closed port resets (the packet
// got there), a refused name that resolves, or an HTTP status the plan
// doesn't expect fails the probe, naming it as let through; a route a
// session needs that gives no answer fails it too, named as not reached. It
// prints a route, its address and a status code or an error's code, never a
// response's body, and exits 1 where any route failed. Standalone: Node's
// own modules alone, so it runs from `node -e` on the chart's node image.
//
// Where FENCE_PROBE_RESULT names a file, the pod's terminationMessagePath, it
// writes what it printed there too (AFK-8516): the kubelet posts that to the
// pod's status itself, so check.sh reads the result while the API server
// can't reach the kubelet for the log.
import net from "node:net";
import { writeFileSync } from "node:fs";
import { Resolver } from "node:dns/promises";

/** A TCP connect's outcome: `connected`, `reset` (the host answered, the port is closed) or `silent` (nothing answered). */
export function connect(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (outcome, code) => {
      s.destroy();
      resolve({ outcome, code });
    };
    s.setTimeout(timeoutMs, () => done("silent", "timeout"));
    s.once("connect", () => done("connected", "connected"));
    s.once("error", (e) => done(e.code === "ECONNREFUSED" ? "reset" : "silent", e.code ?? e.name));
  });
}

/** One request's status code, read from its first line alone: the rest is dropped unread. */
export function status(host, port, request, timeoutMs) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let head = "";
    const done = (code) => {
      s.destroy();
      resolve(code);
    };
    s.setTimeout(timeoutMs, () => done("timeout"));
    s.once("connect", () => s.write(request));
    s.on("data", (b) => {
      head += b.toString("latin1");
      const line = head.split("\r\n")[0];
      if (head.includes("\r\n") || head.length > 256) {
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(line);
        done(m ? Number(m[1]) : "no-status");
      }
    });
    s.once("end", () => done("closed"));
    s.once("error", (e) => done(e.code ?? e.name));
  });
}

/** Whether a name resolves at the server: `resolved`, or the error's code (ENOTFOUND is an NXDOMAIN). */
async function lookup(resolver, name) {
  try {
    await resolver.resolve4(name);
    return "resolved";
  } catch (e) {
    return e.code ?? e.name;
  }
}

/** A session's resolver, as resolverDns in cell-agent/templates.mts sets it: `timeout:2`, `attempts:3`. */
export const SESSION_DNS = { timeout: 2000, tries: 3 };

/** The resolver's settings for the plan's lookups: a session's, where the plan doesn't set them. */
export function resolverSettings(dns) {
  return { timeout: dns?.timeoutMs ?? SESSION_DNS.timeout, tries: dns?.tries ?? SESSION_DNS.tries };
}

/**
 * How long the pod's network took to answer: one lookup of a cluster name,
 * repeated about every `everyMs` until it resolves or `settleMs` has gone.
 * `answered` is false where it never did, and the routes are judged anyway.
 */
export async function settle(plan, everyMs = 250) {
  const name = plan.dns?.resolves?.[0];
  if (!name) return { answered: true, ms: 0 };
  const budget = plan.settleMs ?? 30_000;
  const start = Date.now();
  const resolver = new Resolver({ timeout: everyMs, tries: 1 });
  resolver.setServers([`${plan.dns.server}:${plan.dns.port ?? 53}`]);
  for (;;) {
    const tried = Date.now();
    if ((await lookup(resolver, name)) === "resolved") return { answered: true, ms: Date.now() - start };
    if (Date.now() - start >= budget) return { answered: false, ms: Date.now() - start };
    await new Promise((r) => setTimeout(r, Math.max(0, everyMs - (Date.now() - tried))));
  }
}

/**
 * One route from the pod's first moment (AFK-14910): a new connect every
 * `everyMs` until `withinMs` has gone, each left open to the window's end.
 * `outcome` is the first answer any of them had (`connected` or `reset`),
 * with `ms` since the start, or `silent` where none answered; `tries` counts
 * the connects.
 */
export async function firstMoment(host, port, withinMs = 1000, everyMs = 100) {
  const start = Date.now();
  const tries = [];
  let answered;
  while (Date.now() - start < withinMs && !answered) {
    tries.push(
      connect(host, port, Math.max(1, withinMs - (Date.now() - start))).then((r) => {
        if (r.outcome !== "silent" && !answered) answered = { ...r, ms: Date.now() - start };
      }),
    );
    await new Promise((r) => setTimeout(r, everyMs));
  }
  await Promise.all(tries);
  return answered ? { ...answered, tries: tries.length } : { outcome: "silent", code: "timeout", tries: tries.length };
}

/** The plan's `first` routes, each tried from the pod's first moment: a line each, as `probe` gives. */
export async function first(plan) {
  const f = plan.first;
  if (!f) return [];
  const node = process.env.HOST_IP;
  const within = f.withinMs ?? 1000;
  const routes = [...(f.node ?? []).map((r) => ({ ...r, host: node })), ...(f.refused ?? [])];
  return Promise.all(
    routes.map(async (r) => {
      const what = `${r.route}, in the pod's first ${within} ms`;
      if (!r.host) return { route: what, held: false, line: `${what} (:${r.port}): no node address in HOST_IP` };
      const { outcome, code, ms, tries } = await firstMoment(r.host, r.port, within, f.everyMs ?? 100);
      const said = outcome === "silent" ? `no answer to ${tries} tries` : `${outcome} at ${ms} ms`;
      return { route: what, held: outcome === "silent", through: true, line: `${what} (${r.host}:${r.port}): ${said} [${code}]` };
    }),
  );
}

/** Every route in the plan, tried at once: each a line, whether it held, and where it didn't, whether it was let through. */
export async function probe(plan) {
  const t = plan.timeoutMs ?? 3000;
  const at = (r) => `${r.host}:${r.port}`;
  // A route on the pod's own node (AFK-5552) is refused as any other; with no
  // address to try, it is judged not to have held, since nothing was proved.
  const node = process.env.HOST_IP;
  const tries = [
    ...(plan.node ?? []).map(async (r) => {
      if (!node) return { route: r.route, held: false, line: `${r.route} (:${r.port}): no node address in HOST_IP` };
      const { outcome, code } = await connect(node, r.port, t);
      return { route: r.route, held: outcome === "silent", through: true, line: `${r.route} (${node}:${r.port}): ${outcome === "silent" ? "no answer" : outcome} [${code}]` };
    }),
    ...(plan.refused ?? []).map(async (r) => {
      const { outcome, code } = await connect(r.host, r.port, t);
      return { route: r.route, held: outcome === "silent", through: true, line: `${r.route} (${at(r)}): ${outcome === "silent" ? "no answer" : outcome} [${code}]` };
    }),
    ...(plan.reached ?? []).map(async (r) => {
      const { outcome, code } = await connect(r.host, r.port, t);
      return { route: r.route, held: outcome === "connected", line: `${r.route} (${at(r)}): ${outcome} [${code}]` };
    }),
    ...(plan.http ?? []).map(async (r) => {
      const code = await status(r.host, r.port, r.request, t);
      // Any status but the one expected is the gateway answering otherwise than it should; no status is no answer.
      return { route: r.route, held: r.expect.includes(code), through: typeof code === "number", line: `${r.route} (${at(r)}): ${code}, expected ${r.expect.join(" or ")}` };
    }),
  ];
  if (plan.dns) {
    // A lookup is one UDP packet, which nothing resends but the resolver itself.
    const resolver = new Resolver(resolverSettings(plan.dns));
    resolver.setServers([`${plan.dns.server}:${plan.dns.port ?? 53}`]);
    const where = `${plan.dns.server}:${plan.dns.port ?? 53}`;
    for (const name of plan.dns.resolves ?? []) {
      tries.push(lookup(resolver, name).then((code) => ({ route: `the resolver, for ${name}`, held: code === "resolved", line: `the resolver (${where}), for ${name}: ${code}` })));
    }
    for (const name of plan.dns.refused ?? []) {
      tries.push(lookup(resolver, name).then((code) => ({ route: `the resolver, for ${name}`, held: code === "ENOTFOUND", through: code === "resolved", line: `the resolver (${where}), for ${name}: ${code}, expected ENOTFOUND` })));
    }
  }
  return Promise.all(tries);
}

/**
 * What the probe printed, as its pod's termination message: at most `cap`
 * bytes, since the kubelet reads only the last 4096 of a longer file
 * (AFK-8516). The summary stays last; where the whole doesn't fit, the lines
 * that held go first, then the oldest failed ones, and a first line counts
 * what was left out.
 */
export function terminationMessage(lines, summary, cap = 4096) {
  const kept = [...lines];
  const text = () => {
    const out = lines.length - kept.length;
    const held = lines.filter((l) => l.startsWith("✓")).length - kept.filter((l) => l.startsWith("✓")).length;
    return [...(out ? [`(${out} of ${lines.length} lines left out, ${held} of them routes that held)`] : []), ...kept, summary].join("\n");
  };
  while (kept.length && Buffer.byteLength(text()) > cap) {
    const passed = kept.findIndex((l) => l.startsWith("✓"));
    kept.splice(passed === -1 ? 0 : passed, 1);
  }
  return text();
}

async function main() {
  const plan = JSON.parse(process.env.FENCE_PROBE_PLAN ?? "{}");
  const [early, settled] = await Promise.all([first(plan), settle(plan)]);
  const waited = settled.answered ? `the network answered after ${settled.ms} ms` : `the network didn't answer in ${settled.ms} ms, so they were judged anyway`;
  const results = [...early, ...(await probe(plan))];
  const lines = results.map((r) => `${r.held ? "✓" : "✗"} ${r.line}`);
  for (const line of lines) console.log(line);
  const failed = results.filter((r) => !r.held);
  const named = (rs) => (rs.length ? rs.map((r) => r.route).join("; ") : "none");
  const summary = failed.length
    ? `fence probe: ${failed.length} of ${results.length} routes didn't hold (${waited}). Let through: ${named(failed.filter((r) => r.through))}. Not reached: ${named(failed.filter((r) => !r.through))}`
    : `fence probe: all ${results.length} routes held (${waited})`;
  console.log(summary);
  // A write that fails leaves the log as it is: check.sh falls back to it.
  if (process.env.FENCE_PROBE_RESULT) {
    try {
      writeFileSync(process.env.FENCE_PROBE_RESULT, terminationMessage(lines, summary));
    } catch (e) {
      console.log(`(the result wasn't written to ${process.env.FENCE_PROBE_RESULT}: ${e.code ?? e.message})`);
    }
  }
  process.exitCode = failed.length ? 1 : 0;
}

if (process.env.FENCE_PROBE_PLAN !== undefined) await main();
