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
