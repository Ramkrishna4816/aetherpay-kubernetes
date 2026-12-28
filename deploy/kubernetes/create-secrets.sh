#!/bin/sh
# Creates the application's secrets once. It never overwrites them, because that would lock out the existing database.
set -eu
namespace=${NAMESPACE:-aetherpay}
name=${SECRET_NAME:-aetherpay-secrets}
random() { head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

if kubectl --namespace "$namespace" get secret "$name" >/dev/null 2>&1; then
  printf '%s\n' "Secret $name already exists. Left unchanged."
  exit 0
fi
# Sent through standard input so the values do not appear in the process list.
kubectl create --filename - <<SECRET
apiVersion: v1
kind: Secret
metadata: { name: $name, namespace: $namespace }
type: Opaque
stringData:
  AETHERPAY_DB_OWNER_PASSWORD: "$(random)"
  AETHERPAY_DB_PASSWORD: "$(random)"
  AETHERPAY_REDIS_PASSWORD: "$(random)"
  WEBHOOK_ENCRYPTION_KEY: "$(random)"
SECRET
printf '%s\n' 'Copy these values to a password manager now. Backups cannot be used without WEBHOOK_ENCRYPTION_KEY.'
