{{- define "spendemon.name" -}}
spendemon
{{- end }}

{{- define "spendemon.fullname" -}}
{{ include "spendemon.name" . }}
{{- end }}

{{- define "spendemon.settings" -}}
clusters:
{{- range $index, $cluster := .Values.settings.clusters }}
  - name: {{ .name | quote }}
    prometheusUrl: {{ .prometheusUrl | quote }}
{{- with .auth }}
    auth:
      type: {{ .type | quote }}
{{- if eq .type "basic" }}
      username: ${PROMETHEUS_{{ $index }}_USERNAME}
      password: ${PROMETHEUS_{{ $index }}_PASSWORD}
{{- else if eq .type "bearer" }}
      token: ${PROMETHEUS_{{ $index }}_TOKEN}
{{- else }}
{{- fail (printf "settings.clusters[%d].auth.type must be \"basic\" or \"bearer\"" $index) }}
{{- end }}
{{- end }}
{{- end }}

costs:
  cpuCore: {{ .Values.settings.costs.cpuCore }}
  memoryGb: {{ .Values.settings.costs.memoryGb }}
  storageGb: {{ .Values.settings.costs.storageGb }}

sharednamespaces:
{{- range .Values.settings.sharednamespaces }}
  - {{ . | quote }}
{{- end }}

oidc:
  enabled: {{ .Values.settings.oidc.enabled }}
{{- if .Values.settings.oidc.enabled }}
  issuer: ${OIDC_ISSUER}
  clientId: ${OIDC_CLIENT_ID}
  clientSecret: ${OIDC_CLIENT_SECRET}
{{- else }}
  issuer: ''
  clientId: ''
  clientSecret: ''
{{- end }}
  adminGroup: {{ .Values.settings.oidc.adminGroup | quote }}
  viewerGroup: {{ .Values.settings.oidc.viewerGroup | quote }}
  debug: {{ .Values.settings.oidc.debug }}
  extraScopes: {{ join " " .Values.settings.oidc.extraScopes | quote }}

{{- if .Values.settings.branding.companyName }}
branding:
  companyName: {{ .Values.settings.branding.companyName | quote }}
  logoUrl: {{ .Values.settings.branding.logoUrl | quote }}
{{- end }}
{{- end }}
