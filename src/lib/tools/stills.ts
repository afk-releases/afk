import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { parseChecks, CHECKS_PATH } from "../checks";
import { getProduct, getTodo } from "../store/bound/products";
import { nameStill } from "../store/bound/stills";
import { bareRepoPath } from "../git-remote";
import type { Seat } from "../session-channels";
import { criteriaOf, stillLineOf } from "../still-take";
import { allAccepted, branchHead, recordTodo } from "../todo-accepts";
import { defTool, type HarnessTool } from "../harness-tool";
import { ownBranch, OWN_BRANCH_FIELD } from "../own-branch";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

const exec = promisify(execFile);

/** A path in the repo, relative to its root and never outside it. */
const inRepo = (p: string) => !p.startsWith("/") && !p.split("/").includes("..") && !/[\0\n]/.test(p);

/**
 * A Do names its todo's still (AFK-1866, P8 of AFK-1826's plan): the product's
 * own test that takes the screenshot its `Still:` line names, and the
 * attachment it leaves in its report. Nothing goes in the repo: afk keeps it
 * against the todo. `record_journeys` (AFK-5505) has the stills sweep run the
 * test at the Do's branch head before it lands, with a recording of each
 * journey the criteria name, and puts each to a person in the Inbox; `land`
 * refuses until each is accepted (`todo-accepts.ts`). A still named and never
 * taken before landing is still taken at the landed commit, as before. Only
 * a Do on its own todo holds them.
 */
export function stillTools(seat: Seat): HarnessTool[] {
  return [
    defTool(
      "name_still",
      "Name the still that meets your todo's `Still:` line: the check in the repo's .afk/checks.yaml that runs the product's own Playwright test, the test (file and test name), and the name of the screenshot the test attaches to the report (`testInfo.attach(name, { body: await page.screenshot(), contentType: \"image/png\" })`). Call it before record_journeys, which has afk run that one test at your pushed branch's head with the check's command plus `<file> --grep <name> --reporter=list,blob`, so the command must pass extra arguments through to the runner, store the attachment, and put it to a person in the Inbox to accept before you land. Calling it again before it is taken replaces what you named.",
      {
        repo: z.string().min(1).max(100).describe("The repo the landing is of"),
        check: z.string().min(1).max(100).describe("The check in that repo's .afk/checks.yaml, on main, that runs the test"),
        test: z
          .object({
            file: z.string().min(1).max(300).describe("The test's file, relative to the repo's root"),
            name: z.string().min(1).max(300).describe("The test's name in that file"),
          })
          .describe("The product's own test that takes the screenshot"),
        attachment: z.string().min(1).max(200).describe("The name the test attaches the screenshot under"),
      },
      async ({ repo, check, test, attachment }) => {
        const todo = seat.todoId ? await getTodo(seat.todoId) : null;
        if (!todo || todo.productId !== seat.productId) throw new Error("only a Do calls name_still, on its own todo");
        if (todo.state !== "open") throw new Error(`${todo.ref} is closed: a still is named before the landing`);
        const line = stillLineOf(await criteriaOf(todo.ref));
        if (!line) throw new Error(`${todo.ref}'s criteria name no \`Still:\` line, so there is no still to name`);
        const product = await getProduct(seat.productId);
        const found = product?.repos.find((r) => r.name === repo);
        if (!product || !found) throw new Error(`${product?.name ?? "this product"} has no repo ${repo}: ${product?.repos.map((r) => r.name).join(", ") || "it has none"}`);
        if (!inRepo(test.file)) throw new Error(`the test's file ${test.file} must be relative to the repo's root, and inside it`);
        const bare = bareRepoPath(product.slug, found.name);
        const main = await mainRefOf(bare);
        if (!main) throw new Error(`${repo}: ${MAIN_UNREAD}`);
        const text = await exec("git", ["show", `${main}:${CHECKS_PATH}`], { cwd: bare, timeout: 30_000 }).then(
          (r) => r.stdout,
          () => null,
        );
        let declared;
        try {
          declared = text === null ? null : parseChecks(text).checks.find((c) => c.name === check);
        } catch (e) {
          throw new Error(`main's ${CHECKS_PATH} in ${repo} doesn't parse: ${(e as Error).message}`);
        }
        if (!declared) throw new Error(`main's ${CHECKS_PATH} in ${repo} declares no check ${check}: the still runs a check main declares`);
        if (declared.where !== "image" || !declared.run) throw new Error(`the check ${check} doesn't run a command in an image, so it can't take a still`);
        const still = await nameStill({ productId: product.id, todoId: todo.id, todoRef: todo.ref, repoName: found.name, line, check, test, attachment, sessionId: seat.sessionId });
        return JSON.stringify({
          still: still.id,
          line,
          next: `Named. Push your branch and call record_journeys: afk runs ${test.file} › ${test.name} at its head through ${check}, and puts the ${attachment} attachment to a person in the Inbox, whose Accept land needs.`,
        });
      },
    ),
    defTool(
      "record_journeys",
      "Record the journeys your todo's criteria name by ref on `Journey:` lines, and take the still you named with name_still, at the head of your branch as afk's remote holds it, before you land. A `Journey:` line in prose is the todo's demo, never a journey: drive it on the copy of your branch and name it in your proof, with nothing to record for it, and ask nobody to mint a journey for it. Push first: afk reads the head itself. Each journey the branch's .afk/journeys.yaml declares in that repo is recorded by afk's recorder at that head, and each recording, and the still, goes to a person's Inbox naming your todo. `land` refuses until a person has accepted every one; an Accept at an earlier head of your branch still counts while nothing since has changed that journey's test file or its entry. Then make wait_for({ accepted: { repo, branch } }) your last call: you are revived once each is accepted, or with the step and words of a Redirect, or a recording that failed. Fix what it says, push, and call this again. Calling it again at the same head records nothing new. A todo whose criteria name no journey or still has nothing to record, and lands as usual. Where main already carries the test that takes the still, as on a still's fix todo, push a branch at main's head: the still is taken there, and once a person accepts it there is nothing to land, so close.",
      {
        repo: z.string().min(1).max(100).describe("The repo, as the briefing names it"),
        branch: z.string().min(1).max(200).describe(OWN_BRANCH_FIELD),
      },
      async ({ repo, branch: given }) => {
        const todo = seat.todoId ? await getTodo(seat.todoId) : null;
        if (!todo || todo.productId !== seat.productId) throw new Error("only a Do calls record_journeys, on its own todo");
        const branch = ownBranch(todo.ref, given);
        if (todo.state !== "open") throw new Error(`${todo.ref} is closed: its journeys are recorded before it lands`);
        const product = await getProduct(seat.productId);
        if (!product?.repos.some((r) => r.name === repo)) throw new Error(`${product?.name ?? "this product"} has no repo ${repo}: ${product?.repos.map((r) => r.name).join(", ") || "it has none"}`);
        const head = await branchHead(product, repo, todo.ref, branch);
        if (!head) throw new Error(`afk's remote has no s/${todo.ref}/${branch} in ${repo}: push it first (git push origin HEAD:s/${todo.ref}/${branch})`);
        const { queued, accepts } = await recordTodo(product, repo, todo, branch, head);
        if (accepts.owed.length === 0) {
          return JSON.stringify({ head, owed: [], next: `${todo.ref}'s criteria name no journey or still that ${repo} declares at ${head.slice(0, 7)}, so there is nothing to record: land as usual.` });
        }
        const unnamed = accepts.owed.some((o) => o.state === "unnamed");
        return JSON.stringify({
          head,
          queued,
          owed: accepts.owed.map((o) => ({ kind: o.kind, ref: o.ref, state: o.state, line: o.line })),
          next: allAccepted(accepts)
            ? "Every one is already accepted, or let through: land."
            : unnamed
              ? "Name your still with name_still first, then call record_journeys again."
              : `Make wait_for({ accepted: { repo: ${JSON.stringify(repo)}, branch: ${JSON.stringify(branch)} } }) your last call: you are revived once each is accepted, or one needs you.`,
        });
      },
    ),
  ];
}
