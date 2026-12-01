<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The shape reading" (7ebad07b-7598-4fcc-825c-cc26eca78609); change it there. -->

# The shape reading

The shape reading (`src/lib/shape.ts`, AFK-2425) lists what a product declares it runs: what a view of its architecture has to account for. It writes nothing. The harness tool `read_shape` serves it to every job on its own product (the workspace grant). The lander and the architect call its functions directly.

## What it reads

**From each live repo, at a commit.** The tool reads main unless `at` names another commit. Only git's tree is read (`git ls-tree -r -l -z`, then one `git cat-file --batch` for the files it needs). So it works the same in a bare repo on afk's remote, in the lander's clone or in a session's, and asks nothing of the product beyond its own files.

| Kind | What counts | Key | Paths |
|---|---|---|---|
| `image` | a `Dockerfile` or `Containerfile` (also `Dockerfile.x` or `x.Dockerfile`), never a `.dockerignore` | `image:<repo>/<path>` | the file |
| `chart` | a `Chart.yaml`, with its name and version | `chart:<repo>/<dir>` | the chart's directory, `<dir>/` |
| `workload` | a Deployment, StatefulSet, DaemonSet, CronJob or Job in a plain YAML manifest | `workload:<repo>/<file>#<Kind>/<name>` | the file |
| `compose` | each service in a `compose.yml`, `docker-compose.yaml` or similar file | `compose:<repo>/<file>#<service>` | the file |

- **A chart stands for its whole directory.** Files under it are never read as manifests, since templates are Go-templated YAML. Nothing is rendered, so no helm is needed.
- **A manifest that looks like a workload but doesn't parse** is listed in the repo's `unread`, never guessed at. Other YAML that names no workload is ignored. YAML over 512 KiB is parsed only where a line names a workload's kind, so a lockfile that size is skipped unparsed and a large rendered manifest is read whole (AFK-8984).

**From afk's store, as it stands now.** The store keeps no history by commit, so these items are the same whatever the commit.

| Kind | Key | Notes |
|---|---|---|
| `run` | `run:<name>` | None now: since products stopped running on the host (AFK-2282), `storeShape` reads no runs, and the kind stays in `SHAPE_KINDS` with nothing under it. |
| `target` | `target:<name>` | With the repo it delivers (`targetRepo`) and its kind. |
| `chain` | `chain:<name>` | With its repo and steps. |
| `egress` | `egress:<host>:<port>` | With its mode. |
| `credential` | `credential:<VARIABLE>` | The product's and its client's, by variable name and the jobs it reaches. Never a value or a file path. |

Each item says where it was read from: `repo` or `store`.

## Comparing two readings

- **Keys are stable across readings.** Repo items are keyed by repo and path, so two workloads of the same name in different overlays never collide. A file that moves reads as one item removed and one added.
- **`compareShapes(before, after)`** returns the items added, removed and changed. An item counts as changed when it has the same key but a different name, detail or paths, such as a chart's new version.
- **`itemsTouching(shape, repo, paths)`** maps a change's paths onto the repo items they touch. A file matches its own item, and any file under a chart's directory matches the chart.
- **`read_shape` compares through `against`.** It reads the `against` commits as the before and the `at` commits as the after. A repo that `against` doesn't name is read at its `at` commit on both sides, so it shows no change. A branch's commit in `at` and main in `against` shows what the branch would change.

## Who uses it

- **The architect (AFK-2427)** checks its views both ways against it: every element's evidence is an item, and every item is drawn.
- **The lander's `shape` finding (AFK-2430)** reads one repo at a change's base and head with `readRepoShape`, in the lander's clone or, for a Verify, afk's bare repo, and only where `mayChangeShape` says the change touches an image file or YAML. It compares them with `compareShapes` (`src/lib/landing-shape.ts`, in [The DCO, a public repo's guard and the lander's own checks](../adr/0059/the-dco-a-public-repos-guard-and-the-landers-own-checks.md)).
- **The architect's splits and merges (AFK-2434)** read it for the parts each deployable has.

## Where it's proved

- `src/lib/shape.test.ts` covers each kind read from git, a comparison of two git commits, a reading of the store that names credentials by variable alone, and a comparison of a pushed branch with main through the tool.
- `src/lib/seed-tier.test.ts` checks that the fixture seed gives Fixture a chart (`charts/web`), an image, Compose services, workloads, a target, a chain and the egress entry `registry.fixture.test:443`.
