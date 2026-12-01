/**
 * The GitHub stand-in as a process of its own (AFK-10410), for a Do's own
 * server running as a hub to reach through a fixture connection, and the
 * script of acts a person or another app makes there.
 *
 *   npx tsx scripts/github-stand-in.mts serve [--port N] [--root DIR] [--out FILE]
 *   npx tsx scripts/github-stand-in.mts act <act> '<json>' [--from FILE]
 *
 * `serve` prints, and writes to `--out` (mode 600), the stand-in's origin,
 * its REST and GraphQL URLs and its control token, then serves until it is
 * stopped. `act` reads them back from `--from` (the same file) and posts one
 * act, printing GitHub's answer: `repo`, `token`, `rules`, `check`, `status`,
 * `approve`, `request-changes`, `review`, `comment`, `line-comment`, `push`,
 * `merge`, `close`, `race`, `computing`, `checks`, and for auto-merge and
 * main's merge queue (AFK-10417) `auto-merge`, `enqueue`, `queue-remove` and
 * `queue`; `check` and `status` take `queue`, a queued pull request's
 * number, to report on the queue's branch; and for afk's GitHub App
 * (AFK-10418) `app`, then `installation`, which an owner also changes the
 * installation's permissions by. For example:
 *
 *   act repo '{"repo":"acme/app","rules":{"requiredApprovals":1,"requiredChecks":["ci"]}}'
 *   act token '{"login":"afk-bot"}'
 *   act app '{"slug":"afk-fixture","name":"afk fixture"}'
 *   act installation '{"id":7001,"owner":"acme","repos":["app"],"permissions":{"contents":"write","pull_requests":"write","checks":"read","statuses":"read"}}'
 *   act check '{"repo":"acme/app","pull":1,"name":"ci","conclusion":"failure","summary":"2 tests failed"}'
 *   act approve '{"repo":"acme/app","pull":1,"as":"jo"}'
 *   act race '{"repo":"acme/app"}'
 *   act rules '{"repo":"acme/app","mergeQueue":true,"queueMethod":"rebase"}'
 *   act check '{"repo":"acme/app","queue":2,"name":"ci","conclusion":"failure"}'
 *
 * A fixture connection then names `<origin>/acme/app.git` as its place, with
 * the token, and the API answers at `<origin>/api/v3`. Test-only: no image
 * carries it.
 */
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { githubStandIn } from "./github-stand-in/server";

const HELP = `usage: github-stand-in serve [--port N] [--root DIR] [--out FILE]
       github-stand-in act <act> '<json>' [--from FILE]`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { port: { type: "string" }, root: { type: "string" }, out: { type: "string" }, from: { type: "string" }, help: { type: "boolean" } },
});
const [command, act, args] = positionals;

if (values.help || !command) {
  console.log(HELP);
} else if (command === "serve") {
  const gh = await githubStandIn({ port: values.port ? Number(values.port) : undefined, root: values.root });
  const said = JSON.stringify({ origin: gh.origin, api: gh.api, graphql: gh.graphql, control: gh.control, root: gh.state.root }, null, 2);
  if (values.out) {
    writeFileSync(values.out, said + "\n", { mode: 0o600 });
    chmodSync(values.out, 0o600);
  }
  console.log(said);
  const stop = () => void gh.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} else if (command === "act" && act) {
  const at = JSON.parse(readFileSync(values.from ?? "github-stand-in.json", "utf8")) as { origin: string; control: string };
  const res = await fetch(`${at.origin}/_stand-in/${act}`, { method: "POST", headers: { authorization: `Bearer ${at.control}`, "content-type": "application/json" }, body: args ?? "{}" });
  console.log(JSON.stringify(await res.json(), null, 2));
  if (!res.ok) process.exit(1);
} else {
  console.error(HELP);
  process.exit(2);
}
