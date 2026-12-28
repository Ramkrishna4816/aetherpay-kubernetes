{{- define "aetherpay.labels" -}}
app.kubernetes.io/name: aetherpay
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "aetherpay.meta" -}}
name: aetherpay-{{ .component }}
namespace: {{ .root.Release.Namespace }}
labels:
  {{- include "aetherpay.labels" . | nindent 2 }}
  app.kubernetes.io/managed-by: {{ .root.Release.Service }}
  helm.sh/chart: {{ .root.Chart.Name }}-{{ .root.Chart.Version }}
{{- end }}

{{- define "aetherpay.image" -}}
{{- with .root.Values.image.registry }}{{ . }}/{{ end }}aetherpay-{{ .component }}:{{ required "Set image.tag to the release to run." .root.Values.image.tag }}
{{- end }}

{{- define "aetherpay.pod" -}}
serviceAccountName: aetherpay
automountServiceAccountToken: false
enableServiceLinks: false
restartPolicy: {{ .restartPolicy | default "Always" }}
securityContext:
  runAsNonRoot: true
  runAsUser: {{ .user }}
  runAsGroup: {{ .user }}
  fsGroup: {{ .user }}
  seccompProfile: { type: RuntimeDefault }
{{- with .root.Values.image.pullSecrets }}
imagePullSecrets:
  {{- range . }}
  - name: {{ . }}
  {{- end }}
{{- end }}
{{- end }}

{{- define "aetherpay.locked" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
{{- end }}

{{- define "aetherpay.secretEnv" -}}
- name: {{ .name }}
  valueFrom:
    secretKeyRef: { name: {{ .root.Values.existingSecret }}, key: {{ .name }} }
{{- end }}

{{- define "aetherpay.storage" -}}
accessModes: [ReadWriteOnce]
{{- with .className }}
storageClassName: {{ . }}
{{- end }}
resources:
  requests: { storage: {{ .size }} }
{{- end }}

{{/* The API and worker differ only in image, port and settings. */}}
{{- define "aetherpay.backend" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  {{- include "aetherpay.meta" . | nindent 2 }}
spec:
  replicas: {{ .values.replicas }}
  revisionHistoryLimit: 5
  progressDeadlineSeconds: 180
  strategy:
    type: RollingUpdate
    rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
  selector:
    matchLabels:
      {{- include "aetherpay.labels" . | nindent 6 }}
  template:
    metadata:
      labels:
        {{- include "aetherpay.labels" . | nindent 8 }}
      annotations:
        checksum/config: {{ include (print .root.Template.BasePath "/config.yaml") .root | sha256sum }}
    spec:
      {{- include "aetherpay.pod" (dict "root" .root "user" 1000) | nindent 6 }}
      terminationGracePeriodSeconds: 35
      initContainers:
        - name: wait-for-postgres
          image: {{ include "aetherpay.image" . }}
          imagePullPolicy: {{ .root.Values.image.pullPolicy }}
          command:
            - node
            - -e
            - |
              const net = require("node:net");
              const attempt = () => {
                const socket = net.connect(5432, "aetherpay-postgres", () => process.exit(0));
                socket.setTimeout(2000, () => socket.destroy(new Error("timeout")));
                socket.on("error", () => setTimeout(attempt, 1000));
              };
              attempt();
          {{- include "aetherpay.locked" .root | nindent 10 }}
          resources: &initResources
            requests: { cpu: 20m, memory: 64Mi }
            limits: { cpu: 500m, memory: 192Mi }
        # Safe to run from several pods. An advisory lock serialises it and finished migrations are skipped.
        - name: migrate
          image: {{ include "aetherpay.image" . }}
          imagePullPolicy: {{ .root.Values.image.pullPolicy }}
          command: [node, apps/backend-core/dist/infra/initDb.js]
          env:
            {{- include "aetherpay.secretEnv" (dict "root" .root "name" "AETHERPAY_DB_OWNER_PASSWORD") | nindent 12 }}
            - name: DATABASE_URL
              value: postgres://aether_owner:$(AETHERPAY_DB_OWNER_PASSWORD)@aetherpay-postgres:5432/{{ .root.Values.postgres.database }}
          {{- include "aetherpay.locked" .root | nindent 10 }}
          resources: *initResources
      containers:
        - name: {{ .component }}
          image: {{ include "aetherpay.image" . }}
          imagePullPolicy: {{ .root.Values.image.pullPolicy }}
          ports:
            - { name: http, containerPort: {{ .port }} }
          envFrom:
            - configMapRef: { name: aetherpay-config }
          env:
            {{- range list "AETHERPAY_DB_PASSWORD" "AETHERPAY_REDIS_PASSWORD" "WEBHOOK_ENCRYPTION_KEY" }}
            {{- include "aetherpay.secretEnv" (dict "root" $.root "name" .) | nindent 12 }}
            {{- end }}
            - name: DATABASE_URL
              value: postgres://aether_app:$(AETHERPAY_DB_PASSWORD)@aetherpay-postgres:5432/{{ .root.Values.postgres.database }}
            - name: REDIS_URL
              value: redis://:$(AETHERPAY_REDIS_PASSWORD)@aetherpay-redis:6379
          startupProbe:
            httpGet: { path: /live, port: http }
            periodSeconds: 2
            failureThreshold: 30
          livenessProbe:
            httpGet: { path: /live, port: http }
            periodSeconds: 10
            timeoutSeconds: 3
            failureThreshold: 3
          readinessProbe:
            httpGet: { path: /ready, port: http }
            periodSeconds: 5
            timeoutSeconds: 5
            failureThreshold: 2
          lifecycle:
            # Lets the ingress stop sending requests before the process begins to shut down.
            preStop: { sleep: { seconds: 5 } }
          {{- include "aetherpay.locked" .root | nindent 10 }}
          resources:
            {{- toYaml .values.resources | nindent 12 }}
          volumeMounts:
            - { name: tmp, mountPath: /tmp }
      volumes:
        - { name: tmp, emptyDir: { sizeLimit: 64Mi } }
{{- end }}

{{- define "aetherpay.service" -}}
apiVersion: v1
kind: Service
metadata:
  {{- include "aetherpay.meta" . | nindent 2 }}
spec:
  type: ClusterIP
  selector:
    {{- include "aetherpay.labels" . | nindent 4 }}
  ports:
    - { name: {{ .name }}, port: {{ .port }}, targetPort: {{ .name }} }
{{- end }}
