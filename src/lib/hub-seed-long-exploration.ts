import { crc32, deflateSync } from "node:zlib";
import type { PgDb } from "./store/connection";

/**
 * A long exploration's transcript, seeded (AFK-14901): Q3's 10,000 stored
 * events, shaped as AFK-14150's were when exploration AFK-14886 measured why
 * a long session opened slowly and its message box lagged. The session pane's
 * work is proved on it (AFK-14899's parts), so its shape is the real one's:
 * - a turn of about 21 calls, a person's message starting every fifth turn,
 *   two texts and a result in each;
 * - mostly Bash, then afk's document, todo and design tools, Read and Write;
 * - an empty thinking block before about 55% of calls, and the CLI's
 *   `thinking_tokens` and `status` system events beside them, which were 41%
 *   of AFK-14150's events;
 * - inputs of median 239 and p90 1,669 characters, results of median 1,369,
 *   p90 11,763 and a top of 52,072, texts of median 768 and p90 3,630 with
 *   lists, fences and tables;
 * - a picture in about one result in twenty, each the same 100 KB PNG.
 *
 * The words are neutral fixture text, the same on every seed: a generator
 * seeded once, so a copy's figures compare with another's.
 */

/** One stored event: its `type` column and its payload. */
export interface SeedEvent {
  type: "sdk" | "user_input";
  payload: Record<string, unknown>;
}

/** Q3's transcript (the Quality register's Q3): one session's stored events. */
export const Q3_ENTRIES = 10_000;

/** The calls in a turn, about. */
export const CALLS_A_TURN = 21;
/** A person's message starts every so many turns. */
export const PEOPLE_EVERY = 5;
/** The share of calls a thinking block comes before. */
export const THINKING_SHARE = 0.55;
/** The share of results that carry a picture. */
export const PICTURE_SHARE = 0.05;
/** The longest result, as AFK-14150's was. */
export const RESULT_TOP = 52_072;

/** Each tool and its weight among the calls. */
export const TOOL_MIX: [string, number][] = [
  ["Bash", 52],
  ["Read", 11],
  ["mcp__harness__read_doc", 8],
  ["mcp__harness__read_todo", 6],
  ["mcp__harness__search_docs", 4],
  ["mcp__harness__search_todos", 4],
  ["Write", 5],
  ["Edit", 4],
  ["mcp__harness__edit_doc", 3],
  ["mcp__harness__read_design", 3],
];

/** Tools whose input is only what they name, about 70 characters: the rest carry text. */
const SMALL_INPUT = new Set(["Read", "mcp__harness__read_doc", "mcp__harness__read_todo", "mcp__harness__read_design"]);

/** A generator of numbers in [0, 1), the same for the same seed (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The standard normal quantile at `p` (Acklam's approximation, good to about
 * 1e-9), so sizes are drawn evenly across their distribution rather than by
 * chance: a few hundred texts then hold their median and p90 closely.
 */
function normalAt(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const tail = (q: number) => (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  if (p < 0.02425) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - 0.02425) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * Log-normal sizes whose quantile `atZ` (a z-score) is `at` and whose spread
 * is `sigma`, within [min, max]: each draw the next of the golden ratio's
 * sequence through the quantiles.
 */
function logNormal(at: number, atZ: number, sigma: number, min: number, max: number): () => number {
  const mu = Math.log(at) - atZ * sigma;
  let k = 0;
  return () => {
    const p = (k * 0.6180339887498949 + 0.5) % 1;
    k++;
    return Math.round(Math.min(max, Math.max(min, Math.exp(mu + sigma * normalAt(p)))));
  };
}

const Z90 = 1.2816;
/** Texts: median 768, p90 3,630. */
const textSizes = () => logNormal(768, 0, Math.log(3630 / 768) / Z90, 40, 20_000);
/** Results: median 1,369, p90 11,763, the top below. */
const resultSizes = () => logNormal(1369, 0, Math.log(11763 / 1369) / Z90, 2, RESULT_TOP - 1);
/**
 * Text-carrying inputs' sizes. The calls that take a small input (a
 * picture's Read among them) sit below 239, so the rest are drawn with their
 * quantiles moved up past that share, which holds the whole's median at 239
 * and its p90 at 1,669.
 */
function inputSizes(): () => number {
  const weight = (tools: [string, number][]) => tools.reduce((n, [, w]) => n + w, 0);
  const small = PICTURE_SHARE + (1 - PICTURE_SHARE) * (weight(TOOL_MIX.filter(([t]) => SMALL_INPUT.has(t))) / weight(TOOL_MIX));
  const [z50, z90] = [0.5, 0.9].map((q) => normalAt((q - small) / (1 - small)));
  return logNormal(239, z50, Math.log(1669 / 239) / (z90 - z50), 20, 30_000);
}

const WORDS = (
  "fixture order widget ledger basket till receipt stock shelf aisle parcel courier invoice refund voucher " +
  "customer counter queue window drawer column row table record entry field value total balance price " +
  "page panel button label heading list summary detail note reason step check proof branch commit test " +
  "service route handler reader writer cache index batch sweep clock tick slot pool queue worker job " +
  "the a an of to in on at by for with from and or but not each every one two three this that which " +
  "reads writes keeps shows lists moves adds drops opens closes counts holds waits starts ends returns"
).split(" ");

function words(r: () => number, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(WORDS[Math.floor(r() * WORDS.length)]);
  return out.join(" ");
}

/** A sentence, capitalised and stopped. */
function sentence(r: () => number): string {
  const s = words(r, 6 + Math.floor(r() * 12));
  return `${s[0].toUpperCase()}${s.slice(1)}.`;
}

/** Plain text of about `size` characters, in lines of about 80. */
function lines(r: () => number, size: number): string {
  let out = "";
  while (out.length < size) out += `${words(r, 4 + Math.floor(r() * 10))}\n`;
  return out.slice(0, size);
}

/** Markdown of about `size` characters: paragraphs, and now and then a list, a code fence or a table. */
function markdown(r: () => number, size: number): string {
  const parts: string[] = [];
  let length = 0;
  while (length < size) {
    const pick = r();
    let part: string;
    if (pick < 0.15) part = Array.from({ length: 2 + Math.floor(r() * 4) }, () => `- ${sentence(r)}`).join("\n");
    else if (pick < 0.25) part = `\`\`\`ts\n${Array.from({ length: 2 + Math.floor(r() * 6) }, () => `const ${WORDS[Math.floor(r() * 20)]} = ${JSON.stringify(words(r, 3))};`).join("\n")}\n\`\`\``;
    else if (pick < 0.32) {
      const rows = Array.from({ length: 2 + Math.floor(r() * 4) }, () => `| ${words(r, 2)} | ${Math.floor(r() * 1000)} | ${words(r, 3)} |`);
      part = ["| Name | Count | Note |", "|---|---|---|", ...rows].join("\n");
    } else part = Array.from({ length: 1 + Math.floor(r() * 4) }, () => sentence(r)).join(" ");
    parts.push(part);
    length += part.length + 2;
  }
  return parts.join("\n\n").slice(0, Math.max(size, 1));
}

function pick<T>(r: () => number, mix: [T, number][]): T {
  const total = mix.reduce((n, [, w]) => n + w, 0);
  let at = r() * total;
  for (const [v, w] of mix) if ((at -= w) < 0) return v;
  return mix[mix.length - 1][0];
}

/** The input a call of `tool` takes, its text about `size` characters where it carries one. */
function inputOf(r: () => number, tool: string, n: number, size: number): Record<string, unknown> {
  const file = `/afk-disk/workspace/fixture/src/${WORDS[n % 20]}/${WORDS[(n * 7) % 20]}.ts`;
  switch (tool) {
    case "Read":
      return { file_path: file };
    case "mcp__harness__read_doc":
      return { doc_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` };
    case "mcp__harness__read_todo":
      return { todo_id: `FXC-${(n % 400) + 1}` };
    case "mcp__harness__read_design":
      return { design: `design:00000000-0000-4000-9000-${String(n).padStart(12, "0")}` };
    case "Write":
      return { file_path: file, content: lines(r, size) };
    case "Edit":
      return { file_path: file, old_string: lines(r, Math.ceil(size / 2)), new_string: lines(r, Math.floor(size / 2)) };
    case "mcp__harness__edit_doc":
      return { doc_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, old_string: markdown(r, Math.ceil(size / 2)), new_string: markdown(r, Math.floor(size / 2)) };
    case "mcp__harness__search_docs":
    case "mcp__harness__search_todos":
      return { query: words(r, 3), product_id: "fixture-chain", note: lines(r, Math.max(0, size - 60)) };
    default:
      return { command: lines(r, size).trimEnd(), description: sentence(r) };
  }
}

/** The input, its JSON about `size` characters where it carries text: its keys and escapes come out of the text. */
function sized(r: () => number, tool: string, n: number, size: number): Record<string, unknown> {
  if (size === 0) return inputOf(r, tool, n, 0);
  const over = JSON.stringify(inputOf(seeded(n), tool, n, size)).length - size;
  return inputOf(r, tool, n, Math.max(1, size - over));
}

let picture: string | null = null;

/** The one picture the results carry: a PNG of 160 by 160 pixels of noise, about 100 KB in base64. */
export function seedPicture(): string {
  if (picture) return picture;
  const side = 160;
  const r = seeded(14901);
  const raw = Buffer.alloc((side * 3 + 1) * side);
  for (let y = 0; y < side; y++) for (let x = 0; x < side * 3; x++) raw[y * (side * 3 + 1) + 1 + x] = Math.floor(r() * 256);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  picture = png.toString("base64");
  return picture;
}

/** A thinking block's signature: the CLI's are about 1,200 characters of base64. */
function signature(r: () => number): string {
  return Buffer.from(Array.from({ length: 900 }, () => Math.floor(r() * 256))).toString("base64");
}

const assistant = (id: string, block: Record<string, unknown>) => ({
  type: "assistant",
  message: { model: "claude-fixture", id, type: "message", role: "assistant", content: [block], stop_reason: null, usage: { input_tokens: 2, output_tokens: 9 } },
  parent_tool_use_id: null,
  session_id: "long-exploration",
  uuid: id,
});

/**
 * The events of a long exploration, `count` at most and within a turn of
 * it: whole turns, so the last ends with its result. `person` names who
 * sends the people's messages.
 */
export function longExplorationEvents(count: number, person: { id: string; name: string } | null = null): SeedEvent[] {
  const r = seeded(14901);
  const [textSize, resultSize, inputSize] = [textSizes(), resultSizes(), inputSizes()];
  const out: SeedEvent[] = [];
  let n = 0;
  const system = (subtype: string, extra: Record<string, unknown>) => ({ type: "sdk" as const, payload: { type: "system", subtype, ...extra, session_id: "long-exploration", uuid: `sys_${n++}` } });
  for (let turn = 0; ; turn++) {
    const events: SeedEvent[] = [];
    if (turn % PEOPLE_EVERY === 0) events.push({ type: "user_input", payload: { text: markdown(r, 120 + Math.floor(r() * 600)), attachments: [], ...(person ? { person } : {}) } });
    events.push(system("status", { status: "requesting" }));
    events.push({ type: "sdk", payload: assistant(`msg_long_${n++}`, { type: "text", text: markdown(r, textSize()) }) });
    const calls = CALLS_A_TURN - 6 + Math.floor(r() * 13);
    for (let c = 0; c < calls; c++) {
      const pictured = r() < PICTURE_SHARE;
      const tool = pictured ? "Read" : pick(r, TOOL_MIX);
      if (r() < THINKING_SHARE) events.push({ type: "sdk", payload: assistant(`msg_long_${n++}`, { type: "thinking", thinking: "", signature: signature(r) }) });
      const ticks = 1 + (r() < 0.66 ? 1 : 0);
      for (let t = 0; t < ticks; t++) events.push(system("thinking_tokens", { estimated_tokens: 40 * (t + 1), estimated_tokens_delta: 40 }));
      const use = `toolu_long_${n++}`;
      const size = SMALL_INPUT.has(tool) ? 0 : inputSize();
      events.push({ type: "sdk", payload: assistant(`msg_long_${n++}`, { type: "tool_use", id: use, name: tool, input: sized(r, tool, n, size) }) });
      if (r() < 0.35) events.push(system("status", { status: "requesting" }));
      // One result at the top, as AFK-14150 had one.
      const text = lines(r, turn === 3 && c === 0 ? RESULT_TOP : resultSize());
      const content = pictured
        ? [
            { type: "text", text },
            { type: "image", source: { type: "base64", media_type: "image/png", data: seedPicture() } },
          ]
        : text;
      events.push({
        type: "sdk",
        payload: {
          type: "user",
          message: { role: "user", content: [{ tool_use_id: use, type: "tool_result", content }] },
          parent_tool_use_id: null,
          session_id: "long-exploration",
          uuid: `res_${n++}`,
          ...(tool === "Bash" ? { tool_use_result: { stdout: text, stderr: "", interrupted: false, isImage: false } } : {}),
        },
      });
    }
    const closing = markdown(r, textSize());
    events.push({ type: "sdk", payload: assistant(`msg_long_${n++}`, { type: "text", text: closing }) });
    events.push({
      type: "sdk",
      payload: { type: "result", subtype: "success", is_error: false, num_turns: calls, result: closing, stop_reason: "end_turn", total_cost_usd: 0, session_id: "long-exploration", uuid: `end_${n++}` },
    });
    if (out.length + events.length > count) return out;
    out.push(...events);
  }
}

/**
 * Write `events` to a session's transcript in bulk, a statement for every
 * 500, one second apart from `from` on, as a session's own were stamped
 * while it ran. No SIEM pointer and no NOTIFY: nobody watches a seed.
 */
export async function seedTranscript(db: PgDb, sessionId: string, events: SeedEvent[], from: Date): Promise<number> {
  for (let at = 0; at < events.length; at += 500) {
    const rows = events.slice(at, at + 500).map((e, i) => ({ ord: at + i, type: e.type, payload: JSON.stringify(e.payload), created_at: new Date(from.getTime() + (at + i) * 1000).toISOString() }));
    await db
      .prepare(
        `INSERT INTO session_events (session_id, type, payload, created_at)
         SELECT @session, e.type, e.payload::json, e.created_at::timestamptz
         FROM json_to_recordset(@rows::json) AS e(ord int, type text, payload text, created_at text) ORDER BY e.ord`,
      )
      .run({ session: sessionId, rows: JSON.stringify(rows) });
  }
  return events.length;
}
