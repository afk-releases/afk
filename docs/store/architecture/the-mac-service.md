<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "The Mac service" (5b429993-c64f-4525-ab3d-d1367829c5c7); change it there. -->

# The Mac service

Everything bound to a Mac runs behind afk's Mac service (AFK-646, P18 of AFK-634's plan): Xcode builds and tests, iOS simulators, the printers on a Mac's network (AFK-644, P20), signing, and the physical tills paired with a Mac (AFK-645, P19). A session never runs `xcodebuild` itself, never boots a simulator itself, never runs `lp` or opens a printer's socket itself, and never runs `devicectl` itself. No Mac keeps a signing identity ([ADR 0067](../adr/0067-no-mac-keeps-a-signing-identity-a-job-fetches-its-own-and-testflight-is-a-delivery.md)). It asks the service, which places the work on a Mac in the pool. Why it is shaped this way is [ADR 0058](../adr/0058-macs-join-a-service-that-afk-coordinates-and-a-session-leases-what-it-needs-from-it.md).

This page is the index. The text lives in the parts below, in `architecture/mac-service/`, each short enough to read whole. Edit the part, not this page.

- [The parts, joining a Mac, the protocol and placement](mac-service/the-parts-joining-a-mac-the-protocol-and-placement.md): the parts; joining a Mac; the protocol; roles; placement and slots.
- [Builds and tests](mac-service/builds-and-tests.md): `mac_build` and `mac_test`, a lander check's services, and what a build keeps.
- [Simulator leases](mac-service/simulator-leases.md): leasing, driving and recording a simulator.
- [A dedicated host, and leases as one-shot users](mac-service/a-dedicated-host-and-leases-as-one-shot-users.md): a Mac given over to the service, builds as a build user, and a lease run as a user of its own.
- [Printers, tills and signing](mac-service/printers-tills-and-signing.md): printers and tills on a Mac's network; signing; till leases.
- [Paths, scratch servers, proving scripts and the disk budget](mac-service/paths-scratch-servers-proving-scripts-and-the-disk-budget.md): where things are on a Mac; running one against a scratch server; proving a product's scripts through the service; the disk budget; limits.
