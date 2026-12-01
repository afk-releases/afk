#!/bin/sh
# The CLI under a scratch HOME holding only its config, with nothing of this session's environment but the
# route to the model, and a dated arm's clock (driver.py): the pod's gateway supplies the credential, so the key the CLI is given is a placeholder.
umask 077
exec env -i PATH="/usr/local/bin:/usr/bin:/bin:/opt/afk/bin" HOME="${RHOME:?}" \
  ANTHROPIC_BASE_URL="$ANTHROPIC_BASE_URL" ANTHROPIC_API_KEY=placeholder-the-gateway-supplies-the-key \
  HTTPS_PROXY="${HTTPS_PROXY:-$https_proxy}" https_proxy="${https_proxy:-$HTTPS_PROXY}" NO_PROXY="$NO_PROXY" no_proxy="$no_proxy" \
  SSL_CERT_FILE="$SSL_CERT_FILE" NODE_EXTRA_CA_CERTS="$NODE_EXTRA_CA_CERTS" ENABLE_TOOL_SEARCH=true \
  DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
  RIG_WORLD="${RIG_WORLD:-}" RIG_ACTS="${RIG_ACTS:-}" RIG_HOME="$RHOME" AFK_SCRATCH="${RIG_WORLD:+$RIG_WORLD/scratch}" \
  RIG_STOP="${RIG_STOP:-first}" RIG_AGENTS="${RIG_AGENTS:-}" ${CLAUDE_CODE_SUBAGENT_MODEL:+CLAUDE_CODE_SUBAGENT_MODEL="$CLAUDE_CODE_SUBAGENT_MODEL"} \
  ${RR_CLOCK_OFFSET:+LD_PRELOAD="$RR_CLOCK_SO" RR_CLOCK_OFFSET="$RR_CLOCK_OFFSET"} \
  "${RR_CLAUDE:-/opt/afk/bin/claude}" "$@"
