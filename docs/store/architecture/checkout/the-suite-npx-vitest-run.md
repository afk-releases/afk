<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The suite: npx vitest run" (7a9d4ff5-7a76-4821-b7bc-43d50b3038a4); change it there. -->

# The suite: npx vitest run

## The suite: `npx vitest run`, one pod on the cell's checks pool, and a failure is a failure

The account of afk's vitest suite is in six parts in `architecture/checkout/the-suite`, the subjects this document held until 24 Nov 2026, each moved there word for word when it outgrew one read (AFK-9797). *Above* and *below* in a part refer to the order of this list. Add to the part whose subject it is, and keep each part within one read.

1. [What gates a landing](the-suite/the-suite-what-gates-a-landing.md): the suite as one check in one pod on the cell's checks pool, the order its files run in and their recorded times, the shard sizes measured before one pod, memory and the checks quota, and the deadline.
2. [How long it takes, and the run with the clock moved](the-suite/the-suite-how-long-it-takes-and-the-run-with-the-clock-moved.md): the suite's time on the M5 before the switch, how many workers a run starts, and `pnpm test:moved-clock`: what a red under the move means, and a spy on `Date.now`.
3. [Where its time goes](the-suite/the-suite-where-its-time-goes.md): making and dropping stores, copies and restarts past the pool, prepared states, starting PGlite, imports and the lander's tests, and how to measure it again.
4. [Its pool, run files, projects and store](the-suite/the-suite-its-pool-run-files-projects-and-store.md): the PGlite pool made once in pod `quick`, each run's own TMPDIR, the six vitest projects that gate a landing, the one store, reading a run's memory, the eval suite's own `AFK_URL` and the secrets directory tests share.
5. [A red is yours until proven otherwise](the-suite/the-suite-a-red-is-yours-until-proven-otherwise.md): the ten-run check, the one allowance on timeouts and retries, and a test that sets the interval it waits on.
6. [The one red that is about your machine, not your change](the-suite/the-suite-the-one-red-that-is-about-your-machine.md): a clone under `~/.afk`, a dev server running beside the suite, and `shell-env.test.ts`.
