/**
 * The reason a failed image build gives (AFK-12688), for the head of its
 * failure's line, since its output comes back as a tail whose head may be cut
 * mid-line: the emulator's own message where the build ran under QEMU, else
 * BuildKit's `ERROR:` line, else buildctl's `error:` line, each the last of
 * its kind and read past BuildKit's step prefix (`#12 451.2 `). Null where the
 * output holds none.
 */
export function buildReason(output: string): string | null {
  const lines = output.split("\n");
  const last = (re: RegExp) => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = re.exec(lines[i]);
      if (m) return m[1].trim().slice(0, REASON_MOST);
    }
    return null;
  };
  return last(/(qemu: \S.*)/) ?? last(/\b(ERROR: \S.*)/) ?? last(/^\s*(error: \S.*)/);
}

/** The longest reason kept, since a RUN step's command can run long. */
const REASON_MOST = 400;

/**
 * A failed build's error (AFK-12688): its reason, then what failed, then the
 * build's output, so the line a reader sees first names why however the
 * output's head was cut. A one-line error, as a cell's refusal to build is,
 * is its own reason.
 */
export function buildFailure(what: string, error: string): string {
  const said = error.trim();
  const reason = buildReason(said) ?? (/^[^\n]+$/.test(said) ? said : null);
  if (reason === said) return `${said} — ${what}`;
  return `${reason ? `${reason} — ` : ""}${what}\n${said}`;
}
