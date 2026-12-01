{{/*
The hub chart's fence helpers (AFK-6918): what the listed door.yaml and
network-policy.yaml decide through, the door's load balancer, its access log
and its port, and the API server egress; whether the listed
server-rbac.yaml grants the export's Role (AFK-10812); and the cell
wildcards' Secret names it grants afk-hub-cells get on (AFK-10976). .afk/guardrails.yaml
lists this file, so a change here waits for the Security lead as a listed
template's does; _helpers.tpl keeps the rest. src/lib/guardrails/helm-includes.test.ts
fails a listed template's include of a helper defined anywhere else, unless
helm-includes.baseline.json says why it decides nothing.
*/}}

{{/* "true" where the hub runs on EKS (AFK-2143), empty on AKS; any other cloud fails. */}}
{{- define "afk-hub.aws" -}}
{{- $cloud := .Values.cloud | default "azure" -}}
{{- if not (has $cloud (list "azure" "aws")) }}{{ fail "cloud is azure or aws" }}{{ end -}}
{{- if eq $cloud "aws" }}true{{ end -}}
{{- end -}}

{{/*
On EKS, an egress rule for aws.apiServerCidrs on 443 (AFK-6718): the kubernetes
Service's address, which a pod dials the API server at and which sits outside
the VPC's range. Nothing where the list is empty.
*/}}
{{- define "afk-hub.apiServerEgress" -}}
{{- with .Values.aws.apiServerCidrs }}
    - to:
        {{- range . }}
        - ipBlock: { cidr: {{ . | quote }} }
        {{- end }}
      ports:
        - { port: 443, protocol: TCP }
{{- end }}
{{- end -}}

{{/*
The door's EnvoyProxy spec (AFK-2143): the installation's own where it gives
one; on EKS otherwise an NLB, made by the AWS Load Balancer Controller (the
cluster-base bundle installs it), sending to the proxy's pods by IP, so TLS
and the machines listener's client certificates pass through it untouched.
It is internet-facing unless door.internal (AFK-2148): then it is internal,
open to aws.vpcCidr alone, with cross-zone on, so an endpoint service's
interface endpoint in any zone reaches the proxy's pods, and the security
group left to PrivateLink, whose endpoint service names who may connect.
Empty: Envoy Gateway's own defaults.
*/}}
{{- define "afk-hub.doorProxy" -}}
{{- $proxy := deepCopy ((.Values.door | default dict).envoyProxy | default dict) -}}
{{- if and (not $proxy) (include "afk-hub.aws" .) -}}
{{- $annotations := dict "service.beta.kubernetes.io/aws-load-balancer-scheme" "internet-facing" "service.beta.kubernetes.io/aws-load-balancer-nlb-target-type" "ip" -}}
{{- if (.Values.door | default dict).internal -}}
{{- $_ := set $annotations "service.beta.kubernetes.io/aws-load-balancer-scheme" "internal" -}}
{{- $_ := set $annotations "service.beta.kubernetes.io/load-balancer-source-ranges" (required "aws.vpcCidr is required for an internal door" .Values.aws.vpcCidr) -}}
{{- $_ := set $annotations "service.beta.kubernetes.io/aws-load-balancer-attributes" "load_balancing.cross_zone.enabled=true" -}}
{{- $_ := set $annotations "service.beta.kubernetes.io/aws-load-balancer-inbound-sg-rules-on-private-link-traffic" "off" -}}
{{- end -}}
{{- $service := dict "type" "LoadBalancer" "loadBalancerClass" "service.k8s.aws/nlb" "annotations" $annotations -}}
{{- $proxy = dict "provider" (dict "type" "Kubernetes" "kubernetes" (dict "envoyService" $service)) -}}
{{- end -}}
{{- /* The door's proxy among the hub's own parts (AFK-6631), so no session or cell part preempts it. */ -}}
{{- $pod := dict "priorityClassName" "afk-platform" -}}
{{- $_ := merge $proxy (dict "provider" (dict "type" "Kubernetes" "kubernetes" (dict "envoyDeployment" (dict "pod" $pod)))) -}}
{{- /* More than one proxy, and a budget that keeps one up through a drain (AFK-5764); an installation's own replicas stand, since merge keeps what $proxy holds. */ -}}
{{- $replicas := int ((.Values.door | default dict).replicas | default 1) -}}
{{- if gt $replicas 1 -}}
{{- $_ := merge $proxy (dict "provider" (dict "type" "Kubernetes" "kubernetes" (dict "envoyDeployment" (dict "replicas" $replicas) "envoyPDB" (dict "minAvailable" 1)))) -}}
{{- end -}}
{{- $_ := set $proxy "telemetry" (include "afk-hub.doorTelemetry" . | fromYaml) -}}
{{ toYaml $proxy }}
{{- end -}}

{{/*
The door's access log (AFK-4641): every request's entry to afk's server, on
its door-log port (src/lib/door-log.ts), through Envoy Gateway's
OpenTelemetry sink, with the format fixed here to seven fields: the method,
the path the person asked for without its query string, the status, the
duration, the user agent, and why the door answered as it did (AFK-5335):
Envoy's response flags (UF, UH, UT…) and its response code details
(via_upstream where the server answered). Never a query string, another
header, a cookie, a body or an address. The sink adds the door pod's own name and namespace
itself, and Envoy's four labels are set to a constant. The pod's own log
keeps Envoy Gateway's default entry on stdout, as before.
*/}}
{{- define "afk-hub.doorTelemetry" -}}
accessLog:
  settings:
    - format:
        type: JSON
        json:
          method: "%REQ(:METHOD)%"
          path: "%REQ_WITHOUT_QUERY(X-ENVOY-ORIGINAL-PATH?:PATH)%"
          status: "%RESPONSE_CODE%"
          duration: "%DURATION%"
          user_agent: "%REQ(USER-AGENT)%"
          flags: "%RESPONSE_FLAGS%"
          details: "%RESPONSE_CODE_DETAILS%"
      sinks:
        - type: OpenTelemetry
          openTelemetry:
            backendRefs:
              - { name: afk-hub, namespace: {{ .Release.Namespace }}, port: {{ include "afk-hub.doorLogPort" . }} }
            resourceAttributes: { log_name: door, zone_name: door, cluster_name: door, node_name: door }
    - sinks:
        - type: File
          file: { path: /dev/stdout }
{{- end -}}

{{/*
How the door tries afk's server (AFK-5335), on every route to it: a connect
past 1 s fails, rather than Envoy's default 10 s, an idle connection closes
at 60 s, before any server's keep-alive closes it under a request (AFK-5409,
src/lib/door-idle.ts, DOOR_IDLE_MS), and a request that never
reached a server (a connect that failed or timed out, a connection reset
before the request went, a stream refused) is tried again, safe for a POST,
since no server saw it. Four retries backing off from 250 ms to 1 s span
the handover's 5 s (HANDOVER_MS), so a request sent while the leader slice
still names a leader that has gone lands on the next one once it publishes.
Envoy runs only so many retries at once on a cluster, and a handover meets
30 to 60 posts at once. A BackendTrafficPolicy on a route's section takes
precedence over its route's and never merges with it, so each one on a
route to the server carries this too. src/lib/leader-slice.ts, DOOR_RETRY.
*/}}
{{- define "afk-hub.toServer" -}}
timeout:
  tcp: { connectTimeout: 1s }
  http: { connectionIdleTimeout: 60s }
retry:
  numRetries: 4
  retryOn:
    triggers: [connect-failure, reset-before-request, refused-stream]
  perRetry:
    backOff: { baseInterval: 250ms, maxInterval: 1s }
circuitBreaker:
  maxParallelRetries: 1024
{{- end -}}

{{/* The server's door-log port (src/lib/door-log.ts, DOOR_LOG_PORT): no HTTPRoute serves it. */}}
{{- define "afk-hub.doorLogPort" -}}2356{{- end -}}

{{/*
A container's privileges: no escalation and no capability. Here since Zot's
gate (zot.yaml, AFK-8361), which decides who may write to Zot, runs under it.
*/}}
{{- define "afk-hub.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities: { drop: [ALL] }
{{- end -}}

{{/*
Whether the export runs on a schedule (AFK-10245): export.schedule, with
both public halves, as templates/export.yaml renders it. Empty otherwise.
server-rbac.yaml grants afk's server its Role where it does (AFK-10812).
*/}}
{{- define "afk-hub.exportScheduled" -}}
{{- $e := .Values.export | default dict }}
{{- if and $e.schedule $e.archiveKey $e.signingKey }}1{{ end }}
{{- end -}}

{{/*
A cell's wildcard Certificate and Secret (AFK-813): cell-wildcard-<cellId>,
or cell-wildcard-<domain, dots as dashes> where the entry names only a
domain (AFK-7716), as cellWildcard in cells/coordinator.ts reads it.
*/}}
{{- define "afk-hub.cellWildcard" -}}
cell-wildcard-{{ if .cellId }}{{ .cellId }}{{ else }}{{ required "cells.wildcards: each entry names a domain" .domain | replace "." "-" }}{{ end }}
{{- end }}
