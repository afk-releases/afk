import { CREDENTIAL_JOB_LABEL } from "./domain/credentials";
import { type SessionJob } from "./domain/jobs";
import { type CellSized } from "./domain/sessions";

/**
 * How a session's details say what its cell was asked to give it (AFK-2625,
 * worded in AFK-2518's plan, *Screens*): "Asks 2.1 GiB and 1 CPU, learned
 * from 24 recent Dos of afk", or "Asks 4.5 GiB, the default: afk has too few
 * recent Dos". Pure and in the browser's bundle.
 */

const JOB_PLURAL: Partial<Record<SessionJob, string>> = { do: "Dos", verify: "Verifies", explore: "explorations", architecture: "codebase passes", ux: "UX passes" };

/** A job's sessions, as the line counts them: "Dos", "Verifies", "Ops manager sessions". */
export function jobSessions(job: SessionJob): string {
  return JOB_PLURAL[job] ?? `${(CREDENTIAL_JOB_LABEL as Record<string, string>)[job] ?? job} sessions`;
}

/** Memory to one place in GiB: "2.1 GiB". */
export function gibWords(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

/** Millicores as CPUs: "1 CPU", "0.25 CPU". */
export function cpuWords(millis: number): string {
  return `${Number((millis / 1000).toFixed(2))} CPU`;
}

/** Whether its request was clamped at what its cell can give (AFK-10860). */
export function wasClamped(a: CellSized): boolean {
  return !a.warm && a.learnedBytes !== undefined && a.learnedBytes > a.memoryBytes;
}

/** Where the size it was clamped from came from: "learned from 24 recent Dos of afk", "raised after a move", "the default". */
function fromWords(a: CellSized): string {
  if (a.moved) return "raised after a move";
  const of = a.product ? ` of ${a.product}` : "";
  return a.learned ? `learned from ${a.lives} recent ${jobSessions(a.job)}${of}` : "the default";
}

/**
 * The transcript's line for a start clamped at what its cell can give
 * (AFK-10860): "asks 6.4 GiB, the most the cell can give · 7.0 GiB learned
 * from 24 recent Dos of afk · it may use up to 9.9 GiB".
 */
export function clampedLine(a: CellSized): string {
  const limit = a.memoryLimitBytes && a.memoryLimitBytes > a.memoryBytes ? ` · it may use up to ${gibWords(a.memoryLimitBytes)}` : "";
  return `asks ${gibWords(a.memoryBytes)}, the most the cell can give · ${gibWords(a.learnedBytes ?? a.memoryBytes)} ${fromWords(a)}${limit}`;
}

/** What the details' Asks row says after its label: "2.1 GiB and 1 CPU, learned from 24 recent Dos of afk". */
export function asksWords(a: CellSized): string {
  const memory = gibWords(a.memoryBytes);
  if (a.warm) return `${memory}, the warm pod size`;
  if (wasClamped(a)) return `${memory}, the most the cell can give: ${gibWords(a.learnedBytes!)} ${fromWords(a)}`;
  if (a.moved) return `${memory}, raised after a move`;
  const of = a.product ? ` of ${a.product}` : "";
  if (a.learned) return `${memory} and ${cpuWords(a.cpuMillis)}, learned from ${a.lives} recent ${jobSessions(a.job)}${of}`;
  return a.product ? `${memory}, the default: ${a.product} has too few recent ${jobSessions(a.job)}` : `${memory}, the default`;
}
