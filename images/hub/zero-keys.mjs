// The keys `next build` makes at random, zeroed in the hub image (AFK-12416),
// so a release published where anyone can pull it carries none: the draft
// mode id and its signing and encryption keys (prerender-manifest.json and
// server/preview-props.json) and the Server Functions encryption key
// (server/server-reference-manifest.json and .js). afk uses neither draft
// mode nor Server Functions, which next-keys.test.ts holds, so a zero key
// guards nothing; an installation that needs one sets
// NEXT_SERVER_ACTIONS_ENCRYPTION_KEY at run time, which Next reads ahead of
// the manifest. Each value keeps its length and alphabet, hex as 0s and
// base64 as As, and a file that names none of its keys fails the build, as a
// Next that moves them would.
//
//   node images/hub/zero-keys.mjs <a build's .next directory>
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const PREVIEW = ["previewModeId", "previewModeSigningKey", "previewModeEncryptionKey"];
/** Each file, under .next, and the keys it holds. */
export const KEYED = {
  "prerender-manifest.json": PREVIEW,
  "server/preview-props.json": PREVIEW,
  "server/server-reference-manifest.json": ["encryptionKey"],
  "server/server-reference-manifest.js": ["encryptionKey"],
};

/** `text` with each of `keys` zeroed, read as JSON or as JSON escaped in a string; answers it and how many it zeroed. */
export function zeroed(text, keys) {
  let n = 0;
  const re = new RegExp(`(\\\\?"(${keys.join("|")})\\\\?"\\s*:\\s*\\\\?")([A-Za-z0-9+/=_-]+)`, "g");
  const out = text.replace(re, (_m, head, key, value) => {
    n++;
    return head + value.replace(/[A-Za-z0-9+/_-]/g, key === "encryptionKey" ? "A" : "0");
  });
  return { text: out, n };
}

/** Every keyed file under `dir` zeroed in place; throws where one names none of its keys. */
export function zeroKeys(dir) {
  for (const [file, keys] of Object.entries(KEYED)) {
    const at = path.join(dir, file);
    const { text, n } = zeroed(readFileSync(at, "utf8"), keys);
    if (n === 0) throw new Error(`${file} names none of ${keys.join(", ")}: Next has moved its keys, and the image would carry them`);
    writeFileSync(at, text);
    console.log(`zero-keys: ${file}: ${n} zeroed`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) zeroKeys(process.argv[2]);
