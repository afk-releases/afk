/**
 * A tool's answer as a Kiro session's model can read it (AFK-10001). kiro-cli
 * keeps a tool result's `resource` blob only where its type is `image/*`,
 * `text/*` or `application/json` (`parseResponseContent` in `@kiro/agent`
 * 0.66.102), and drops any other, a PDF's included, logging `Unsupported
 * resource mime type` where the model is told nothing. So the runner of a
 * Kiro session puts words in such a blob's place, naming it, its size and
 * what the session can ask for instead. Both of a session's routes to afk's
 * tools pass the runner's `/mcp/<server>`, MCP and `afk-tool` alike, so this
 * holds on either.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */

type Block = { type?: unknown; resource?: { uri?: unknown; mimeType?: unknown; blob?: unknown } };

/** Whether kiro-cli hands a resource blob of this type on to the model. */
export function kiroKeepsBlob(mimeType: string): boolean {
  return /^image\//.test(mimeType) || /^text\//.test(mimeType) || mimeType === "application/json";
}

/** The words a session reads where kiro-cli would have dropped a blob. */
export function droppedBlobWords(uri: string, mimeType: string, bytes: number): string {
  const what = mimeType === "application/pdf" ? "a PDF" : `a file of type ${mimeType}`;
  return (
    `${uri} is ${what} of ${bytes.toLocaleString("en-GB")} bytes, which this session can't read: ` +
    `kiro-cli passes no ${mimeType} in a tool's answer to the model. ` +
    `Ask the person to attach it to a message, or for its text, or for its pages as images.`
  );
}

/**
 * A JSON-RPC answer with each blob kiro-cli would drop put as words, or null
 * where it holds none and goes on as it came.
 */
export function kiroAnswer(body: string): string | null {
  let rpc: { result?: { content?: unknown } };
  try {
    rpc = JSON.parse(body);
  } catch {
    return null;
  }
  const content = rpc?.result?.content;
  if (!Array.isArray(content)) return null;
  let changed = false;
  const next = content.map((c: Block) => {
    const r = c?.resource;
    if (c?.type !== "resource" || typeof r?.blob !== "string") return c;
    const mimeType = typeof r.mimeType === "string" ? r.mimeType : "application/octet-stream";
    if (kiroKeepsBlob(mimeType)) return c;
    changed = true;
    const uri = typeof r.uri === "string" ? r.uri : "the file";
    return { type: "text", text: droppedBlobWords(uri, mimeType, Buffer.from(r.blob, "base64").length) };
  });
  return changed ? JSON.stringify({ ...rpc, result: { ...rpc.result, content: next } }) : null;
}
