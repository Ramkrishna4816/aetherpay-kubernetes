#!/bin/sh
# A one-page health report from what K3s already runs: probes, metrics-server, events and Traefik's request counters.
set -eu
ns=${NAMESPACE:-aetherpay}
title() { printf '\n== %s ==\n' "$1"; }

title 'Pods'; kubectl -n "$ns" get pods -o wide
title 'CPU and memory'; kubectl top node || true; kubectl -n "$ns" top pod --containers || true
title 'Volumes and backups'; kubectl -n "$ns" get pvc,cronjob
title 'Warnings'; kubectl -n "$ns" get events --field-selector type=Warning --sort-by=.lastTimestamp | tail -n 10
title 'Requests since Traefik started, by service and status'
pod=$(kubectl -n kube-system get pods -l app.kubernetes.io/name=traefik -o 'jsonpath={.items[0].metadata.name}')
kubectl get --raw "/api/v1/namespaces/kube-system/pods/$pod:9100/proxy/metrics" | awk -v ns="$ns" '
  /^traefik_service_requests_total\{/ && index($0, "service=\"" ns "-") {
    code = $0; sub(/.*code="/, "", code); sub(/".*/, "", code)
    service = $0; sub(/.*service="/, "", service); sub(/@.*/, "", service)
    count[service " " code] += $NF; total[service] += $NF; if (code >= 500) errors[service] += $NF
  }
  END {
    for (key in count) print count[key], key
    for (service in total) printf "%s: %.2f%% server errors\n", service, 100 * errors[service] / total[service]
  }' | sort
