<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0010 add_asset takes a path on the machine, not bytes" (6053093f-7a27-4346-bd37-69eadb372b1e); change it there. -->

# 0010 add_asset takes a path on the machine, not bytes

Status: accepted

A session's way into the asset store is a tool call, and a tool call is text in a transcript. Handing `add_asset` base64 bytes would put a 2 MB screenshot into the conversation as ~2.7 MB of argument text, and again into `session_events`, which already grows ~30 MB a day (TODO-60) — for a file the model never needs to see, since the point of storing it is that someone *else* reads it later.

**`add_asset` takes an absolute path on the machine and the server reads the file.** The common case costs nothing: a Playwright screenshot is already a file on disk. Nothing base64 ever enters a transcript on the way in.

The consequence is a coupling worth naming: **the store now assumes the app and its sessions share a filesystem.** That holds today — in-app sessions run in-process with the server, and the HTTP MCP endpoint is registered at localhost — and it is the first assumption that would break if afk ever served a session running anywhere else. The reply is not to add a bytes argument beside the path (two ways in, and the expensive one always available to be picked by accident) but to decide then what an off-machine session's upload looks like.

No new reach is granted: a session that can call this tool already has Read and Bash on the same machine.

*Amended 17 Oct 2026 by AFK-962.* An off-machine session's upload is now decided. A session in a cell still names a path on its own machine, and the transcript still carries only the path. Its runner reads the file and sends the bytes in the call's `_meta`, which no transcript records. The hub writes them where only that session may name them and points the call there. So the tool keeps one way in. On a hub the old premise reverses: a session there has no Read on the server's disk. So the path-taking tools refuse anything outside the session's own uploads, or the tool would grant the hub's files. See [Cells](../architecture/cells/sessions-toolchains-and-warm-pools.md), *Uploads*.
