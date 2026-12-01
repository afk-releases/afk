// The sync relay's thread (AFK-7735), started by `execFileStandIn` in
// exec-relay-testing.ts on a test file's first `execFileSync` or `spawnSync`.
// The test's thread waits on `flag` while this one hands each call to a relay
// process of its own (exec-relay-child-testing.mjs) and posts back what the
// call returned or threw. A fork from here costs what a fork of the whole
// worker costs, so this thread forks only the relay, once while it lives. The
// test's thread unrefs it, so it never keeps the worker alive.
import { fork } from "node:child_process";
import { workerData } from "node:worker_threads";

const { port, flag, child } = workerData;
let waiting = null;
const answer = (m) => {
  waiting = null;
  port.postMessage(m);
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
};
// Forked on the first call, and again on the call after one died.
let relay = null;
const relayed = () => {
  if (!relay) {
    const started = fork(child, [], { execArgv: [], serialization: "advanced", stdio: ["ignore", "inherit", "inherit", "ipc"] });
    started.on("message", answer);
    // A relay that dies answers the call it held, rather than leaving the test's thread waiting for ever.
    started.on("exit", (code, signal) => {
      relay = null;
      if (waiting !== null) answer({ id: waiting, error: { message: `the sync exec relay exited (${signal ?? code}) during the call (exec-relay-thread-testing.mjs)` } });
    });
    relay = started;
  }
  return relay;
};
port.on("message", (m) => {
  waiting = m.id;
  relayed().send(m);
});
