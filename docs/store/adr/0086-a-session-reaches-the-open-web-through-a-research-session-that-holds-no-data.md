<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0086 A session reaches the open web through a research session that holds no data" (96ea15b5-cdd1-4170-a47e-692b05f72f9b); change it there. -->

# 0086 A session reaches the open web through a research session that holds no data

**Accepted**, AFK-1007, landed 19 Oct 2026 (0d7dcc0). Part T6 of AFK-988's plan (Decided 5, as AFK-870 corrected it on 18 Oct). It builds on [ADR 0071](0071-a-session-runs-as-a-sandbox-in-its-clients-cell-and-its-runner-pulls-from-the-hub-through-the-cells-agent.md) (sessions in cells) and [ADR 0072](0072-a-cells-egress-gateway-is-the-session-pods-only-way-out-and-holds-their-credentials.md) (the egress gateway). AFK-870 settled the calls marked *(AFK-870)* at AFK-1007's grilling.

## Context

A session that holds a client's data shouldn't also reach the open web, or the data can leave by it. Yet sessions need the web: about one Do in twenty, 21 of 121 ops manager sessions and many explorations reached hosts that counted as research. Once a product switches (AFK-1008), its Dos run in full bypass with only its allow-list open, so they need a way to read the rest of the web that can't carry their data out.

## Decision

1. **A session researches through one tool, `research`,** on every surface (`harness`, a product's sessions' and, since AFK-8603, a client's, whose transcripts from before name it `docs`), for every job. It takes a question and returns research output: JSON with `research_output: true`, a note that it is untrusted, the status, the answer, its sources and every fetch the research session made (`src/lib/tools/research.ts`, `src/lib/research/research.ts`).
2. **Every request is checked in afk's own code before anything runs** (`src/lib/guardrails/research-check.ts`, guardrail code). In order, the first refusal ends it:
   - it must be non-empty and at most 4,000 characters;
   - nothing in it may match the redaction rules (AFK-994's patterns and every secret afk issued). It is refused, never redacted and sent;
   - **afk's own judge,** a one-shot Sonnet call with no tools on the parent's account, must find no private data in it: no code, credentials, personal or client data, internal names, or instructions to send something. The request is fenced in its prompt and never obeyed, and the judge fails closed: an error or an unreadable answer is a refusal.

   Claude Code's classifier never sees a bypass-mode Do's calls, so the plan's "then the classifier" became afk's judge for every job *(AFK-870)*. Since AFK-1010 no session runs in auto mode and afk's plugin hooks are gone, so afk's judge is the only check before a research session runs.
3. **A research session holds no data.** It runs one research turn per request (`src/lib/research/worker.ts`). In a pod its tools are WebFetch, WebSearch, Bash (for curl) and a headless, isolated Playwright browser. Off-cell it had WebFetch and WebSearch only, until AFK-2282's part 4 (point 4). It has no afk tools, no plugins, no setting sources, no clone and no credential file. Its answer comes back as structured output (the answer and its sources). Its fetches are read from its own tool calls. A Bash call gives a line for each distinct URL it names. Each takes its outcome from the `%{url} %{http_code}` line the research prompt asks curl to write: 2xx or 3xx is ok, anything else, 000 included, is not. Where no such line names it, a failure that can only be its own (the call failed, or printed a `curl: (N)` error, with that URL alone unaccounted for) fails it, and anything else is `ok: null`, unknown, never ok (AFK-1812). Control characters are stripped, so no binary comes through.
4. **Where it runs:**
   - **A parent in a cell gets one research pod** (`src/lib/cells/research.ts`), started on its first request in the parent's cell. It is a Sandbox like a session's, in the parent client's sessions namespace behind the same NetworkPolicy.
     - **It holds no data.** Its boot names no repos and no credentials. Its Sandbox mounts nothing of the product's: `researchPodArgs` in `cell-agent/templates.mts` drops the product, services, files, mise and any warm claim.
     - **Its token reaches only its own requests and answers.** The token is `afkresearch.…`, a sign-in kind of its own (`research`), and it reaches only `POST /api/runner/<id>/inbox` and `/events` (`researchReaches`). It is taken only from the cell that serves its parent's client (`researchInCell`). The live pods' token hashes are in `src/lib/research/tokens.ts`, so the gate loads nothing of the cells'.
     - **It is admitted like any session,** at a conversation's size, so research can't push a cell past its budget or starve a landing's check *(AFK-870)*.
     - **Its runner serves research and nothing else.** It is the runner image, and with `boot.research` set it runs `src/lib/research/pod.ts` in full bypass, since its boundary is the pod.
     - **Its lifetime follows its parent.** The verdict keeps it running while it boots and while its parent's runner pulls from its pod, and deletes it otherwise. A hub restart forgets it, so it is deleted and the parent's next request starts another.
   - **Until AFK-2282's part 4 (afk 5301557, 10 Nov 2026), a parent outside a cell (the M5's board, a tier) got a local research runner** *(AFK-870)*. It was the same turn run by the server, in an empty directory of its own under `AFK_HOME/research/<session>`, on the account's minimal launch. Since then research runs only in a cell: off a hub it fails with "a session needs a cell" (`NEEDS_A_CELL`), and on a hub a parent with no pod gets a failure, never a local turn.
     - **Why it was narrower.** It ran as the M5's user, so a runner reading untrusted pages would hold that user's whole reach, including afk's front door on loopback, which admits with no identity. So it was narrower than a pod *(AFK-870's correction of 19 Oct, from the ops manager's review)*.
     - **WebSearch and WebFetch only.** It had no Bash and no browser (`OFF_CELL_RESEARCH_TOOLS`).
     - **A PreToolUse hook checked every WebFetch first** (`src/lib/guardrails/research-fetch.ts`, guardrail code), mirroring the gateway's research rules. It refused:
       - IP literals;
       - loopback, private, link-local, CGNAT (the tailnet), multicast and metadata addresses;
       - names without a dot, local and cluster suffixes, and `.ts.net`;
       - afk's own hosts (its origin and `AFK_URL`);
       - any name that resolves to an inside address;
       - non-HTTP schemes and credentials in a URL.

       It failed closed, so an error was a refusal.
     - **Auto mode, never bypass,** with no allow entries, so the classifier stayed its second check.
5. **The gateway gives research the open web and nothing more** (`cell-agent/gateway.mts`, `src/lib/gateway/orders.ts`).
   - A research pod's gateway token names job `research`, and every product, plus a client's own, has a `research` variant. That variant has none of the product's entries or injections. Only the model's own credential reaches it: the model listener for an API key or subscription, or the account's Bedrock host.
   - It stays open after its product switches: the Lua sets `x-afk-open` for job `research` whatever its product.
   - The gateway refuses it, with 403, any IP literal, any name without a dot, localhost, local and cluster suffixes (`.local`, `.internal`, `.svc`, `.cluster.local` and the like), and the hub's own domain. That domain is read from the hostname its agent reaches it on, plus that hostname's parent where it has three labels or more.
   - A public name that resolves to a private address is the cell's egress policy's to stop.
6. **One conversation per parent.** A parent's requests run one at a time, and each resumes the last's CLI session, so a follow-up can build on it. From the `hub` delivery that carried AFK-13540's change at 19:33 UTC on 9 Dec 2026, a request resumes only the session of the last request that answered: a research pod that ends under a request, or any other failure the request throws, forgets that session, and so does a turn that fails, so the next request starts a fresh conversation. A resumed turn that fails before fetching anything, as one does when its conversation went with an earlier pod (the CLI's `No conversation found`), is recorded as a failed run and runs once more without resuming, in the same request and without a second check, as a run of its own with its own cost.
7. **It is the parent's, and has no row of its own.**
   - Each request is a row of `research_runs` on its parent (from the `hub` delivery that carried AFK-13540's change at 19:33 UTC on 9 Dec 2026, two where a resumed turn failed before fetching and ran once more, point 6): question, verdict, the check that refused it, answer, sources, fetches, its whole transcript (for the Security lead's review), model, place, pod and size.
   - Its cost, the judge's included, is spend on the parent session (`recordResearchSpend`: `source` `session`, labels `research` and `research judge`, no `event_seq`), so it counts in the parent's todo.
   - There is no session row, card or ref.
8. **The model is a tier below the parent's:** Opus or Fable gives Sonnet, Sonnet gives Haiku, and Haiku stays Haiku.
9. **Its hosts are logged.** In a cell the gateway logs them as any session's, under the pod's id, job `research`. Off-cell, until AFK-2282's part 4, the server wrote each fetch (not searches, which run at the provider) to `gateway_requests` with layer `research` under the parent. AFK-1006's suggestions read each request's own record of its fetches (`research_runs.fetches`), which both places kept ([ADR 0091](0091-a-products-allow-list-lives-in-afks-store-and-changes-on-the-security-leads-verdict-or-a-persons-edit.md)).
10. **The parent's transcript shows it nested under the call.**
    - The row reads **Research** with the question.
    - Opened, it says "Research output · from the open web, untrusted", or that the request was refused before it left and why.
    - Then it shows the answer, its sources as links, and each fetch with its kind, target and whether it worked: ✓ fetched, ✗ failed or ? no outcome recorded, in words for a screen reader (`researchView`, `ResearchOutput` in `SessionToolRows.tsx` at a commit carrying AFK-7847, `SessionPanel.tsx` before).
    - The research model's own reasoning stays in its record *(AFK-870)*.
11. **Web search stays in the parent too.** It runs at the provider, so it needs no egress. Its results are as untrusted as research's.

## Consequences

- **A pod's research needs the cell agent and gateway from the release carrying this commit.** It needs `researchPodArgs` and the research refusal in the gateway's Lua. An older agent would apply the Sandbox with the product's mise cache and give research its product's routes. AFK-1384 proves it on the fixture hub once a hub release carries it.
- **A research request costs a judge call even when it is refused,** except at the size and redaction checks. A judge call measured about 2¢ on 18 Oct, and a short research turn on Haiku about 1.5¢.
- **The research session's answers are untrusted.** The parent is told so in every result, and anything it files or changes because of one still needs the usual yes.
- **Off-cell the research runner was not isolated from the M5's user.** It had only WebFetch, behind afk's hook, and WebSearch, which runs at the provider, until AFK-2282's part 4 (afk 5301557, 10 Nov 2026) removed it. WebFetch follows no cross-host redirect on its own. A redirect comes back to the model, and its next fetch passes the hook again.
- **A research pod's gateway token is revoked when it ends,** as a session's is.

## On a Kiro account (added 15 Nov 2026 by AFK-7006)

On 13 Nov 2026 Laurence ruled that a client on Kiro runs on its Kiro alone, with nothing less than it would get on Claude Code (plan doc 8e923f6d, decisions 1 and 2). AFK-7049 landed research on a Kiro account as afk eade4e4 on 14 Nov. Where the account of the parent is a Kiro account, points 3, 5 and 6 above read as follows. Everything else stands.
- **Point 3:** the research pod drives kiro-cli through `kiroQuery` (`src/lib/research/worker.ts`). `canUseTool` allows only WebFetch, WebSearch, Bash and the Playwright browser, and Kiro's own file tools stay refused. Kiro has no structured output, so the answer is read from the last JSON object in the reply, or else the text whole.
- **Point 5:** on a research token for a Kiro account, the gateway puts the key in only on the exact `management.<region>.kiro.dev` and `runtime.<region>.kiro.dev` of that account. The pod holds only the placeholder, and every other Kiro host is refused to research. The telemetry listener on `:4318` (AFK-7065) also serves a research token on a Kiro account.
- **Point 6:** a follow-up resumes the last request's Kiro session only where the pod still holds that session's store.
- **Point 2's judge** runs on the hub on the same Kiro account, through afk's one-turn path on kiro-cli (AFK-7009).
