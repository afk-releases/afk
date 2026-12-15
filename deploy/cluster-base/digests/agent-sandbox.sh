# shellcheck shell=bash
# agent-sandbox's controller by digest beside its version (AFK-14146). Its
# release manifest names it by tag alone, so install.sh and images.sh both
# pass the manifest through sandbox_digest, which adds the digest to that one
# line and fails where the manifest names no image this pin is for, as after
# a version bump this file hasn't followed.
AGENT_SANDBOX_IMAGE=registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.13@sha256:28496b7eae1e878f19e66e268906da2b1d029701ef684ac3bd6514f124a3715d

sandbox_digest() {
  awk -v pinned="$AGENT_SANDBOX_IMAGE" '
    BEGIN { tagged = pinned; sub(/@sha256:[0-9a-f]+$/, "", tagged) }
    $1 == "image:" && $2 == tagged { sub(/[^ ]+$/, pinned); n++ }
    { print }
    END {
      if (n != 1) {
        printf "✗ agent-sandbox'\''s manifest names %d controller images as %s, not one: pin the digest of the version it names in digests/agent-sandbox.sh\n", n, tagged > "/dev/stderr"
        exit 1
      }
    }'
}
