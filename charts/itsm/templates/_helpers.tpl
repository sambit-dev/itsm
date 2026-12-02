{{/* Chart name. */}}
{{- define "itsm.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Fully qualified app name; resources are "<fullname>-<component>". */}}
{{- define "itsm.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "itsm.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Common labels. Call with (dict "ctx" $ "component" "portal"). */}}
{{- define "itsm.labels" -}}
helm.sh/chart: {{ include "itsm.chart" .ctx }}
{{ include "itsm.selectorLabels" . }}
app.kubernetes.io/version: {{ .ctx.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
app.kubernetes.io/part-of: itsm
{{- end }}

{{- define "itsm.selectorLabels" -}}
app.kubernetes.io/name: {{ include "itsm.name" .ctx }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "itsm.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}

{{- define "itsm.secretName" -}}
{{- default (printf "%s-secrets" (include "itsm.fullname" .)) .Values.auth.existingSecret }}
{{- end }}

{{/* In-cluster address of a component. Call with (dict "ctx" $ "component" "workflow"). */}}
{{- define "itsm.url" -}}
{{- printf "http://%s-%s:8000" (include "itsm.fullname" .ctx) .component }}
{{- end }}

{{- define "itsm.postgresHost" -}}
{{- printf "%s-postgresql" (include "itsm.fullname" .) }}
{{- end }}

{{/*
A secret value: the explicit value if set, else the value already stored in the chart's
Secret (so upgrades keep it), else a new random string.
Call with (dict "ctx" $ "key" "JWT_SECRET" "value" .Values.auth.jwtSecret "length" 48).
*/}}
{{- define "itsm.secretValue" -}}
{{- $existing := lookup "v1" "Secret" .ctx.Release.Namespace (printf "%s-secrets" (include "itsm.fullname" .ctx)) -}}
{{- if .value -}}
{{- .value -}}
{{- else if and $existing $existing.data (hasKey $existing.data .key) -}}
{{- index $existing.data .key | b64dec -}}
{{- else -}}
{{- randAlphaNum (int (default 32 .length)) -}}
{{- end -}}
{{- end }}
