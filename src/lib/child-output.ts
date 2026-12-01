import { constants } from "node:buffer";
import { getHeapStatistics } from "node:v8";

/**
 * How much output one child the hub's server runs may hand back (AFK-8990):
 * every `execFile` here sets it as `maxBuffer`, rather than a size typed by
 * hand at each call.
 *
 * It protects the server's heap from one stream of one child's output.
 * execFile keeps the stream's decoded pieces and then joins them, and once
 * a character past U+00FF appears (afk's output prints — and ▶) the joined
 * string takes two bytes a character, so a stream at the bound is held
 * about three times over: a twelfth of the heap makes that a quarter. The
 * leader peaked at 1.41 of its 2.19 GiB heap beside 3 to 5 git children on
 * Dev Squad's hub (`server_readings`, 21 to 23 Nov 2026), which leaves room
 * for one child at the bound, not for both of a child's streams full or for
 * several children overrunning at once. Node sizes `heap_size_limit` from
 * the pod's memory limit, so the bound follows the chart's
 * `server.resources` with no value of its own: 187 MiB on that hub's 8 GiB
 * pod. A string can't be longer than V8's `MAX_STRING_LENGTH` however large
 * the heap, so neither can the bound.
 *
 * The cell agent's, the Mac agent's processes', the image builder's,
 * clip-core.ts's and reach.mjs's copies run the same formula on their own
 * heaps, in their own files, since none of them can import this one;
 * child-output.test.ts and mac-agent/child-output.test.ts run each copy's
 * against this one, and its overrun words beside the hub's.
 */
export function childOutputBytes(heapLimit: number): number {
  return Math.min(constants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

export const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/**
 * The heap a YAML parse takes for each byte of its text, with yaml 2.9:
 * checks-style files of 4 and 8 MiB needed an old space of 222 and 428 MiB
 * to parse, about 52 bytes a byte, and held 53 to 62 just after (AFK-8990,
 * 23 Nov 2026), rounded up here.
 */
export const YAML_HEAP_PER_BYTE = 64;

/**
 * The largest YAML text the server parses (AFK-8990): what a parse at
 * {@link YAML_HEAP_PER_BYTE} fits in a quarter of the heap, the same share
 * one child's output gets. A read can bring far more than a parse can hold,
 * so a file a parse reads is bound by this, not by {@link CHILD_OUTPUT_BYTES}:
 * about 8.8 MiB on the 2.19 GiB heap above, against main's 51 KB
 * checks.yaml.
 */
export function parsedYamlBytes(heapLimit: number): number {
  return Math.floor(heapLimit / 4 / YAML_HEAP_PER_BYTE);
}

export const PARSED_YAML_BYTES = parsedYamlBytes(getHeapStatistics().heap_size_limit);

/**
 * A child's error, saying so where its output passed {@link CHILD_OUTPUT_BYTES}
 * (or the bound `limit` names): its message and its stderr both name the
 * command and the bound, since a caller may report either, and Node's own
 * "stdout maxBuffer length exceeded" names neither. Any other error, and a
 * value that is no error, comes back as it was.
 */
export function namedOverrun<T>(err: T, limit = CHILD_OUTPUT_BYTES): T {
  if (!isOverrun(err)) return err;
  const e = err as { message?: string; cmd?: string; stderr?: unknown };
  const stream = /^(stdout|stderr)/.exec(e.message ?? "")?.[1] ?? "output";
  // The program and its first argument, never the rest, which may be long or hold what no error should.
  const what = e.cmd ? e.cmd.split(" ").slice(0, 2).map((w, i) => (i ? w : w.split("/").at(-1))).join(" ") : "the command";
  const words = `${what}: its ${stream} passed the ${mib(limit)} one child's output may take here (child-output.ts)`;
  e.message = words;
  e.stderr = Buffer.isBuffer(e.stderr) ? Buffer.concat([Buffer.from(`${words}\n`), e.stderr]) : `${words}${e.stderr ? `\n${e.stderr}` : ""}`;
  return err;
}

/** Whether a child's error is its output passing its `maxBuffer`. */
export function isOverrun(err: unknown): err is Error & { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" } {
  return !!err && typeof err === "object" && (err as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}

function mib(bytes: number): string {
  return bytes >= 2 ** 20 ? `${Math.round(bytes / 2 ** 20)} MiB` : `${bytes} bytes`;
}

/** A promise's `catch` that throws its error again, an overrun of `limit` named by {@link namedOverrun}. */
export function rethrowNamed(err: unknown, limit = CHILD_OUTPUT_BYTES): never {
  throw namedOverrun(err, limit);
}
