// Next's own first lines as JSON (AFK-2224). With AFK_LOG_FORMAT=json, which
// the hub chart sets, the server writes one JSON object per line
// (src/lib/log.ts). Next prints its banner and "Ready" before instrumentation
// runs and routes `console` into that log, so this preload, run ahead of
// server.js (`node --import`), writes those lines in the same shape until
// then. They carry no record and so are not redacted: `routeConsole()` takes
// `console` over, redacting, as the server boots. Without the setting it does
// nothing.
import { hostname } from "node:os";
import { format } from "node:util";

if (process.env.AFK_LOG_FORMAT === "json") {
  const replica = process.env.POD_NAME || hostname();
  const to = (level) => (...args) => {
    const line = JSON.stringify({ time: new Date().toISOString(), level, module: "console", message: format(...args), replica });
    (level === "info" ? process.stdout : process.stderr).write(line + "\n");
  };
  console.log = console.info = console.debug = to("info");
  console.warn = to("warn");
  console.error = console.trace = to("error");
}
