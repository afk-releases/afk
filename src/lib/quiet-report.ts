/**
 * Diagnostic reports leave out the network (AFK-7200). The Agent SDK's
 * `query()` asks `process.report.getReport()` on Linux, at every call, to
 * tell musl from glibc, unless it is given `pathToClaudeCodeExecutable`.
 * A report reads every socket and network interface by default, and on a
 * hub's leader, with every runner's socket open, one held the thread for
 * 311 to 709 ms: each of the server's own one-turn verdicts, account probes
 * and model lists paid it. Without the network a report takes about a
 * millisecond and still names the C library. Set once a process in
 * `register()`, after only the exec relay's install, which asks for none, so
 * every report the server asks for, the SDK's or any
 * library's, is the quiet one; afk writes no report of its own to lose
 * detail from.
 */
export function quietReports(): void {
  if (process.report) reports().excludeNetwork = true;
}

/** `process.report` with `excludeNetwork`, which Node has had since 13.12 and the types here leave out. */
export const reports = () => process.report as NodeJS.ProcessReport & { excludeNetwork: boolean };
