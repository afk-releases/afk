<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The suite: the one red that is about your machine" (c489c5de-6307-4868-98b7-0224cbf262f0); change it there. -->

# The suite: the one red that is about your machine

Part 6 of [The suite: npx vitest run](../the-suite-npx-vitest-run.md), moved from it word for word on 24 Nov 2026 (AFK-9797). *Above* and *below* refer to the order of its six parts.

### The one red that is about your machine, not your change

**Keep your clone outside `~/.afk`.** A clone under it (say `~/.afk/scratch-<n>/afk`) turns `src/lib/repo-path.test.ts` red (*puts every root its sweeps read outside the real ~/.afk*), because a scratch server's default home sits beside its working directory, so it is inside the real board's home. The lander's container passes it, but your own run does not (AFK-1011, 14 Oct 2026). Use your session scratchpad or another directory under `$HOME`.

**Stop your dev server before you run the suite.**

`src/lib/shell-env.test.ts` fails under concurrent load with:

```
Error: could not read the environment from /bin/zsh: timed out after 10000ms
 ❯ shellEnv src/lib/shell-env.ts
```

It is the only test that spawns a real login shell (`zsh -ilc env`, ~3.2s unloaded) and the ceiling it is given is 10s. Run the suite while `next dev` is compiling in another terminal and the probe loses that race; the other 32 files pass and the whole suite still finishes in ten seconds, so nothing about the shape of the run says "overloaded".

This is named here rather than filed as a flake because the two halves of [the recipe](../cloning-and-running-a-checkout-of-your-own.md) — keep a dev server, run the suite — produce it, so it is reproducible on purpose rather than one-in-ten. Measured at 303f9d9: red twice with a dev server compiling, then green on six consecutive full-suite runs with the server stopped, three of those carrying an unrelated change. The file alone (`npx vitest run src/lib/shell-env.test.ts`) is green either way, which is the quickest way to tell this apart from a real failure.

**The rule that keeps it fast, and the one thing to know before writing a test here:**

> `shell-env.test.ts` is the only test file that spawns a real login shell. Anything not testing the probe stubs it.

A `zsh -ilc` probe costs ~3.2s and `shell-env.ts` deliberately does not cache it (see the module's own reasoning). It keeps the last good result only as the answer to a probe that times out (AFK-551), on `globalThis` because `register` and the routes are bundled apart; the tests of that path use `/bin/sh` stand-in scripts as `SHELL` and a 200ms limit, not the real shell, and the real-shell tests above get no fallback, so the load-induced red still shows. The regression was ~29 of them in one run, of which 5 asserted anything about an environment. One thing enforces the rule now:

- **`LiveSession`** — the probe lives behind the `query` adapter (`QueryFn` takes `Omit<Options, "env">`), so a test that injects a scripted CLI gets no shell without having to ask for one. This is structural; you cannot get it wrong by forgetting.
