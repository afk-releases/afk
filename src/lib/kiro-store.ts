/**
 * A Kiro session's store, kept on the hub (AFK-6741, the Kiro plan's
 * decision 21), as a Claude Code session's transcript is (`cli-transcript.ts`).
 *
 * kiro-cli keeps a conversation under `~/.kiro/sessions/<hash>/<sessionId>/`
 * (`messages.jsonl` among it), and `session/load` reads it back from there.
 * A pod's disk goes with its Sandbox, so the runner puts the store on the
 * hub at each end, through the transcript route, keyed by Kiro's sessionId,
 * and a revive whose disk has none puts it back before `session/load`.
 *
 * On the wire it is JSONL, one line a file, `{ "kiro_file": <path under
 * ~/.kiro/sessions>, "text": <its content> }`, so the hub redacts it line by
 * line as it does a transcript and every line stays JSON. A file that isn't
 * UTF-8 text goes as `"base64"` instead of `"text"`.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redactText, type Rules } from "./redaction.ts";

/** Where kiro-cli keeps its sessions, under a home. */
export function kiroSessionsDir(home: string): string {
  return path.join(/*turbopackIgnore: true*/ home, ".kiro", "sessions");
}

/** A session's directory under its sessions dir, as a path relative to it, or null where the disk holds none. */
export function findKiroSession(sessionsDir: string, sessionId: string): string | null {
  if (!safeName(sessionId) || !existsSync(sessionsDir)) return null;
  for (const hash of readdirSync(sessionsDir)) {
    const dir = path.join(/*turbopackIgnore: true*/ sessionsDir, hash, sessionId);
    try {
      if (statSync(dir).isDirectory()) return path.join(/*turbopackIgnore: true*/ hash, sessionId);
    } catch {
      // Not this one.
    }
  }
  return null;
}

function safeName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== "..";
}

function walk(root: string, rel: string, out: string[]): void {
  for (const name of readdirSync(path.join(/*turbopackIgnore: true*/ root, rel))) {
    const r = path.join(/*turbopackIgnore: true*/ rel, name);
    const st = statSync(path.join(/*turbopackIgnore: true*/ root, r));
    if (st.isDirectory()) walk(root, r, out);
    else if (st.isFile()) out.push(r);
  }
}

/** The session's store as the hub keeps it, each text line redacted with `rules`; null where the disk holds none. */
export function packKiroSession(sessionsDir: string, sessionId: string, rules: Rules): string | null {
  const dir = findKiroSession(sessionsDir, sessionId);
  if (!dir) return null;
  const files: string[] = [];
  walk(sessionsDir, dir, files);
  const lines: string[] = [];
  for (const rel of files.sort()) {
    const bytes = readFileSync(path.join(/*turbopackIgnore: true*/ sessionsDir, rel));
    const text = bytes.toString("utf8");
    const isText = Buffer.from(text, "utf8").equals(bytes);
    lines.push(
      JSON.stringify(
        isText
          ? { kiro_file: rel, text: text.split("\n").map((l) => redactText(l, rules, { patterns: false }).text).join("\n") }
          : { kiro_file: rel, base64: bytes.toString("base64") },
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Put a kept store back under the sessions dir, for `session/load`. Only paths under that session's own directory are written. Returns how many files. */
export function unpackKiroSession(sessionsDir: string, sessionId: string, body: string): number {
  let n = 0;
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    let entry: { kiro_file?: unknown; text?: unknown; base64?: unknown };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    if (typeof entry.kiro_file !== "string") continue;
    const parts = entry.kiro_file.split(/[\\/]/);
    // <hash>/<sessionId>/..., every segment a plain name.
    if (parts.length < 3 || parts[1] !== sessionId || !parts.every(safeName)) continue;
    const file = path.join(/*turbopackIgnore: true*/ sessionsDir, ...parts);
    const content = typeof entry.text === "string" ? Buffer.from(entry.text, "utf8") : typeof entry.base64 === "string" ? Buffer.from(entry.base64, "base64") : null;
    if (!content) continue;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { mode: 0o600 });
    n++;
  }
  return n;
}
