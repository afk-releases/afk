<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0059 Landing is a request to a lander per repo, which checks main's .afk/checks.yaml in containers" (fd53e762-d33e-4eec-880c-aad7fe4ba1be); change it there. -->

# 0059 Landing is a request to a lander per repo, which checks main's .afk/checks.yaml in containers

**Status:** accepted, AFK-648 (part P16 of AFK-634's plan), 10 Oct 2026. Shape settled with AFK-630 and afk's ops manager (AFK-697).

This page is the index. The text lives in the parts below, in `adr/0059/`, each short enough to read whole. Edit the part, not this page.

- [The decision](0059/the-decision.md): what was decided, the lander and its steps.
- [The DCO, a public repo's guard and the lander's own checks](0059/the-dco-a-public-repos-guard-and-the-landers-own-checks.md): the DCO certification (AFK-1042); a public repo's guard (AFK-1050); the lander's own checks (AFK-1146).
- [Failures, overlap and .afk/checks.yaml](0059/failures-overlap-and-afk-checks-yaml.md): a landing's first failure; a check that failed on the network; overlap; `.afk/checks.yaml`.
- [Which repos, the record, and between landings](0059/which-repos-the-record-and-between-landings.md): which repos; the record and restarts; stray writes, releases and docs/store between landings; pruning.
- [A repo that lands through pull requests on the client's GitHub](0059/a-repo-that-lands-through-pull-requests-on-the-clients-github.md): the pull-request mode (AFK-10411); its gates, its pull request, the watch, the merge and what counts as the landing's.
