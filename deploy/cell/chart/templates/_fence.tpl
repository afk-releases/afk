{{/*
The cell chart's fence helpers (AFK-6918): what the listed templates decide
through, where pods run, what they may do, what the gateway and resolver let
out, and what the cell verifies. .afk/guardrails.yaml lists this file, so a
change here waits for the Security lead as a listed template's does;
_helpers.tpl keeps names, labels and sizes. src/lib/guardrails/helm-includes.test.ts
fails a listed template's include of a helper defined anywhere else, unless
helm-includes.baseline.json says why it decides nothing.
*/}}

{{/*
"true" where the cell's sessions and checks share one pool (AFK-5532): where
`checks.pool` names the taint `pool` does. Its
fence then makes the check class and lets a checks namespace name it
(`afk-cell.checkClass`), and holds every pod's tolerations to the pools its
kind is placed on. Empty anywhere else, which renders as before.
*/}}
{{- define "afk-cell.sharedPool" -}}
{{- $c := (.Values.checks | default dict).pool -}}
{{- $t := .Values.pool.toleration -}}
{{- if and $c $t (eq (toString $c.key) (toString $t.key)) (eq (toString $c.value) (toString $t.value)) -}}
true
{{- end -}}
{{- end -}}

{{/*
"true" where the cell's sessions have a fixed room (AFK-14623): `sessions.memory`
with a `sessions.reserve` above nothing, and no `pool.node`, so its pool adds
no node, as the local sample's one node and a VM's. The agent reads it the
same way (`fixedRoom` in cell-agent/templates.mts). Empty anywhere else.
*/}}
{{- define "afk-cell.fixedRoom" -}}
{{- $s := .Values.sessions | default dict -}}
{{- $node := (.Values.pool | default dict).node | default dict -}}
{{- if and $s.memory (not $node.memory) $s.reserve (not (regexMatch "^[0.]*[A-Za-z]*$" (toString $s.reserve))) -}}true{{- end -}}
{{- end -}}

{{/*
"true" where the fence makes the check class, which ranks as a landing but
evicts nobody, and lets a checks namespace name it: on a pool the cell's
sessions and checks share (AFK-5532), and on a cell whose sessions have a
fixed room (AFK-14623), where a lander's check waits for a Do to free room
rather than evict one. Empty anywhere else, which renders as before.
*/}}
{{- define "afk-cell.checkClass" -}}
{{- if or (include "afk-cell.sharedPool" .) (include "afk-cell.fixedRoom" .) -}}true{{- end -}}
{{- end -}}

{{/*
"true" where the fence makes the fixed-room check class, which ranks above a
conversation but evicts nobody, and lets a checks namespace name it
(AFK-14862): on a cell whose sessions have a fixed room and whose pool they
share with no checks pool, so a lander's check on the cell's own pool beside
its Dos is never preempted by a conversation. The agent reads the same
(`fixedCheckRoom` in cell-agent/templates.mts). Empty anywhere else.
*/}}
{{- define "afk-cell.fixedCheckClass" -}}
{{- if and (include "afk-cell.fixedRoom" .) (not (include "afk-cell.sharedPool" .)) -}}true{{- end -}}
{{- end -}}

{{/* A label of the namespace a session identity's request targets (AFK-1933), as CEL: the namespace it is in, or the one it changes. */}}
{{- define "afk-cell.sessionsKubeNsLabel" -}}
namespaceObject != null && has(namespaceObject.metadata.labels) && "{{ . }}" in namespaceObject.metadata.labels
? namespaceObject.metadata.labels["{{ . }}"] :
(variables.isNamespace && oldObject != null && has(oldObject.metadata.labels) && "{{ . }}" in oldObject.metadata.labels
? oldObject.metadata.labels["{{ . }}"] : "")
{{- end -}}

{{- define "afk-cell.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities: { drop: [ALL] }
{{- end -}}

{{/*
Where a BuildKit runs, and binfmt beside it (AFK-4299): `buildkit.pool`'s
nodes where the cell names one, by its taint's key and value, with AKS's
Spot taint tolerated where `spot` (never on EKS, whose Spot nodes carry no
taint); else the cell's own pool, as every other part of the cell.
*/}}
{{- define "afk-cell.buildkitScheduling" -}}
{{- with (.Values.buildkit | default dict).pool }}
nodeSelector:
  {{ .key }}: {{ .value | quote }}
tolerations:
  - { key: {{ .key | quote }}, operator: Equal, value: {{ .value | quote }}, effect: NoSchedule }
  {{- if and .spot (ne ($.Values.cloud | default "azure") "aws") }}
  - { key: kubernetes.azure.com/scalesetpriority, operator: Equal, value: spot, effect: NoSchedule }
  {{- end }}
{{- else }}
{{- include "afk-cell.poolScheduling" . }}
{{- end }}
{{- end -}}

{{- define "afk-cell.poolScheduling" -}}
{{- with .Values.pool.nodeSelector }}
nodeSelector: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.pool.toleration }}
tolerations:
  - { key: {{ .key | quote }}, operator: Equal, value: {{ .value | quote }}, effect: NoSchedule }
{{- end }}
{{- end -}}

{{/*
The public registries the cell's Zot mirrors under mirror/<registry>/ for the
lander's checks (AFK-812), each to its upstream: `{ url, prefix,
credentialHelper }`. The defaults here are always mirrored, under whatever
values.yaml names: the agent's self-upgrade reuses a release's old values,
so a registry added to the defaults (registry.k8s.io, AFK-1196;
public.ecr.aws, AFK-3005) reaches a cell only from here. A value names a
registry's URL alone, or (AFK-2149) an upstream that caches it, such as the
installation's own ECR pull-through cache, with the repository prefix it
keeps that registry under and Zot's credential helper (`ecr`) to sign in
with; and an empty one mirrors that registry not at all, as an AWS cell
names MCR, which no cache of its serves.
*/}}
{{- define "afk-cell.mirrorMap" -}}
{{- $default := dict "docker.io" "https://registry-1.docker.io" "ghcr.io" "https://ghcr.io" "mcr.microsoft.com" "https://mcr.microsoft.com" "public.ecr.aws" "https://public.ecr.aws" "quay.io" "https://quay.io" "registry.k8s.io" "https://registry.k8s.io" -}}
{{- range $registry, $m := (.Values.zot.mirrors | default dict) -}}{{- $_ := set $default $registry $m -}}{{- end -}}
{{- $out := dict -}}
{{- range $registry, $m := $default -}}
{{- if kindIs "map" $m -}}
{{- if $m.url -}}{{- $_ := set $out $registry (pick $m "url" "prefix" "credentialHelper") -}}{{- end -}}
{{- else if $m -}}
{{- $_ := set $out $registry (dict "url" $m) -}}
{{- end -}}
{{- end -}}
{{- toJson $out -}}
{{- end -}}

{{/*
Whether an image, the CEL expression given, is open to every pod, so a client's
pod may start it from a node's cache (AFK-6331): `pullsAlways` in
cell-agent/templates.mts says the same for the placing webhook. Compared in
lower case with :443 taken off its host. Open: under afk/, mirror/ or
release/ on the cell's Zot (`variables.open`); on a registry Zot mirrors
(`variables.mirrors`); or a bare Docker Hub name, which is never an image ID.
*/}}
{{- define "afk-cell.openImage" -}}
[{{ . }}.lowerAscii().replace(":443/", "/")].all(r, variables.open.exists(p, r.startsWith(p)) || (r.split("@")[0].contains("/") ? [r.split("/")[0]].all(f, (f.contains(".") || f.contains(":") || f == "localhost") ? f in variables.mirrors : "docker.io" in variables.mirrors) : ("docker.io" in variables.mirrors && [r.split("@")[0].split(":")[0]].all(n, n != "sha256" && !n.matches("^[0-9a-f]{12,}$")))))
{{- end -}}

{{- define "afk-cell.mirrors" -}}
{{- toJson (keys (include "afk-cell.mirrorMap" . | fromJson) | sortAlpha) -}}
{{- end -}}

{{/*
The release key where the cell verifies afk's release signatures (AFK-3764),
empty where it doesn't. `releaseVerify.mode` is `auto` (the default: on
wherever install.sh found a key in the hub's release.json, so never while
afk's releases are unsigned), `on` (refused without a key) or `off`. Read
through here, since the agent's self-upgrade reuses a release's old values,
which may name none.
*/}}
{{- define "afk-cell.releaseKey" -}}
{{- $verify := .Values.releaseVerify | default dict -}}
{{- $mode := toString (dig "mode" "auto" $verify) -}}
{{- $key := trim (toString (dig "key" "" $verify)) -}}
{{- if not (has $mode (list "auto" "on" "off")) -}}{{- fail (printf "releaseVerify.mode is %q: auto, on or off" $mode) -}}{{- end -}}
{{- if and (eq $mode "on") (not $key) -}}{{- fail "releaseVerify.mode is on, but there is no release key: afk's releases aren't signed yet, or install.sh found no key in the hub's release.json" -}}{{- end -}}
{{- if and $key (not (hasPrefix "-----BEGIN PUBLIC KEY-----" $key)) -}}{{- fail "releaseVerify.key is not a PEM public key" -}}{{- end -}}
{{- if ne $mode "off" -}}{{ $key }}{{- end -}}
{{- end -}}

{{/*
Whether the fence renders its webhooks' certificate: where it places pods,
and has them pull what isn't open to all (AFK-6331), by webhook (AFK-1290),
or verifies afk's release signatures (AFK-3764).
*/}}
{{- define "afk-cell.webhooks" -}}
{{- if or (not .Values.pool.placeByPolicy) (include "afk-cell.releaseKey" .) -}}true{{- end -}}
{{- end -}}

{{/*
Whether the cell runs its sessions' egress gateway (AFK-1000): wherever it
runs sessions, unless `gateway.enabled` is false. Read through here, since
the agent's self-upgrade reuses a release's old values, which name none.
*/}}
{{- define "afk-cell.gateway" -}}
{{- $gw := .Values.gateway | default dict -}}
{{- if and (eq (include "afk-cell.sessions" .) "true") (ne (toString (dig "enabled" true $gw)) "false") -}}true{{- end -}}
{{- end -}}

{{/*
Whether the cell runs sessions: `sessions.memory` names their budget, or
`pool.node.memory` sizes the pool's nodes the hub admits them onto (AFK-1292).
*/}}
{{- define "afk-cell.sessions" -}}
{{- $node := (.Values.pool | default dict).node | default dict -}}
{{- if and .Values.sessions (or .Values.sessions.memory $node.memory) -}}true{{- end -}}
{{- end -}}

{{/*
The sessions' resolver's Corefile (AFK-1065, dns.yaml). Its only upstream is
the cluster's DNS, for the one zone it is authoritative for; reverse lookups,
the search path's expansions and every outside name end here with NXDOMAIN.
`log` is each query, answered or not: the record a check reads.

Where the cell serves environments, a second port (`afk-cell.envDnsPort`,
Service `afk-dns-environments`) answers Dos' own environments (AFK-1622):
the same, and the cell's environments domain besides, so an environment
still reaches its own URL. A lookup under that domain reaches only the
zone's own servers, which the cell's owner runs. The sessions' port is
left as it was.
*/}}
{{- define "afk-cell.corefile" -}}
svc.cluster.local:5353 {
  errors
  log
  forward . /etc/resolv.conf
  cache 30
}
.:5353 {
  errors
  log
  health :8080
  ready :8181
  template ANY ANY {
    rcode NXDOMAIN
  }
}
{{- with (.Values.environments | default dict).domain }}
svc.cluster.local:5354 {{ . }}:5354 {
  errors
  log
  forward . /etc/resolv.conf
  cache 30
}
.:5354 {
  errors
  log
  template ANY ANY {
    rcode NXDOMAIN
  }
}
{{- end }}
{{- end -}}

{{/* The port the resolver answers Dos' environments on (AFK-1622), behind Service `afk-dns-environments`. */}}
{{- define "afk-cell.envDnsPort" -}}5354{{- end -}}

{{/*
A policy placing every pod in the cell's clients' namespaces on a pool, by
its NoSchedule taint's toleration and its label (AFK-814): `environments`
"excluded" leaves out environments' namespaces, which have a pool of their
own; "only" takes them alone (AFK-1210). A toleration with `spot: true` is a
Spot pool's on AKS, whose nodes carry AKS's own Spot taint as well; on EKS
(`cloud: aws`, AFK-2143) Spot nodes carry no taint, so it adds nothing.
`nodeSelector`, where given, is the labels the pool selects (the steady
pool's, AFK-1290); else its taint's key and value. A pod that already
tolerates any of `placed` (the keys of every pool of the cell's) was placed
by whoever made it, and is left alone: a warm pod on the steady pool.
*/}}
{{- define "afk-cell.placePolicy" -}}
{{- $ := .root -}}
{{- $t := .toleration -}}
{{- $selector := .nodeSelector | default (dict $t.key $t.value) -}}
{{- $placed := .placed | default (list $t.key) -}}
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicy
metadata:
  name: afk-cell-{{ include "afk-cell.name" $ }}-{{ .name }}
  labels: {{- include "afk-cell.labels" $ | nindent 4 }}
spec:
  failurePolicy: Fail
  reinvocationPolicy: IfNeeded
  matchConstraints:
    namespaceSelector:
      matchExpressions:
        - { key: afk.dev-squad.com/cell, operator: In, values: [{{ include "afk-cell.name" $ | quote }}] }
        - { key: afk.dev-squad.com/client, operator: Exists }
        {{- if eq .environments "excluded" }}
        - { key: afk.dev-squad.com/purpose, operator: NotIn, values: [environment] }
        {{- else if eq .environments "only" }}
        - { key: afk.dev-squad.com/purpose, operator: In, values: [environment] }
        {{- end }}
    resourceRules:
      - apiGroups: [""]
        apiVersions: [v1]
        resources: [pods]
        operations: [CREATE]
  matchConditions:
    - name: not-yet-placed
      expression: >-
        !(has(object.spec.tolerations) && object.spec.tolerations.exists(t, has(t.key) && t.key in {{ $placed | uniq | toJson }}))
  {{- with .checksKey }}
  # A check's pod on the check pods' own pool (AFK-4739), which the agent
  # placed there, in a checks namespace alone: anywhere else, a pod
  # tolerating that pool is placed as any other. A variable, since the API
  # binds namespaceObject for variables and mutations but never for
  # matchConditions.
  variables:
    - name: onChecksPool
      expression: >-
        namespaceObject != null && has(namespaceObject.metadata.labels) && namespaceObject.metadata.labels[?"afk.dev-squad.com/purpose"].orValue("") == "checks"
        && has(object.spec.tolerations) && object.spec.tolerations.exists(t, has(t.key) && t.key == {{ . | quote }})
  {{- end }}
  mutations:
    - patchType: JSONPatch
      jsonPatch:
        expression: >-
          {{ if .checksKey }}variables.onChecksPool ? [] : ({{ end }}[
            has(object.spec.tolerations)
              ? JSONPatch{op: "add", path: "/spec/tolerations/-", value: Object.spec.tolerations{key: {{ $t.key | quote }}, operator: "Equal", value: {{ $t.value | quote }}, effect: "NoSchedule"}}
              : JSONPatch{op: "add", path: "/spec/tolerations", value: [Object.spec.tolerations{key: {{ $t.key | quote }}, operator: "Equal", value: {{ $t.value | quote }}, effect: "NoSchedule"}]}
            {{- if and $t.spot (ne ($.Values.cloud | default "azure") "aws") }},
            JSONPatch{op: "add", path: "/spec/tolerations/-", value: Object.spec.tolerations{key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule"}}
            {{- end }}
          ] + (has(object.spec.nodeSelector)
            ? [
              {{- $first := true }}
              {{- range $k, $v := $selector }}{{ if not $first }},{{ end }}{{ $first = false }}
                JSONPatch{op: "add", path: "/spec/nodeSelector/" + jsonpatch.escapeKey({{ $k | quote }}), value: {{ $v | quote }}}
              {{- end }}
              ]
            : [JSONPatch{op: "add", path: "/spec/nodeSelector", value: {
              {{- $first := true }}
              {{- range $k, $v := $selector }}{{ if not $first }},{{ end }}{{ $first = false }} {{ $k | quote }}: {{ $v | quote }}{{ end }} }}]){{ if .checksKey }}){{ end }}
---
apiVersion: admissionregistration.k8s.io/v1
kind: MutatingAdmissionPolicyBinding
metadata:
  name: afk-cell-{{ include "afk-cell.name" $ }}-{{ .name }}
  labels: {{- include "afk-cell.labels" $ | nindent 4 }}
spec:
  policyName: afk-cell-{{ include "afk-cell.name" $ }}-{{ .name }}
{{- end -}}

{{/*
The installation's own proxy (AFK-2633): `upstream.proxy` as host:port, from
http://host:port or host:port. Empty where the cell's cluster reaches the
internet itself.
*/}}
{{- define "afk-cell.upstream" -}}
{{- $u := .Values.upstream | default dict -}}
{{- with $u.proxy -}}{{- trimSuffix "/" (trimPrefix "http://" .) -}}{{- end -}}
{{- end -}}

{{/*
Whether the installation's upstream bundle is gathered: behind its proxy
(AFK-2633), or where it names the CA a network re-signs TLS with, with no
proxy to name, as a transparent interceptor does (AFK-3817).
*/}}
{{- define "afk-cell.upstreamBundled" -}}
{{- $u := .Values.upstream | default dict -}}
{{- if or $u.proxy $u.caConfigMap }}true{{ end -}}
{{- end -}}

{{/* What goes past the installation's proxy: the cluster's own names, then the installation's list. */}}
{{- define "afk-cell.noProxy" -}}
{{- $u := .Values.upstream | default dict -}}
{{- $own := list "localhost" "127.0.0.1" ".svc" ".cluster.local" -}}
{{- with (.Values.zot | default dict).hostname }}{{ $own = append $own . }}{{ end -}}
{{- join "," (concat $own ($u.noProxy | default list)) -}}
{{- end -}}

{{/*
A container's way out through the installation's proxy (AFK-2633), for what
leaves the cluster on its own rather than through the gateway (Zot's mirror
sync, the unfenced BuildKit): the proxy's variables, and the system's roots
with the proxy's CA, gathered by `afk-cell.upstreamBundle`. With a CA and no
proxy (AFK-3817), the bundle alone.
*/}}
{{- define "afk-cell.upstreamEnv" -}}
{{- with include "afk-cell.upstream" . }}
- { name: HTTPS_PROXY, value: "http://{{ . }}" }
- { name: HTTP_PROXY, value: "http://{{ . }}" }
- { name: https_proxy, value: "http://{{ . }}" }
- { name: http_proxy, value: "http://{{ . }}" }
- { name: NO_PROXY, value: {{ include "afk-cell.noProxy" $ | quote }} }
- { name: no_proxy, value: {{ include "afk-cell.noProxy" $ | quote }} }
{{- end }}
{{- if include "afk-cell.upstreamBundled" . }}
- { name: SSL_CERT_FILE, value: /etc/afk/upstream/bundle.crt }
{{- end }}
{{- end -}}

{{/*
The init container gathering the system's roots, and the installation's CA
where it names one, into /etc/afk/upstream/bundle.crt (AFK-2633), in an
image of the pod's own with a shell: (list . image). The CA alone goes to
ca.crt beside it, where afk-runc reads it for the unfenced BuildKit's RUN
steps (AFK-3816).
*/}}
{{- define "afk-cell.upstreamBundle" -}}
{{- $ := index . 0 -}}
{{- if include "afk-cell.upstreamBundled" $ }}
- name: upstream-ca
  image: {{ index . 1 }}
  {{- if ($.Values.upstream | default dict).caConfigMap }}
  command: [sh, -c, 'cat /etc/ssl/certs/ca-certificates.crt /etc/afk/upstream-ca/ca.crt > /etc/afk/upstream/bundle.crt && cp /etc/afk/upstream-ca/ca.crt /etc/afk/upstream/ca.crt']
  {{- else }}
  command: [sh, -c, 'cat /etc/ssl/certs/ca-certificates.crt > /etc/afk/upstream/bundle.crt']
  {{- end }}
  resources:
    requests: { cpu: 10m, memory: 16Mi }
    limits: { memory: 64Mi }
  securityContext:
    {{- include "afk-cell.containerSecurity" $ | nindent 4 }}
    readOnlyRootFilesystem: true
  volumeMounts:
    - { name: upstream, mountPath: /etc/afk/upstream }
    {{- if ($.Values.upstream | default dict).caConfigMap }}
    - { name: upstream-ca, mountPath: /etc/afk/upstream-ca, readOnly: true }
    {{- end }}
{{- end }}
{{- end -}}

{{/* The bundle's mount, for the container that reads it. */}}
{{- define "afk-cell.upstreamMount" -}}
{{- if include "afk-cell.upstreamBundled" . }}
- { name: upstream, mountPath: /etc/afk/upstream, readOnly: true }
{{- end }}
{{- end -}}

{{/* The bundle's volumes: where it is gathered, and the installation's CA. */}}
{{- define "afk-cell.upstreamVolumes" -}}
{{- $u := .Values.upstream | default dict -}}
{{- if include "afk-cell.upstreamBundled" . }}
- name: upstream
  emptyDir: { sizeLimit: 8Mi }
{{- with $u.caConfigMap }}
- name: upstream-ca
  configMap:
    name: {{ . }}
    items: [{ key: ca.crt, path: ca.crt }]
{{- end }}
{{- end }}
{{- end -}}

{{/*
The tolerations a pod of one kind may carry in a cell whose sessions and
checks share one pool (AFK-5532), as "key=value": each pool in `pools` that
the chart names, and AKS's Spot taint where one of them is a Spot pool (on
EKS, `cloud: aws`, Spot nodes carry no taint, so none).
*/}}
{{- define "afk-cell.tolerated" -}}
{{- $out := list -}}
{{- $spot := false -}}
{{- range .pools }}{{ if and . .key }}{{ $out = append $out (printf "%s=%s" .key (toString .value)) }}{{ if .spot }}{{ $spot = true }}{{ end }}{{ end }}{{ end -}}
{{- if and $spot (ne (.root.Values.cloud | default "azure") "aws") }}{{ $out = append $out "kubernetes.azure.com/scalesetpriority=spot" }}{{ end -}}
{{- $out | uniq | toJson -}}
{{- end -}}
