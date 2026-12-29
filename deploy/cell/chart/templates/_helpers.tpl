{{- define "afk-cell.name" -}}
{{- required "name is required" .Values.name -}}
{{- end -}}

{{- define "afk-cell.labels" -}}
app.kubernetes.io/part-of: afk-cell
app.kubernetes.io/managed-by: {{ .Release.Service }}
afk.dev-squad.com/cell: {{ include "afk-cell.name" . }}
{{- end -}}

{{/* The sessions' identities' objects (AFK-1933): the cluster's, not the cell's, so no cell label. */}}
{{- define "afk-cell.sessionsKubeLabels" -}}
app.kubernetes.io/part-of: afk-cell
app.kubernetes.io/managed-by: {{ .Release.Service }}
afk.dev-squad.com/sessions-kube: "true"
{{- end -}}

{{/* The one ClusterRole a client namespace's binding may name (the admission policy holds the agent to it). */}}
{{- define "afk-cell.clientRole" -}}
afk-cell-{{ include "afk-cell.name" . }}-client
{{- end -}}

{{/* What an environment's chart is installed as (AFK-814): namespaced rights, never quotas, policies or ingress of its own. */}}
{{- define "afk-cell.deployerRole" -}}
afk-cell-{{ include "afk-cell.name" . }}-deployer
{{- end -}}

{{/* What a virtual cluster's syncer reads of the host (AFK-814): read-only, cluster-wide. */}}
{{- define "afk-cell.vclusterRole" -}}
afk-cell-{{ include "afk-cell.name" . }}-vcluster
{{- end -}}

{{/* What the agent may write in a fenced virtual environment's namespace, where it binds it (AFK-15220): one CiliumNetworkPolicy by name, under network.webhookFromNode alone. */}}
{{- define "afk-cell.environmentApiRole" -}}
afk-cell-{{ include "afk-cell.name" . }}-environment-api
{{- end -}}

{{- define "afk-cell.agentName" -}}
afk-cell-{{ include "afk-cell.name" . }}-agent
{{- end -}}

{{- define "afk-cell.corednsImage" -}}
{{- (.Values.images | default dict).coredns | default "registry.k8s.io/coredns/coredns:v1.15.0@sha256:0a9d8c8ddf34347eb59aad9a8784f0710de88d6d112726d11d271f9bc6daca26" -}}
{{- end -}}

{{/*
A pool's toleration as the agent's placing webhook reads it (AFK-1290), as
JSON: on EKS (`cloud: aws`, AFK-2143) without `spot`, whose only meaning is
AKS's own Spot taint, which EKS doesn't set, as afk-cell.placePolicy reads it.
*/}}
{{- define "afk-cell.tolerationJson" -}}
{{- $t := .toleration -}}
{{- if and (kindIs "map" $t) (eq (.root.Values.cloud | default "azure") "aws") }}{{ $t = omit $t "spot" }}{{ end -}}
{{- $t | toJson -}}
{{- end -}}

{{- define "afk-cell.envoyImage" -}}
{{- .Values.images.envoy | default "docker.io/envoyproxy/envoy:v1.39.4@sha256:74bd4eb5629708d3fadca1a5e6b85d208f338d7bb54e06b69565905c5294cc01" -}}
{{- end -}}

{{/* The PriorityClass of the cell's own parts (AFK-2626), named for the cell since a cluster may hold several. */}}
{{- define "afk-cell.platformClass" -}}
afk-cell-{{ include "afk-cell.name" . }}-platform
{{- end -}}

