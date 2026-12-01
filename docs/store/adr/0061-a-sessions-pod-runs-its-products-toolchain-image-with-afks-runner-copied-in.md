<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0061 A session's pod runs its product's toolchain image, with afk's runner copied in" (4a6a5630-dcec-4172-9bf6-b5e111c35855); change it there. -->

# 0061 A session's pod runs its product's toolchain image, with afk's runner copied in

**Status:** accepted, AFK-641 (part P23 of AFK-634's plan), 11 Oct 2026. Shape settled with AFK-630.

**Note, 23 Oct 2026 (AFK-2139):** the M5 no longer builds `afk/default` or any product's toolchain, so on the M5, *Building a devcontainer.json* and the default and toolchain halves of *When it builds* no longer hold. A hub's release train builds `afk/default` from `images/default/Dockerfile` with plain BuildKit, and a hub's cells build toolchains with `images/builder/` (AFK-1070), which still installs the devcontainers CLI and shares `devcontainer.ts` and `probe.ts`. The M5's own build had never succeeded: the standalone release never carried `@devcontainers/cli` whole, and nothing on the M5 ran the image. The M5 keeps building afk's runner after a landing and on its sweep. `@devcontainers/cli` is no longer one of afk's dependencies. `pod.ts`, `toolchainImageFor` and the script's `pod` proof are gone; a cell's session pod is `cell-agent/templates.mts`.

## Decision

A session's pod is built from two kinds of image, each in Zot and named by digest:

- **The product's toolchain image** is what the session runs in. It is built from the `.devcontainer/devcontainer.json` of the repo the product flags (`product_repos.toolchain`, set with `update_repo`'s `toolchain`, one repo per product). A product with none runs in **afk's default image**, built from `images/default/` in afk's repo.
- **afk's runner image** (`images/runner/`) is everything afk brings to a session, under `/opt/afk`:
  - Node, the Agent SDK's Linux CLI, the runner and the afk plugin;
  - Playwright MCP with Chromium's headless shell and fonts;
  - ffmpeg, psql 18, vips, the idb client, mise, buildctl, ps and lsof.

  In a cell, the pod mounts the runner image itself as an image volume and the session takes its `opt/afk` by subPath at `/opt/afk`, so nothing is copied (AFK-1609, `runnerTree` in `cell-agent/templates.mts`). Where there are no image volumes, on the M5's k3s and in a sandboxed (Kata) cell, an init container copies it into an emptyDir, and the session mounts that at `/opt/afk`. It is never built into a product's image, so an afk landing never rebuilds a product's image, and a product's image never changes for afk.

The code is `src/lib/agent-images/`:
- `devcontainer.ts` reads the config and its Compose services;
- `build.ts` builds and records;
- `probe.ts` reads what a pod needs from a built image;
- `pod.ts` makes the pod that AFK-639 wraps in a SandboxTemplate;
- `sweep.ts` decides when to build.

`scripts/agent-images.mts` builds by hand and applies a proof pod.

## The runner runs on any image

Every binary under `/opt/afk` carries its own loader and libraries. `relocate.sh` points each ELF's interpreter at `/opt/afk/lib`'s `ld.so` and its runpath at `/opt/afk/lib`. Nothing afk runs reads the product's libc, and nothing the product runs reads afk's: no `LD_LIBRARY_PATH` is set.

The build fails if a library is left out. The image's own entrypoint, `afk-runner-selftest`, runs every binary on busybox, which has no glibc. It was proved on busybox, Debian, Ubuntu, Alpine and a client product's image, as uid 1000.

**The CLI is the exception, and it runs exactly as published** (AFK-1052, 17 Oct 2026). Anthropic's terms for hosted use say the Claude Code binary must not be modified, so the image carries the SDK's **musl** CLI byte for byte as npm ships it, and the build checks that with `cmp`. It needs nothing but musl, whose loader is its libc. Its interpreter is `/lib/ld-musl-<arch>.so.1`, so the binary is neither relocated nor run through the loader: running it through the loader would make `/proc/self/exe` the loader, and a Bun executable reads its payload from there.
- **A musl toolchain image** has its own loader at that path, and the pod uses it.
- **On any other image,** the session's pod mounts the runner's `lib/ld-musl.so` (Alpine's musl) by subPath at `/lib/ld-musl-aarch64.so.1` and `/lib/ld-musl-x86_64.so.1`. An image volume takes only a directory as its subPath, so in a cell an init container (`afk-musl`) first copies that one file out of the runner image into an emptyDir of its own, and the pod mounts it from there; where the whole tree is copied, it comes from the copy. A pod isn't told its node's architecture, and the path for the other one names a loader nothing on that node asks for. This is `muslLoaderMounts` in `cell-agent/templates.mts`, and `pod.ts` does the same. So a musl image's own libc is never shadowed.
- **Proved on 17 Oct on arm64,** in pods from the cell agent's own template on the M5's k3s. On Debian bookworm, where `/lib` is a symlink to `usr/lib`, the loader was mounted. On the devcontainers Alpine base (3.23), the image's own loader was used. Each ran a two-turn Agent SDK session with a Bash call. amd64 is proved by its build and checksum; Bun crashes under QEMU.
- **An image whose only shell is ash** runs the CLI, but the CLI's Bash tool wants bash or zsh. So the toolchain's probe refuses such an image (AFK-1202), below.

The runner points the SDK at `/opt/afk/bin/claude`.

**kiro-cli is static, and its engine is relocated** (AFK-6739, 12 Nov 2026). The image carries kiro-cli's musl build, one statically linked binary, at a pinned version and a sha256 for each architecture, as `/opt/afk/kiro/kiro-cli`. `relocate.sh` leaves it alone, as it does mise and buildctl. Its v3 engine is a glibc Node (glibc 2.25 at the most) and the `kas` server, bundled inside the binary, which kiro-cli would unpack into `~/.local/share/kiro-cli` at its first start. The image's `kiro` stage unpacks them once at build time, by starting `kiro-cli acp` with a placeholder key, a proxy nobody listens on and stdin closed, and moves them to `/opt/afk/kiro/node` and `/opt/afk/kiro/kas`. `relocate.sh` then points that Node and the native modules under `kas` at `/opt/afk/lib`, as it does for everything else. `/opt/afk/bin/kiro-cli` is a wrapper that execs it. It sets `KIRO_KAS_NODE_PATH` and `KIRO_KAS_SERVER_PATH` to that engine, so nothing is unpacked at a session's start. It also gives every kiro-cli process these defaults, where the environment hasn't already set one:
- `TOKIO_WORKER_THREADS` and `RAYON_NUM_THREADS`, from the pod's CPU quota (at least 2);
- `KIRO_CHAT_LOG_FILE`, a file per process under `$AFK_SCRATCH/kiro-cli/`;
- `KIRO_CLI_CLIENT_APPLICATION=afk`.

It added 529 MB (1,087 files, 218 MB gzipped) to a tree of 1.54 GB. In a session pod in Dev Squad's cell on arm64, `kiro-cli --version` and an ACP `initialize` both answered, and nothing was unpacked into the home directory. amd64 was proved under QEMU only, on bookworm's glibc 2.36, since the cell has no x86 node.

**Copied on the M5, mounted in a cell:** k3s on the M5 runs on Docker (cri-dockerd), which has no image volumes, and there the copy, 1.4 GB, takes under a second on the node's disk. In an AKS cell the same copy took 9–24s of every pod's start at the init container's 50m CPU request (AFK-1412's split), so since AFK-1609 (afk-cell 0.1.62) a cell mounts the runner image as an image volume. Image volumes are GA in Kubernetes 1.36 and on by default in 1.35. AFK-1609 proved them on Dev Squad's AKS cluster (1.36, containerd 2.3; the runner's self-test passed from one) and on a client cell's OVH cluster (1.35, containerd 2.2), and vcluster 0.37.3 passes them through to the host. A sandboxed cell still copies, since no Kata pool has proved it mounts them. Since AFK-6739 that copy is about 2.1 GB, kiro-cli's 529 MB of it. At the rate measured above, kiro-cli adds about 3 to 9 s to a sandboxed pod's start, an estimate scaled from that rate, not a measurement on Kata.

## Building a devcontainer.json

- **The devcontainers CLI builds it** (`@devcontainers/cli`, a dependency of afk), so its Features and `devcontainer-lock.json` apply exactly as `devcontainer up` would. It builds on docker buildx's remote driver against the cluster's BuildKit (builder `afk-buildkit`), for `linux/arm64`, and pushes to Zot.
- **The CLI won't push a Compose config, or build one for a platform.** afk resolves the Compose files with `docker compose config --format json`. It writes `afk-toolchain.json` beside the original (not a dotfile, which would read `.devcontainer-lock.json`), with the main service's image or Dockerfile and the Features, and builds that.
- **A built image runs no lifecycle commands.** `onCreateCommand`, `updateContentCommand`, `postCreateCommand` and `postStartCommand` are recorded with the image, for the pod's session to run once its repo is on its disk (AFK-639).
- **A probe stage** on the built image records its user's uid and gid, its `PATH`, whether it has a CA bundle, whether it has musl's loader (`musl`, AFK-1052), and where its bash, else its zsh, is on its `PATH` (`shell`, AFK-1202). Kubernetes needs a numeric user, and a pod's `PATH` replaces the image's. The probe reads no other variable: the runner puts its own environment, which the container runtime fills from the image's `ENV`, beneath the boot's for a session's commands and a person's terminal alike, with devcontainer.json's `containerEnv` and `remoteEnv` between, so the image's other variables reach them while afk's `PATH` order and its own variables stand (AFK-5869, `toolchain-env.ts`). An image with neither bash nor zsh fails its build, saying to install bash (`apk add --no-cache bash` on Alpine): its sessions would have no working Bash tool. The stage and its reading are `probe.ts`, which the M5's builds and a cell's builder (`images/builder/build.mts`) share.

## Compose services are sidecars

The services a config runs, other than its main service, become native sidecars in the session's pod: init containers with `restartPolicy: Always`.
- Each health check is its startupProbe, with at least five minutes to start, so the session starts once they are healthy, as `service_healthy` would.
- `hostAliases` map every service name and network alias to `127.0.0.1`.
- They suspend, resume and delete with the Sandbox, and the pod's CPU and memory limits are pod-level, so they count inside the session's budget.

**The subset:**
- image, or `build` (context, dockerfile, args, target), which afk builds into Zot by digest;
- command and entrypoint, environment, ports (their targets), the health check, network aliases, user and working_dir;
- read-only bind mounts of files inside the repo, mounted from the session's disk;
- named volumes and tmpfs, which become scratch emptyDirs.

A service using anything else (privileged, devices, a host path, a port another sidecar holds) is not run, and the key is named in the image's record. Third-party images are pinned to the digest their tag names at build time.

## mise

- Each session's mise is a folder of its own disk, mounted at `/opt/mise`. *Amended 23 Oct 2026 (AFK-1934):* it was a PVC per product, `mise-<slug>`, which every pod of the product mounted writable at the head of its `PATH`. So one session could run code in another's pod and read its credentials. The agent removes those claims.
- `PATH` is the mise shims, then the image's own `PATH`, then `/opt/afk/bin`. In a repo that pins a version (`.nvmrc`, `.tool-versions`, `mise.toml`), its version answers once `mise install` has run there. Anywhere nothing is pinned, the shim falls through to the image's own tool.
- Proved with Node 18 beside a client product's Node 24 in one pod. The install survived the pod being re-created.

## When it builds

- **After a landing:** afk's own repo builds the runner, and the default image, from the commit it landed. A product's toolchain repo builds its toolchain. Builds never hold the landing.
- **A sweep every 10 minutes** builds the same at main for afk and for each product with a toolchain repo. Toolchains are built whether or not their repo is on the lander, since a toolchain depends on its repo's files, not on how the repo lands.
- **A build is keyed by its inputs:**
  - for the runner, the afk commit;
  - for the rest, a hash of git's object ids for what the build reads: the `.devcontainer` directory, the Compose files, and each Dockerfile's COPY sources, as a client product's `keycloak-inputs.sh` reads them.

  The same inputs are never built twice. On the M5 a failed build is tried again an hour on. A hub's cell toolchains and its release train back off instead (AFK-2140, `src/lib/cells/build-failures.ts`): an hour after one failure, doubling with each failure in a row, to 24 hours. From the third failure, a `build_failures` alert wakes the ops manager ([Cells](../architecture/cells.md)).
- **Builds run one at a time.**
- **Only the real board builds**, or an instance started with `AFK_IMAGES=1`. It pushes with Zot's `push` sign-in from OpenBao (`delivery/build/zot-push`), or from the cluster's Secret on an instance with no OpenBao of its own.

The record is the `images` table: kind, product, repo and name, inputs, commit, repository, digest, state, and `detail` (the toolchain's spec, its facts and its services' images). It has no screen yet. `runnerImageFor(sha)` and `toolchainImageFor(product)` are what a pod is built from.

## Considered

- **A runner that requires a Debian-like product image:** it would make a product's image change for afk, which is what the runner exists to avoid.
- **Services as their own Deployments:** they would give AFK-639 a second lifecycle to suspend and delete.
- **The strict subset (image, env, ports, health):** it can't run a client product's Keycloak, which needs its build, its command and its realm file.
- **afk translating devcontainer.json itself:** it would drop Features and their lock file.
