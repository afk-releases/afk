<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "Driving and proving features on a pinned copy" (7ed4edc5-ad76-41e1-8650-3cd4b48ba840); change it there. -->

# Driving and proving features on a pinned copy

## Where a Do proves (AFK-1860), and why afk has no integration (AFK-5519)

A Do proves its change before landing, on a copy of its branch, and its briefing names where (`proofPlaceOf` in `environments/proof-place.ts`): `pinned_copy` of the pushed branch for a product that declares an environment, afk and the fixture products included ([Pinned copies of a product](../pinned-copies-of-a-product.md)), and a dev server of its own (`scripts/serve.sh`, [Cloning and running a checkout of your own](cloning-and-running-a-checkout-of-your-own.md)) for a product that declares none. Its Verify checks the proof in the same kind of place. afk has kept no integration since the `hub` delivery that carried AFK-5519's change at 22:33 UTC on 25 Nov 2026, and from the `hub` delivery that carried AFK-10070's change (afk 2b5020d) at 12:12 UTC on 26 Nov 2026 no product does: no landing deploys one, and the run tools that reached it go ([afk's integration environment, its board and its database password](afks-integration-environment-its-board-and-its-database-password.md)). So a Do has nothing to read after a landing: its landing wait ends at the push, and main's boot is first seen on staging, whose hub also runs the release proof. A proof that spans sessions or needs a restart runs on the Do's own copy, `pinned_copy` or `own_environment`.

**The fixture hub is gone, and so is its slot** (AFK-3163). Until the 30 Oct 2026 switch (AFK-815), Dev Squad's AKS hub kept a fixture board beside its own, with a fixture cell and one slot that proofs handed to each other. The board went at the switch and the fixture cell retired on 11 Nov. A proof that would once have run there now runs here:
- **A change to the platform's own parts** (charts, install scripts, the cell agent, images, fences), or anything that needs a hosted cell's fence, Zot, BuildKit, OpenBao or gateway replicas, or a kill switch of its own, runs on a **full copy** at the commit (below). From the `hub` delivery that carries AFK-13415's change, a change that must prove as it rolls (a fence delivery, the cell agent's self-upgrade, an install script's upgrade path) runs on a full copy at main with the branch delivered into it, `pinned_copy({ full: true, deliver })`, rather than on staging after landing. Its kill switch stops only the copy, so a kill switch drill runs there, as AFK-1857's did at afk 61fdcbe on 29 Nov 2026.
- **What a slim cell shows** (a page, a route, a scripted session) runs on a **pinned copy**.
- **What needs a real model session, or a staging hub's proving ground,** runs on **staging's board** (below).
- **What needs the cloud itself** (AKS, a Terraform root) runs on a **throwaway cloud** through `terraform-throwaway` (AFK-3162).
- **What only production shows** is read on Dev Squad's hub after the delivery that carries it, as a live check of its own. Nothing there may stop, pause or rewrite the hub or its cells for a proof.

Since the `hub` delivery at 02:02 UTC on 25 Nov 2026, which carries afk 1572a1c (AFK-9985), a `hub` delivery no longer ends a full copy still being made (*A hub restart doesn't end it*, below).

## Driving a copy from your pod

What Dos and their Verifies learn again on each copy (AFK-7220, AFK-8386), kept here since a Verify keeps no memory (AFK-8820):
- **Call `pinned_copy` with the pushed sha, never the branch.** Called with `s/<ref>/<branch>`, it redeploys at the branch's new head and ends the copy you were driving, mid-run.
- **A scripted browser goes through the proxy as it is named.** Since the `hub` delivery at 09:22 UTC on 25 Nov 2026 (afk 828db01, which carries AFK-9773's 93fb33b, and afk-cell 0.3.363), a session pod's `HTTPS_PROXY` names the forwarder in its runner, on loopback with no credentials, which puts the session's gateway token on, so launch Chromium with `chromium.launch({ proxy: { server: process.env.HTTPS_PROXY }, executablePath: <the headless shell under /opt/ms-playwright> })`. Before that delivery the URL carries the session's id and gateway token, which Chromium ignores in a proxy URL (AFK-8386): where `new URL(process.env.HTTPS_PROXY).password` isn't empty, pass `username` and `password` apart, with `server` as the URL's protocol and host, and print neither. playwright-core is at `node_modules/.pnpm/playwright-core@<version>/node_modules/playwright-core` in your clone. Never run `curl -v` through a proxy whose URL carries a password, since it prints the credential.
- **A spec runs against the copy from your pod** with `E2E_BASE_URL=<copy url> pnpm exec playwright test -c e2e/playwright.config.ts --retries=0 <spec>`. A demo spec kept only as a drive script skips without `E2E_BASE_URL` (`test.skip(!process.env.E2E_BASE_URL, …)`), so the lander's e2e run, which picks up every `*.spec.ts`, skips it.
- **The slim cell runs two sessions at once,** the ops manager counted. A drive with two Dos runs one, ends it, then starts the next, ending each in `finally`.
- **A copy's idle sessions outlast your rest, while the copy does.** A copy unused for 30 minutes ends, so call `pinned_copy` again before a rest longer than that runs out; and the autoscaler never drains the session pods in the copy, as it never drains the hub there (AFK-8293, [Pinned copies of a product](../pinned-copies-of-a-product.md)). A session there that still reads `pod_ended {reason: deleted}` lost its pod on the host, so read who removed it with `read_cell` `events` within the hour.

## Its parts

The rest of this document is in parts of its own, in this order. An *above* or a *below* here or in a part follows that order.

- [Reading afk's staging board](reading-afks-staging-board.md): `staging_reads` and `staging_steps` on afk's staging board, and Proof session (AFK-6794, AFK-7224).
- [A full copy of afk](a-full-copy-of-afk.md): afk's own install at a commit on a throwaway AKS cluster, made, driven and ended, with a move between two and a kind copy (AFK-3161).
- [Scripted sessions on a pinned copy of afk](scripted-sessions-on-a-pinned-copy-of-afk.md): each `afk-script` step, Kiro on a copy, and what the copy's driver can't press.
- [Proving on a pinned copy: promotion, unseeded states, the lander and timings](proving-on-a-pinned-copy-promotion-unseeded-states-the-lander-and-timings.md): afk's promotion on a copy's chain, Fixture's Architecture views, a state the seed lacks, a person-only refusal, a hub's sign-in, a lander change and timing a read against main.
