<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "An installation's own cells, how it stands and known limits" (0b23f9d9-4277-417e-ae82-d8105e78cad6); change it there. -->

# An installation's own cells, how it stands and known limits

## An installation's own cells

Which cells an installation runs, their node pools, Zot addresses, cloud projects and spend, are that installation's own, and are recorded with it: Dev Squad's, among them until 29 Nov 2026 a cell on OVH Managed Kubernetes in a client's own cloud account, are in Dev Squad's AFK. What generalises from them stays here: a cell on a cluster afk doesn't run trusts the hub's identity provider through an audience of its own rather than the hub cluster's server app; no cell writes DNS, so the hub issues each cell's wildcard (`cells.wildcards` in the hub chart), and the agent fetches it from `/api/cells/agent/wildcard`, which answers only the asking cell's own. An entry names that cell by its id, or names only a domain (AFK-7716). For a domain-only entry, the hub hands the wildcard to the one joined cell whose record holds that domain, never by what a cell's hello reports, and to neither while two such cells are joined. The domain goes on a cell's record where its join token is minted: by an Admin at Settings › Cells › Add a cell, in its Wildcard domain field, or by `deploy/cell/install.sh` when it mints the token itself, from the cell directory's `CELL_WILDCARD_DOMAIN`. Either way is refused while a joined cell holds the domain. So a cell joined anew under a domain-only entry with its domain named, by either way, needs no edit to the chart, while one named by id still needs its new id; and a provider with no maintenance window has its cluster set never to update itself, so a patch is a landed bump and a delivery that rolls the nodes only while no session runs in the cell.

## Sessions as they stand (15 Oct 2026)

- The hub runs f374027 (`afk/hub:17d59ec7e8dc`). It names afk-cell 0.1.10 and its sessions' images, `afk/runner:17d59ec7e8dc` and `afk/default:17d59ec7e8dc`, both multi-arch in the hub's Zot.
- Both cells run 0.1.10 with the Sandbox fence. They were installed with `install.sh`, since their self-upgrade from 0.1.3 failed on the old values; afk-cell 0.1.11 reads a missing `sessions` as absent.
- `celldevsquad` is a D4ps_v6.
- Superseded by *Sessions as they stand (17 Oct 2026)*, below.

## Sessions as they stand (17 Oct 2026)

AFK-1034 proved sessions in Dev Squad's cell on the fixture board. The hub ran 2e5c7f0 (`afk/hub:a1a1c121e71f`), the cell ran afk-cell 0.1.22, and Claude went through the egress gateway on AFK-968's API key.
- **Five sessions ran there:** a readiness check, two product-manager and ops-manager conversations, and three scripted Dos. FIX-6 landed, rested, was suspended, and was resumed in the same Sandbox on the same disk. FIX-4's landing was refused by its check. Runners came up 20 to 34 s after dispatch.
- **Limits.** A Do's pod reports `availableParallelism()` 2 and `memory.max` 4831838208 (4.5 GiB).
- **Admission.** With one Do running, a second Do waited for room in the cell while conversations still started.
- **Quota lag.** A start straight after a suspend can meet `exceeded quota` while the old pod terminates. The Sandbox controller retries it, after 20 to 45 s.
- **Proving a token's refusal.** A session's own classifier refuses, as Credential Exploration, any command that reads its bearer from `/afk-secrets` and sends it. So a token's refusal on another session's routes is proved from a pod with no bearer, plus the hub's tests (`runner-link.test.ts`, `sign-in.test.ts`).
- **The fixture board's cell was left paused after the current turn** between proofs, until the cell retired on 11 Nov 2026 (AFK-4995), so nothing starts and no rest or parked Do's answer revives, as the cap of 0 held (a pause after running todos finish still revives them). A person pauses it on Settings › Cells; a session writes `paused_strength = 'turn'` and `paused_at` together through the Ops policy's fixture psql entry (951ec2fd), and both back to null to resume, never through `PATCH /api/cells`, which is a person's route. So nothing starts unwatched on the $20 key. It replaced the Do cap of 0 when the global cap retired (AFK-1188, [ADR 0087](../../adr/0087-room-for-dos-is-each-cells-the-m5-is-a-local-cell-a-cell-pauses-clients-share-it-by-weight.md)).

## As it stands (14 Oct 2026)

Both cells joined the AKS hub, which runs its fixture board. On that board, Personal is served by Dev Squad's cell, and *Other client*, the fixture client, by the fixture cell (it moved there from Dev Squad's cell).
- **Charts.** The cells run the chart the hub names in its values (`cells.chart`), and each reached its current version by upgrading itself.
- **Platform images.** The hub's Zot holds `afk/runner:689cdc740d75` and `afk/default:689cdc740d75`, each for arm64 and amd64.
- **Fixtures.** The fixture target registry for a delivery's copy was the installation's `cells/fixture/target.yaml`, in the fixture cell's namespace `fixture-target`. The hub's OpenBao held a proof secret for each fixture client, and the fixture client's sign-in for that registry (`cells.py --fixture`).
- **The fixture cell retired on 11 Nov 2026** (AFK-4995). Laurence forgot it on Settings › Cells, and `fixture-cell-fence` delivery 9f4d629e removed its releases, namespaces (`fixture-target` among them), fence objects and claims from afk-devsquad. Dev Squad's cell is the only cell in the hub's cluster.
- **At the cutover** (AFK-815), the real board and OpenBao are restored, the cells join again, and The Dev Squad Ltd, Personal and another client are assigned to Dev Squad's cell.

`deploy/cell/check.sh <cell directory> joined|pull|build|secret|fence|delivery-refused` proves a cell from outside. How it was first proved is AFK-811's closing record.

## Known limits

- **A copy in flight is lost if the hub restarts.** The hub keeps pending tasks (a delivery's copy) in its server's memory, as the Mac coordinator does. A restart mid-copy ends that delivery as failed, and it is delivered again, unless it is a helm target's that resumes at boot (AFK-1273, ADR 0064).
- **Blobs into the hub's Zot.** `zot-copy.py` goes through port-forwards that drop long streams, so it copies in 16 MB chunks, each resumed after a fresh forward. A 650 MB layer takes about ten minutes.
