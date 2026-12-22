{{/*
_helpers.tpl - Reusable template snippets

Helm templates use Go templating. Key concepts:
- {{ .Values.xxx }} - Access values from values.yaml
- {{ .Release.Name }} - The name you gave when installing (helm install MY-NAME ...)
- {{ .Chart.Name }} - The chart name from Chart.yaml
- {{- ... }} - The dash suppresses whitespace
- define/include - Create and use reusable snippets
*/}}

{{/*
Expand the name of the chart.
*/}}
{{- define "codeapi.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this.
*/}}
{{- define "codeapi.fullname" -}}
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

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "codeapi.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels - applied to all resources
*/}}
{{- define "codeapi.labels" -}}
helm.sh/chart: {{ include "codeapi.chart" . }}
{{ include "codeapi.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels - used for pod selection
*/}}
{{- define "codeapi.selectorLabels" -}}
app.kubernetes.io/name: {{ include "codeapi.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
API specific labels
*/}}
{{- define "codeapi.api.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: api
{{- end }}

{{- define "codeapi.api.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: api
{{- end }}

{{/*
Worker-Sandbox specific labels
*/}}
{{- define "codeapi.workerSandbox.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: worker-sandbox
{{- end }}

{{- define "codeapi.workerSandbox.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: worker-sandbox
{{- end }}

{{/*
Service Worker specific labels
*/}}
{{- define "codeapi.serviceWorker.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: service-worker
{{- end }}

{{- define "codeapi.serviceWorker.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: service-worker
{{- end }}

{{/*
Sandbox Runner specific labels
*/}}
{{- define "codeapi.sandboxRunner.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: sandbox-runner
{{- end }}

{{- define "codeapi.sandboxRunner.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: sandbox-runner
{{- end }}

{{/*
Egress Gateway specific labels
*/}}
{{- define "codeapi.egressGateway.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: egress-gateway
{{- end }}

{{- define "codeapi.egressGateway.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: egress-gateway
{{- end }}

{{/*
File Server specific labels
*/}}
{{- define "codeapi.fileServer.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: file-server
{{- end }}

{{- define "codeapi.fileServer.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: file-server
{{- end }}

{{/*
Tool Call Server specific labels
*/}}
{{- define "codeapi.toolCallServer.labels" -}}
{{ include "codeapi.labels" . }}
app.kubernetes.io/component: tool-call-server
{{- end }}

{{- define "codeapi.toolCallServer.selectorLabels" -}}
{{ include "codeapi.selectorLabels" . }}
app.kubernetes.io/component: tool-call-server
{{- end }}

{{/*
Redis host - either from subchart or external
*/}}
{{- define "codeapi.redis.host" -}}
{{- if .Values.redis.enabled }}
{{- printf "%s-redis-master" .Release.Name }}
{{- else }}
{{- .Values.redis.external.host }}
{{- end }}
{{- end }}

{{/*
Redis port
*/}}
{{- define "codeapi.redis.port" -}}
{{- if .Values.redis.enabled }}
{{- "6379" }}
{{- else }}
{{- .Values.redis.external.port | default "6379" }}
{{- end }}
{{- end }}

{{/*
Redis NetworkPolicy egress. Kubernetes NetworkPolicy cannot match DNS names,
so external Redis can be scoped with CIDRs when available; otherwise the chart
allows the configured Redis port to any destination for the control-plane pods
that explicitly need Redis.
*/}}
{{- define "codeapi.redisEgress" -}}
{{- if .Values.redis.enabled }}
- to:
    - podSelector:
        matchLabels:
          app.kubernetes.io/name: redis
  ports:
    - protocol: TCP
      port: {{ include "codeapi.redis.port" . }}
{{- else if .Values.networkPolicy.redis.externalCIDRs }}
{{- range .Values.networkPolicy.redis.externalCIDRs }}
- to:
    - ipBlock:
        cidr: {{ . | quote }}
  ports:
    - protocol: TCP
      port: {{ include "codeapi.redis.port" $ }}
{{- end }}
{{- else }}
- ports:
    - protocol: TCP
      port: {{ include "codeapi.redis.port" . }}
{{- end }}
{{- end }}

{{/*
Non-empty when this chart runs the object storage itself. minio.useSimple is the
older name of the same thing.
*/}}
{{- define "codeapi.minio.inCluster" -}}
{{- if or .Values.minio.enabled .Values.minio.useSimple }}true{{ end }}
{{- end }}

{{/*
The name the former Bitnami MinIO subchart gave its Deployment, Service and
PersistentVolumeClaim. Keep this rule: with another name, an upgrade would delete
the existing claim, or run two servers on it.
*/}}
{{- define "codeapi.minio.subchartName" -}}
{{- if .Values.minio.fullnameOverride }}
{{- .Values.minio.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default "minio" .Values.minio.nameOverride }}
{{- $release := regexReplaceAll "(-?[^a-z\\d\\-])+-?" (lower .Release.Name) "-" }}
{{- if contains $name $release }}
{{- $release | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" $release $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "codeapi.minio.simpleName" -}}
{{- printf "%s-minio" (include "codeapi.fullname" .) }}
{{- end }}

{{- define "codeapi.minio.fullname" -}}
{{- if .Values.minio.enabled }}
{{- include "codeapi.minio.subchartName" . }}
{{- else }}
{{- include "codeapi.minio.simpleName" . }}
{{- end }}
{{- end }}

{{/*
A Deployment selector cannot be changed. These are the labels existing
Deployments have: four from the Bitnami subchart, two with minio.useSimple.
*/}}
{{- define "codeapi.minio.selectorLabels" -}}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- if .Values.minio.enabled }}
app.kubernetes.io/name: {{ default "minio" .Values.minio.nameOverride }}
app.kubernetes.io/component: minio
app.kubernetes.io/part-of: minio
{{- else }}
app.kubernetes.io/name: minio
{{- end }}
{{- end }}

{{/*
Claim that holds the stored files. Empty without a volume.
*/}}
{{- define "codeapi.minio.claimName" -}}
{{- if and (include "codeapi.minio.inCluster" .) .Values.minio.persistence.enabled }}
{{- .Values.minio.persistence.existingClaim | default (include "codeapi.minio.fullname" .) }}
{{- end }}
{{- end }}

{{/*
Root password. When none is set, keep the one from the last install or upgrade,
or generate one. It is written back to the values so that every template of this
render gets the same password.
*/}}
{{- define "codeapi.minio.rootPassword" -}}
{{- $auth := .Values.minio.auth }}
{{- if not $auth.rootPassword }}
{{- $secret := lookup "v1" "Secret" .Release.Namespace (printf "%s-secrets" (include "codeapi.fullname" .)) }}
{{- $data := $secret.data | default dict }}
{{- $current := "" }}
{{- if eq (index $data "minio-access-key" | default "" | b64dec) $auth.rootUser }}
{{- $current = index $data "minio-secret-key" | default "" | b64dec }}
{{- end }}
{{- $_ := set $auth "rootPassword" ($current | default (randAlphaNum 32)) }}
{{- end }}
{{- $auth.rootPassword }}
{{- end }}

{{/*
Restarts the pods that use the credentials when these change.
*/}}
{{- define "codeapi.minio.credentialsChecksum" -}}
checksum/minio-credentials: {{ printf "%s:%s" .Values.minio.auth.rootUser (include "codeapi.minio.rootPassword" .) | sha256sum }}
{{- end }}

{{/*
Stops an upgrade that would delete stored files or leave them behind. The checks
on existing objects need a cluster, so they do nothing with `helm template`.
*/}}
{{- define "codeapi.minio.validate" -}}
{{- $root := . }}
{{- $inCluster := include "codeapi.minio.inCluster" . }}
{{- $claim := include "codeapi.minio.claimName" . }}
{{- $readme := "See \"Object storage\" in the README of this chart." }}
{{- if and $inCluster (eq (.Values.minio.mode | default "standalone") "distributed") }}
{{- fail (printf "\n\nminio.mode=distributed is no longer supported: the files of the former MinIO servers are spread over several volumes, which a single server cannot read. Nothing was changed. Copy the files first. %s" $readme) }}
{{- end }}
{{- range $name := uniq (list (include "codeapi.minio.subchartName" .) (include "codeapi.minio.simpleName" .)) }}
{{- $deployment := lookup "apps/v1" "Deployment" $root.Release.Namespace $name }}
{{- if and $inCluster $deployment (eq (dig "metadata" "annotations" "meta.helm.sh/release-name" "" $deployment) $root.Release.Name) }}
{{- $current := "" }}
{{- range $deployment.spec.template.spec.volumes }}
{{- if eq .name "data" }}
{{- $current = dig "persistentVolumeClaim" "claimName" "" . }}
{{- end }}
{{- end }}
{{- $selector := include "codeapi.minio.selectorLabels" $root | fromYaml }}
{{- if and $current (ne $current $claim) }}
{{- fail (printf "\n\nThe running MinIO stores its files in the claim %q, but this upgrade would not use it. Nothing was changed. Set minio.persistence.enabled=true and minio.persistence.existingClaim=%s to keep the files. %s" $current $current $readme) }}
{{- else if and $claim (not $current) }}
{{- fail (printf "\n\nThe running MinIO (Deployment %q) stores its files inside the pod, so this upgrade would lose them. Nothing was changed. Copy the files you need, then run: kubectl delete deployment %s -n %s. To go on without a volume, set minio.persistence.enabled=false. %s" $name $name $root.Release.Namespace $readme) }}
{{- else if or (ne $name (include "codeapi.minio.fullname" $root)) (ne (toJson $deployment.spec.selector.matchLabels) (toJson $selector)) }}
{{- fail (printf "\n\nThe running MinIO (Deployment %q) was installed with other settings and cannot be updated in place. Nothing was changed. Use the same minio.enabled, minio.useSimple and name settings as before, or run: kubectl delete deployment %s -n %s. A claim is kept when you do that. %s" $name $name $root.Release.Namespace $readme) }}
{{- else if ne (dig "spec" "strategy" "type" "" $deployment) "Recreate" }}
{{- /* Server-side apply (Helm 4) cannot remove the rollingUpdate default. */}}
{{- range $deployment.metadata.managedFields }}
{{- if and (eq .manager "helm") (eq .operation "Apply") }}
{{- fail (printf "\n\nHelm 4 cannot change the update strategy of the running MinIO by itself. Nothing was changed. Run this command, which does not restart anything, then start the upgrade again: kubectl patch deployment %s -n %s -p '{\"spec\":{\"strategy\":{\"type\":\"Recreate\",\"rollingUpdate\":null}}}'. %s" $name $root.Release.Namespace $readme) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- $pvc := lookup "v1" "PersistentVolumeClaim" $root.Release.Namespace $name }}
{{- if $pvc }}
{{- $annotations := $pvc.metadata.annotations | default dict }}
{{- $rendered := and (eq $name $claim) (not $root.Values.minio.persistence.existingClaim) }}
{{- if and (not $rendered) (eq (index $annotations "meta.helm.sh/release-name" | default "") $root.Release.Name) (ne (index $annotations "helm.sh/resource-policy" | default "") "keep") }}
{{- fail (printf "\n\nHelm would delete the claim %q and the files in it, because these settings no longer include it. Nothing was changed. To keep it, run: kubectl annotate pvc %s -n %s helm.sh/resource-policy=keep, then start the upgrade again. %s" $name $name $root.Release.Namespace $readme) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
MinIO endpoint - either in this release or external
*/}}
{{- define "codeapi.minio.endpoint" -}}
{{- if include "codeapi.minio.inCluster" . }}
{{- include "codeapi.minio.fullname" . }}
{{- else }}
{{- .Values.minio.external.endpoint }}
{{- end }}
{{- end }}

{{/*
MinIO port
*/}}
{{- define "codeapi.minio.port" -}}
{{- if include "codeapi.minio.inCluster" . }}
{{- "9000" }}
{{- else }}
{{- .Values.minio.external.port | default "9000" }}
{{- end }}
{{- end }}

{{/*
MinIO bucket name
*/}}
{{- define "codeapi.minio.bucket" -}}
{{- if include "codeapi.minio.inCluster" . }}
{{- .Values.minio.defaultBuckets | default "codeapi-files" }}
{{- else }}
{{- .Values.minio.external.bucket }}
{{- end }}
{{- end }}

{{/*
OpenTelemetry environment shared by CodeAPI components.
*/}}
{{- define "codeapi.otel.env" -}}
{{- $root := .root -}}
- name: OTEL_TRACING_ENABLED
  value: {{ ternary "true" "false" $root.Values.otel.enabled | quote }}
- name: OTEL_SERVICE_NAME
  value: {{ .serviceName | quote }}
{{- if $root.Values.otel.enabled }}
{{- if $root.Values.otel.exporterOtlpEndpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ $root.Values.otel.exporterOtlpEndpoint | quote }}
{{- end }}
{{- if $root.Values.otel.exporterOtlpTracesEndpoint }}
- name: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  value: {{ $root.Values.otel.exporterOtlpTracesEndpoint | quote }}
{{- end }}
{{- if $root.Values.otel.exporterOtlpHeaders }}
- name: OTEL_EXPORTER_OTLP_HEADERS
  value: {{ $root.Values.otel.exporterOtlpHeaders | quote }}
{{- end }}
{{- if $root.Values.otel.resourceAttributes }}
- name: OTEL_RESOURCE_ATTRIBUTES
  value: {{ $root.Values.otel.resourceAttributes | quote }}
{{- end }}
{{- end }}
{{- end }}

{{/*
OpenTelemetry collector egress. Set networkPolicy.otel selectors to match
your collector's namespace and pod labels.
*/}}
{{- define "codeapi.otelEgress" -}}
{{- if and .Values.otel.enabled .Values.networkPolicy.otel.enabled }}
- to:
    - namespaceSelector:
        {{- toYaml .Values.networkPolicy.otel.namespaceSelector | nindent 8 }}
      podSelector:
        {{- toYaml .Values.networkPolicy.otel.podSelector | nindent 8 }}
  ports:
    - protocol: TCP
      port: {{ .Values.networkPolicy.otel.port }}
{{- end }}
{{- end }}
