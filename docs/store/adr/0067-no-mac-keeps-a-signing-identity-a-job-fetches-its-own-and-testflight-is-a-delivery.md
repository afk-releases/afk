<!-- Copied by afk's lander from afk's document store. Do not edit: the canonical copy is the store's "0067 No Mac keeps a signing identity: a job fetches its own, and TestFlight is a delivery" (ece28526-e47d-45ac-8f5e-30b64ae7005d); change it there. -->

# 0067 No Mac keeps a signing identity: a job fetches its own, and TestFlight is a delivery

Status: accepted, 2026-10-13 (AFK-645, part P19 of AFK-634's plan, settled with AFK-630 at grilling). Builds on [0058](0058-macs-join-a-service-that-afk-coordinates-and-a-session-leases-what-it-needs-from-it.md) (the Mac service), [0060](0060-openbao-holds-afks-secrets-by-kind-and-a-session-signs-in-as-itself.md) (OpenBao's kinds of secret) and [0064](0064-a-delivered-environment-changes-only-through-a-delivery-judged-in-code-by-the-ops-policys-deliver-lines.md) (deliveries).

## Context

Before this, a Mac signed with whatever its login keychain held. The M5 kept an Apple Development identity made there for the spare iPhone's Tap to Pay build, and a client product's TestFlight uploads ran in GitHub Actions with the team's distribution certificate and the Admin team key, both GitHub secrets. Any session on the M5 could sign with the resident identity, a second Mac could not sign at all, and the upload sat on the delivered side doing workshop work.

## Decision

**No Mac keeps a signing identity.** A job that signs names *where* its identity is, never the identity. Once the job is running, its Mac's agent fetches the material once (`POST /api/macs/agent/signing`, refused to any other Mac, before the job runs, after it ends, and a second time), imports it into a keychain of the job's own in `$AFK_HOME/mac/signing/<job>/`, puts that keychain on the user's search list for the job (xcodebuild finds identities only there), installs the profiles, and takes all of it away before the job reports how it ended. An agent that starts finds and removes anything a crash left. Every secret goes through files in a mode-700 directory and `security -i` on a pipe, never on a command line.

**Two homes, by what the signing is for:**
- **Development signing is a working credential** of the product, for the job that builds (`DEV_SIGNING`, say, for `do`), named by `mac_build`'s `signing`. A till build is workshop work, and a development identity installs only on registered devices. afk's server reads it as a session of that job would.
- **Distribution signing and App Store Connect's key are delivery secrets** (`delivery/<scope>/clients/<client>/<name>`), named by an `app-store` delivery target and read only by afk's delivery code for that delivery's own archive job.

**An identity's key is born in the store.** The ops manager's `signing_identity` tool generates the key on afk's server and hands back only a CSR. The ops manager has Apple issue a certificate on it through App Store Connect's API, makes its profiles, and `attach`es both, which are checked against the key. `store_delivery_secret` copies one of the ops manager's own working credentials (the App Store Connect key) into a delivery secret. No value passes through a session. afk's server writes `delivery/<scope>/clients/*` for these tools (`deploy/hub/openbao/board.py`); a session or a check never reads it.

**TestFlight is a delivery** (an `app-store` target, ADR 0064's four phases). Evaluate reads App Store Connect for the app's highest build number; the change set is one line, that build to the next, of the version's commit. Execute archives the version on the Mac service at that number, signed with the target's distribution identity, exports it for App Store Connect, and uploads it with the target's key, or with `upload: false` only validates it (`altool --validate-app`) and uploads nothing. Verify reads App Store Connect until it has processed the build (VALID), since an upload's exit code is not its effect.

**A physical till is leased** as a printer is (AFK-644): one session at a time, placed on the Mac it is paired with. Through the lease a session installs a signed device build, launches and terminates apps with `devicectl`, and sees the screen as a still that refreshes, taken with pymobiledevice3's userspace tunnel (no root), pinned per Mac. Taps are a person's at the till.

## Considered and declined

- **Development signing as a delivery secret.** It would make a till build look like a delivery, blurring the frame's line between building and delivering.
- **Exporting the team's distribution certificate for afk.** One identity shared by CI, the client's iOS app and afk can only be revoked for all three at once; afk's zone gets one of its own.
- **The user writing each delivery secret with a bao command.** Every rotation would be the user's; the tools keep it a machine act.
- **Xcode's cloud-managed signing.** It needs an Admin or Account Holder key, which is kept out of afk's zone.
- **An XCUITest runner for till screenshots.** All Apple, but a signed test bundle per product, holding the device's test session.

## Limits

- The user's keychain search list is one list for the Mac's user: a signing job's keychain is on it for that job, and the agent changes it one job at a time.
- Where the material holds one profile, the archive signs with it whatever the project names; with several, the project's own profile names must match them.
- A locked till refuses a launch, and an asleep one shows black: someone at it unlocks it.
- pymobiledevice3 reaches into Apple's private services, so an iOS update may break the still before Apple's own tools offer one.
