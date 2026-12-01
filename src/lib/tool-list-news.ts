/**
 * Telling a session's CLI that its tools changed (AFK-783).
 *
 * A runner outlives an install, and its CLI keeps the tool list it loaded
 * until it is told the list changed. So the runner keeps, per MCP server, the
 * version of the list the CLI last listed (each `tools/list` answer names its
 * version in `TOOLS_HEADER`) and the version the server serves now (from its
 * hello reply and every MCP answer). Where they differ, the CLI is owed one
 * `notifications/tools/list_changed`, once per version: Claude Code lists the
 * tools again on it, as long as the server's `initialize` declared
 * `tools.listChanged`. What that brings a live session is a tool it did not
 * have, and the new shape of one it has not yet loaded. One it has loaded
 * keeps the definition it was first sent (`STALE_SCHEMA` in mcp-rpc.ts).
 *
 * Only erasable TypeScript here: the runner runs this file under node's type
 * stripping, with no build step.
 */

export const LIST_CHANGED_EVENT = `event: message\ndata: ${JSON.stringify({
  jsonrpc: "2.0",
  method: "notifications/tools/list_changed",
})}\n\n`;

export class ToolListNews {
  private lists = new Map<string, { loaded?: string; serves?: string; told?: string }>();

  private list(name: string) {
    let list = this.lists.get(name);
    if (!list) this.lists.set(name, (list = {}));
    return list;
  }

  /** The CLI listed a server's tools, at this version. */
  listed(name: string, version: string) {
    const list = this.list(name);
    list.loaded = version;
    list.serves = version;
  }

  /** The server serves this version of a server's tools now. */
  serving(name: string, version: string | undefined) {
    if (version) this.list(name).serves = version;
  }

  /**
   * A server's answer to one request, as the runner passes it back: the news
   * to put ahead of it, or null. The CLI's own client lists for the CLI and is
   * told in a tool call's answer. A request through `afk-tool` (AFK-7502)
   * only says what the server serves, so a list or call from a shell never
   * stands in for the CLI's, and the CLI hears on its listen stream or at its
   * next call.
   */
  answered(name: string, method: string | undefined, version: string | undefined, fromCli: boolean): { from: string; to: string } | null {
    if (method !== "tools/list" && method !== "tools/call") return null;
    if (!fromCli) {
      this.serving(name, version);
      return null;
    }
    if (method === "tools/list") {
      if (version) this.listed(name, version);
      return null;
    }
    this.serving(name, version);
    return this.owed(name);
  }

  /**
   * Whether the CLI is owed news that a server's list changed, which it then
   * takes as told: the versions it would be told of, or null.
   */
  owed(name: string): { from: string; to: string } | null {
    const list = this.list(name);
    if (!list.loaded || !list.serves || list.serves === list.loaded || list.serves === list.told) return null;
    list.told = list.serves;
    return { from: list.loaded, to: list.serves };
  }
}
