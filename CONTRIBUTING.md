# Contributing

afk is a working reference implementation of an approach to autonomous
software delivery. It isn't a product with a community, so **outside
contributions aren't being sought for now.** Issues are welcome: a bug, a
question, or a place where the code and the approach part ways.

Security issues go through private reporting instead. See
[SECURITY.md](SECURITY.md).

## If a contribution is accepted later

It would come under the [Developer Certificate of Origin 1.1](https://developercertificate.org/),
and be licensed under Apache-2.0 like the rest of the repository. A person
certifies with a `Signed-off-by:` line. A contribution made by another afk
installation's agents carries the certification that the person the work was
for recorded when that installation's lander asked them. An agent never signs
off as a person.

## How changes land

afk is built by its own line. Every change lands through afk's lander and
goes straight onto `main`, with no pull request and no human review step.
The lander:

1. rebases the branch onto `main`;
2. runs the checks `main` declares in [`.afk/checks.yaml`](.afk/checks.yaml)
   (the type checks, the test suites and `reach`), each only where the
   change touches the paths it declares, so a change to prose like this
   file runs `reach` alone;
3. fast-forwards `main` only if every check passes.

Each commit is committed and signed by afk, names the todo it was done for,
and carries trailers for that todo, the session that made it and the person
the work is for.

### When a change is published

Landing isn't publishing. `main` lands on afk's own private git of record,
and this public repository receives it only through a delivery, once afk's
Security lead has passed what it carries. At its daily publication, the
Security lead publishes the newest version of `main` whose range since the
last publication a release review has passed; a range it fails holds
publication back until a fix passes. A publication is a fast-forward made by
afk's GitHub App, never a force push. Before it goes, the public guard reads
the whole tree at that commit and the message of every commit it carries.

This repository holds a mirror of `main`, not `main`'s own history. Its
first commit is one clean root holding the tree as it stood when afk was
first published; the history before then stays private. Every commit after
it mirrors one on `main`, with the same tree, message and author, and ends
with a `Published-from:` trailer naming the commit of the private record it
mirrors.

### What that does to a Scorecard

[OpenSSF Scorecard](https://scorecard.dev/) will score **Code-Review** and
**Branch-Protection** low. That's expected, not an oversight. No second person
approves a change, and `main` is guarded by afk's lander and its checks
rather than by a GitHub review rule. The control afk relies on is what
happens before anything is installed, which is the next section.

## How a release is pinned and checked

Nothing runs from a branch or a tag that can move.

- **A release is a commit on `main`.** An installation pins the afk commit it
  runs, and a delivery refuses a pin that isn't on `main`.
- **Images are installed by digest,** built from that commit. Helm charts are
  pinned by version and `sha256`.
- **An installation changes only by delivery.** Each delivery is judged
  against the Ops policy the installation's owner accepted, and is recorded
  with the commit it ran. Nothing reaches production without the owner's
  sign-off.
- **A release is signed, with an SBOM and provenance.** The release train
  signs each image and the cell chart by digest with a key in the hub's
  OpenBao that never leaves it. Each image carries an SPDX SBOM and SLSA
  provenance (Build L1) inside its own index, under that signature. The hub
  chart isn't packaged: it is installed from the pinned commit, so verify
  that commit instead. How to check a release before Install now is in
  [INSTALL.md](docs/INSTALL.md#5-checking-a-release-before-install-now).

Each cell checks afk's images at admission, once releases are signed: it
refuses one whose signature doesn't verify against the release key
([INSTALL.md](docs/INSTALL.md#5-checking-a-release-before-install-now)).
