/*
 * An http journey's exchanges as the pages read them back from a recording's
 * kept HAR (AFK-1865): what `http-record.ts` wrote, each entry saying its
 * kind, its step and where it falls. No server code, so a page imports it.
 */

export type ExchangeKind = "request" | "webhook" | "tunnel";

/** One exchange as a page shows it, read back from a kept HAR. */
export interface HttpExchangeView {
  kind: ExchangeKind;
  step: number | null;
  offsetMs: number;
  /** When it started, on the recording's clock; null where the HAR's start doesn't read. */
  startedMs: number | null;
  method: string;
  url: string;
  status: number;
  statusText: string;
  ms: number;
  error: string | null;
  /** `cut`: what afk kept of a body it cut, as the HAR's comment on it says (AFK-8984). */
  request: { headers: { name: string; value: string }[]; body: string | null; size: number; cut?: string };
  response: { headers: { name: string; value: string }[]; body: string | null; size: number; cut?: string };
}

/** What a kept HAR says it left out of the recording, as its log's comment says it (AFK-8984); null where it left nothing out. */
export function harLeftOut(text: string): string | null {
  try {
    const comment = (JSON.parse(text) as { log?: { comment?: unknown } }).log?.comment;
    return typeof comment === "string" && comment ? comment : null;
  } catch {
    return null;
  }
}

/** A body's cut, as its HAR comment names it. */
const cutOf = (part: { comment?: unknown } | undefined): { cut?: string } => (typeof part?.comment === "string" && part.comment ? { cut: part.comment } : {});

const startOf = (x: unknown): number | null => {
  const t = typeof x === "string" ? Date.parse(x) : NaN;
  return Number.isFinite(t) ? t : null;
};

/** A kept HAR's entries, as the pages show them; empty where it doesn't read. */
export function readHar(text: string): HttpExchangeView[] {
  let doc: { log?: { entries?: unknown[] } };
  try {
    doc = JSON.parse(text) as typeof doc;
  } catch {
    return [];
  }
  return (doc.log?.entries ?? []).flatMap((x) => {
    const e = x as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (!e?.request || !e?.response) return [];
    const kind: ExchangeKind = e._afkKind === "webhook" || e._afkKind === "tunnel" ? e._afkKind : "request";
    return [
      {
        kind,
        step: typeof e._afkStep === "number" ? e._afkStep : null,
        offsetMs: typeof e._afkOffsetMs === "number" ? e._afkOffsetMs : 0,
        startedMs: startOf(e.startedDateTime),
        method: String(e.request.method ?? ""),
        url: String(e.request.url ?? ""),
        status: Number(e.response.status ?? 0),
        statusText: String(e.response.statusText ?? ""),
        ms: Number(e.time ?? 0),
        error: typeof e._afkError === "string" ? e._afkError : null,
        request: { headers: e.request.headers ?? [], body: e.request.postData?.text ?? null, size: Number(e.request.bodySize ?? 0), ...cutOf(e.request.postData) },
        response: { headers: e.response.headers ?? [], body: e.response.content?.text ?? null, size: Number(e.response.content?.size ?? 0), ...cutOf(e.response.content) },
      },
    ];
  });
}

/** A body as a page shows it: JSON laid out, anything else as it came. */
export function prettyBody(body: string): string {
  const t = body.trim();
  if (!t.startsWith("{") && !t.startsWith("[")) return body;
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return body;
  }
}

/** Every HTTPS connection to one host in one group of the list, folded into one row (AFK-13854). */
export interface TunnelFold {
  /** The host as the row names it, `:443` left off and any other port kept. */
  host: string;
  /** Each connection's index in the recording's exchanges. */
  members: number[];
  sent: number;
  received: number;
  /** From the first start to the last end, over the connections whose start reads; null where none does. */
  spanMs: number | null;
  errors: string[];
}

/** A row of one group of the HTTP list: an exchange, or the HTTPS connections to one host folded. */
export type ListRow<T> = { exchange: T; i: number } | { tunnels: TunnelFold; i: number };

/**
 * One group's exchanges as its rows: every HTTPS connection afk passed
 * through unread to one host folds into one row, at the place of the first
 * of them, and anything else keeps a row of its own. Pure, so it reads a
 * recording made before the fold too.
 */
export function foldTunnels<T extends Pick<HttpExchangeView, "kind" | "url" | "startedMs" | "ms" | "error" | "request" | "response">>(items: readonly { e: T; i: number }[]): ListRow<T>[] {
  const rows: ListRow<T>[] = [];
  const byHost = new Map<string, TunnelFold>();
  const ends = new Map<string, { from: number; to: number }>();
  for (const { e, i } of items) {
    if (e.kind !== "tunnel") {
      rows.push({ exchange: e, i });
      continue;
    }
    const host = e.url.replace(/:443$/, "");
    let fold = byHost.get(host);
    if (!fold) {
      fold = { host, members: [], sent: 0, received: 0, spanMs: null, errors: [] };
      byHost.set(host, fold);
      rows.push({ tunnels: fold, i });
    }
    fold.members.push(i);
    fold.sent += e.request.size;
    fold.received += e.response.size;
    if (e.error) fold.errors.push(e.error);
    if (e.startedMs !== null) {
      const was = ends.get(host);
      const from = Math.min(was?.from ?? Infinity, e.startedMs);
      const to = Math.max(was?.to ?? -Infinity, e.startedMs + e.ms);
      ends.set(host, { from, to });
      fold.spanMs = to - from;
    }
  }
  return rows;
}

/** A size in bytes as a folded row says it: B, whole KB, or MB to one decimal, the unit chosen after rounding. */
export function bytesWords(n: number): string {
  const b = Math.round(n);
  if (b < 1000) return `${b} B`;
  const kb = Math.round(b / 1000);
  if (kb < 1000) return `${kb} KB`;
  return `${(b / 1_000_000).toFixed(1)} MB`;
}

/** A span as a folded row says it: seconds, or minutes and seconds past a minute, the unit chosen after rounding. */
export function spanWords(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

const connections = (n: number) => `${n} connection${n === 1 ? "" : "s"}`;

/** A folded row's summary: how many connections and what they received. */
export const tunnelSummary = (f: TunnelFold) => `${connections(f.members.length)} · ${bytesWords(f.received)} received`;

/** What a folded row says opened: what afk can tell of HTTPS it didn't read. */
export const tunnelWords = (f: TunnelFold) =>
  `afk passes HTTPS through without reading it, so it shows only where each connection went and how much it carried: ${connections(f.members.length)}${f.spanMs === null ? "" : ` over ${spanWords(f.spanMs)}`}, ${bytesWords(f.sent)} sent and ${bytesWords(f.received)} received.`;

/** A folded row's error line, where any of its connections ended with one; null where none did. */
export const tunnelErrorWords = (f: TunnelFold) => (f.errors.length === 0 ? null : `${f.errors.length} ended with an error: ${f.errors[0]}`);
