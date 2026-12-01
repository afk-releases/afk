/**
 * What a pod needs from a toolchain image itself, read by a probe stage built
 * on it: the M5's builds (`build.ts`) and a cell's builder
 * (`images/builder/build.mts`) build the same stage and read it the same way.
 *
 * Pure, and only erasable TypeScript: the builder runs it under Node's own
 * type stripping.
 */

/** What a pod needs from the image itself: its user's ids, its PATH, whether it has CA certificates, musl's loader and a shell Claude Code takes. */
export interface ImageFacts {
  uid: number;
  gid: number;
  path: string;
  caCertificates: boolean;
  /** It has its own `/lib/ld-musl-<arch>.so.1`, which the runner's CLI runs on; elsewhere the pod mounts the runner's there (AFK-1052). */
  musl: boolean;
  /** Where its bash, else its zsh, is on its PATH: Claude Code's Bash tool takes no other shell (AFK-1202). A build from before the probe read it has none. */
  shell?: string;
}

const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/** The probe stage's Dockerfile, on `from` (an image by digest), as `user` where the config names one. */
export function probeDockerfile(from: string, user: string | null): string {
  const who = user ? ` ${JSON.stringify(user)}` : "";
  return [
    `FROM ${from} AS image`,
    `RUN mkdir -p /tmp/afk-probe && id -u${who} > /tmp/afk-probe/uid && id -g${who} > /tmp/afk-probe/gid \\`,
    `  && printf %s "$PATH" > /tmp/afk-probe/path \\`,
    `  && { test -s /etc/ssl/certs/ca-certificates.crt || test -s /etc/pki/tls/certs/ca-bundle.crt || test -s /etc/ssl/cert.pem; } && echo 1 > /tmp/afk-probe/ca || true \\`,
    `  ; if ls /lib/ld-musl-*.so.1 >/dev/null 2>&1; then echo 1 > /tmp/afk-probe/musl; fi \\`,
    `  ; { command -v bash || command -v zsh; } > /tmp/afk-probe/shell 2>/dev/null || true`,
    "FROM scratch",
    "COPY --from=image /tmp/afk-probe/ /",
    "",
  ].join("\n");
}

/**
 * {@link ImageFacts} from the probe's files (`read` gives a file's trimmed
 * text, "" where it is absent). Throws where the user can't be read, and
 * refuses an image with neither bash nor zsh, whose sessions would have no
 * working Bash tool.
 */
export function factsOf(read: (file: string) => string, user: string | null): ImageFacts {
  if (!read("uid")) throw new Error(`the image's user${user ? ` ${JSON.stringify(user)}` : ""} could not be read`);
  const shell = read("shell").split("\n")[0]?.trim() ?? "";
  if (!shell) {
    throw new Error(
      "the image has neither bash nor zsh on its PATH, and Claude Code's Bash tool runs only in one of them: " +
        "install bash in the toolchain (on Alpine, `apk add --no-cache bash`), or build it on a base that has it",
    );
  }
  return {
    uid: Number(read("uid")),
    gid: Number(read("gid")),
    path: read("path") || DEFAULT_PATH,
    caCertificates: read("ca") === "1",
    musl: read("musl") === "1",
    shell,
  };
}
