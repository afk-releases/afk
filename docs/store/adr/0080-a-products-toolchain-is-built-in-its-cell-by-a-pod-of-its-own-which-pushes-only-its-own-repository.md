<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0080 A product's toolchain is built in its cell by a pod of its own, which pushes only its own repository" (84414c74-42e5-42da-8b71-aa37b9722bde); change it there. -->

# 0080 A product's toolchain is built in its cell by a pod of its own, which pushes only its own repository

*AFK-1070, 17 Oct 2026, settled with AFK-630. Part of epic AFK-805.*

**Context.** On the M5, AFK-641 built each product's toolchain image from the devcontainer.json of the repo it flags (`product_repos.toolchain`), with the devcontainers CLI against the cluster's BuildKit, so Features and the lock file applied ([ADR 0061](0061-a-sessions-pod-runs-its-products-toolchain-image-with-afks-runner-copied-in.md)). On a hub, every session ran on one default image named in the hub's values, with no Node, no product's pinned tools and no Compose services. A cell has BuildKit and Zot but no Docker daemon, and the hub runs no builds.

**Decision.**
- **The cell that serves a product's client builds its toolchain**, from main of its toolchain repo only. The hub hashes the inputs from afk's remote (the config's folder, its Compose files, what each Dockerfile copies) as AFK-641 does, keyed to the cell, and sends a `toolchain-build` task when no build has those inputs. Builds are triggered after a landing, by a ten-minute sweep, and when a Do is dispatched; the Do waits for a build that is under way.
- **The build runs as a pod of its own, never in the agent.** A devcontainer build parses the product's own files (Compose's `env_file` can read the pod's), and the agent holds the cell's identity and its fence role over every client. The pod runs `afk/builder`, a platform image holding docker's CLI with buildx and compose, the devcontainers CLI, and afk's `devcontainer.ts` and `probe.ts` (what it reads from the built image, AFK-1202). It runs in a fifth namespace purpose, `<cell>-<client>-builds`, so that the checks namespace, where unlanded code runs, keeps holding no Secret at all.
- **The build's one credential reaches only `products/<slug>/toolchain`.** Zot's sign-in is static and reaches every repository, so the build doesn't get it. It gets a token made for that build, in a Secret made for it and removed with it, which signs in to the agent's push forwarder on `:8084`. BuildKit pushes there, taking the sign-in from buildx's session. The forwarder passes `/v2/` and that repository's (and its services', one level below) manifests, blobs, uploads and tags to Zot, as the builder. It refuses:
  - the catalog, Zot's extensions, the referrers API and every other name;
  - anything encoded, any `..` or `//`, and a name that only starts with the prefix;
  - a cross-repository mount, which it strips so BuildKit uploads instead;
  - an upload `Location` that points anywhere other than the same name.
- **What the hub keeps** is an `images` row (`toolchain`, named `cell-<id>`) holding the digest, what afk reads from the devcontainer.json, the image's user and PATH, the services' images and the services' read-only files.
- **In a Do's pod**, Compose services run as native sidecars, as AFK-641's proof pod ran them. Each sidecar's memory (its `mem_limit`, else 768 MiB) is carved out of the Do's size, so admission still counts one number per job. Where the sidecars would leave the session under 2 GiB, the Do runs without them and says so. Their repo files come from a ConfigMap of the files as at the toolchain's commit, because sidecars start before the runner clones the repos. Conversations run on the product's toolchain too, with no sidecars; a warm pod keeps the default toolchain.
- **mise** installs each repo's pins into a folder of the session's own disk. *Amended 23 Oct 2026 (AFK-1934):* it was a per-product disk the product's pods shared (`mise-<slug>`), until AFK-1934 found that it let one session run code in another's pod.

**Consequences.**
- A client product's devcontainer.json (two Features, a Compose file outside `.devcontainer`, Keycloak built from the repo) builds in a cell exactly as on the M5. This was driven end to end through the builder image and the push forwarder against a registry and BuildKit on 17 Oct.
- A sidecar sees its files as at the toolchain's commit, not the Do's working copy. A Do that changes them restarts on a rebuilt toolchain once its change lands.
- The forwarder is a boundary between clients. Its rules are `pushForwardable` in `cell-agent/agent.mts`, and each refusal has a test.
- **Considered and refused:**
  - **Building in the agent** gives a product's files the cell's identity.
  - **The checks namespace** would put a Secret where unlanded code runs.
  - **Per-product Zot users** change Zot's config, and need a restart, for every product.
  - **Plain Dockerfiles only** would make a client product drop its Features.
