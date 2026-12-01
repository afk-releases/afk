// The process that runs the lander's tests' `execFileSync` and `spawnSync`
// (AFK-7735), for the sync relay's thread (exec-relay-thread-testing.mjs).
// It starts small and stays small, so each command costs what a fork of a
// bare node costs, not what a fork of a test worker holding PGlite's memory
// costs. Their `execFile` goes to the server's own relay (exec-relay.ts).
import { execFileSync, spawnSync } from "node:child_process";

// Every own field of an error, as the caller would have read it; its stack is this process's. A field
// holding the error itself, as execFileSync's `error` does, is sent as SELF, since a copy keeps no field of an Error.
const SELF = "\0the error itself";
const fieldsOf = (error) => Object.fromEntries(Object.getOwnPropertyNames(error).filter((k) => k !== "stack").map((k) => [k, error[k] === error ? SELF : error[k]]));

process.on("message", (m) => {
  if (m.sync === "execFileSync") {
    try {
      process.send({ id: m.id, returned: execFileSync(m.file, m.args, m.options) });
    } catch (error) {
      process.send({ id: m.id, error: fieldsOf(error) });
    }
    return;
  }
  if (m.sync === "spawnSync") {
    const r = spawnSync(m.file, m.args, m.options);
    process.send({ id: m.id, returned: r.error ? { ...r, error: fieldsOf(r.error) } : r });
    return;
  }
});
process.on("disconnect", () => process.exit(0));
