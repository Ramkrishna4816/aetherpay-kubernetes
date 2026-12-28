#!/bin/sh
# Prints a kubeconfig for the namespaced deployer account. Its token expires, 90 days by default.
set -eu
token=$(kubectl --namespace aetherpay create token deployer --duration="${TOKEN_DURATION:-2160h}")
authority=$(kubectl config view --raw --minify --output 'jsonpath={.clusters[0].cluster.certificate-authority-data}')
cat <<CONFIG
apiVersion: v1
kind: Config
clusters:
  - name: aetherpay
    cluster: { server: "https://127.0.0.1:6443", certificate-authority-data: "$authority" }
users:
  - name: deployer
    user: { token: "$token" }
contexts:
  - name: aetherpay
    context: { cluster: aetherpay, user: deployer, namespace: aetherpay }
current-context: aetherpay
CONFIG
