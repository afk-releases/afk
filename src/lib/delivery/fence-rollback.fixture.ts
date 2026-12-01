/**
 * What deploy/cell/install.sh printed in diff mode when Helm refused a cell
 * fence's rollback (AFK-7419): delivery dc7381fb, devsquad-cell-fence at
 * afk-deploy 9ce382b under afk-cell 0.2.302, on 15 Nov 2026, its stdout and
 * then its stderr, as `run` joins them, with the digests cut short. The
 * lander's checks have no helm, so `fence-rollback.test.ts` holds Helm's line
 * to a real render wherever helm is installed, and reads this everywhere.
 */
export const REFUSED_RENDER = `### afk-guard afk-cell-devsquad
### afk-release afk-cell-fence afk-cell-devsquad /tmp/tmp.iGppBFuTTg/afk-cell-0.2.302.tgz 0.2.302

the live hub names afk/runner:f56384b0d8ac (sha256:588bb7c20f4b…), not this release's runner, and it is signed by this release's key
the release key from the hub's release.json: afk's release signatures are checked at admission unless the cell's releaseVerify is off
the fence and the cell at afk-cell 0.2.302, which the hub names (sha256:7cc1b5305584…)
Error: execution error at (afk-cell/templates/sessions-kube.yaml:406:23): sessionsKube.fencedEgress names no hosts for fenced namespace afk-restore-drill, so nothing would hold where its pods send

Use --debug flag to render out invalid YAML`;

/** Helm's line in it. */
export const REFUSED_LINE =
  "Error: execution error at (afk-cell/templates/sessions-kube.yaml:406:23): sessionsKube.fencedEgress names no hosts for fenced namespace afk-restore-drill, so nothing would hold where its pods send";

/** A cell's values shaped like 9ce382b's: a fenced namespace from before the chart required its egress hosts (AFK-6561). */
export const VALUES_BEFORE = `sessionsKube:
  enabled: true
  identities: [ops-manager]
  fenced:
    - { namespace: afk-restore-drill, identity: ops-manager }
`;

/** The same, once its egress hosts are named, as the chart now requires. */
export const VALUES_AFTER = `${VALUES_BEFORE}  fencedEgress:
    afk-restore-drill: { hosts: [backups.example.com] }
`;
