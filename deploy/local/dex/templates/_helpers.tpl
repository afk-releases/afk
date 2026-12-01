{{- define "afk-local-dex.labels" -}}
app.kubernetes.io/part-of: afk-local
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}
