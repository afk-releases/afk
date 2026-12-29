# shellcheck shell=bash
# The image the bundle's checks run or dry-run, by digest beside its version
# (AFK-15235): check.sh's agent-sandbox case runs it as a Sandbox's pod, and
# terraform-deliverer-check.sh sends it in each server dry-run. The digest is
# the index the tag named when it was pinned. Neither is an image the bundle
# runs, so images.sh leaves it out of cluster-base-images.ts.
CHECK_BUSYBOX_IMAGE=docker.io/library/busybox:1.37.0@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028
