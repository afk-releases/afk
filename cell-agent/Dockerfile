# syntax=docker/dockerfile:1
#
# The cell agent (AFK-4677): its shipped files on the Node the afk-cell chart
# pins (`images.node`, held equal by a test), built by the release train from
# this directory alone and signed with the release key. The chart names it by
# digest, so none of the agent's source is in the chart or its release. Here,
# in a directory afk-cell's version counts, every change to it moves the
# chart. The pod runs `node /agent/agent.mts` as uid 1000 with a read-only root.
FROM docker.io/library/node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f
COPY agent.mts templates.mts gateway.mts release-verify.mts forwarder-admission.mts webhook-path.mts /agent/
USER 1000:1000
CMD ["node", "/agent/agent.mts"]
