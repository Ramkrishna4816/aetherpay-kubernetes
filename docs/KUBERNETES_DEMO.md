# Kubernetes demonstration

A walkthrough for an interview or your own practice. Each part takes a minute or two. `npm run test:k8s` performs the pod recovery, update, rollback, scaling, probe and storage parts automatically.

Set a default namespace first, so the commands stay short:

```bash
kubectl config set-context --current --namespace=aetherpay
```

## Look around

| Command | What it shows |
| --- | --- |
| `kubectl get pods -o wide` | Every running copy, its restarts and its address |
| `kubectl get deployments` | Wanted and ready copies of the frontend, API and worker |
| `kubectl get statefulsets,pvc` | PostgreSQL and Redis, and their volumes |
| `kubectl get services` | Internal names. All are `ClusterIP`, so none is public. |
| `kubectl get ingress` | The public hostname |
| `kubectl describe pod -l app.kubernetes.io/component=api` | Image, probes, limits and recent events. Start here when a pod is unhealthy. |
| `kubectl logs deploy/aetherpay-api -c api --tail=20` | Recent output. Add `-f` to follow, or `--previous` after a crash. |
| `kubectl logs deploy/aetherpay-api -c migrate` | What the migration step did |
| `kubectl get events --sort-by=.lastTimestamp` | What the cluster did recently |

Run a command inside a container, here to show that it is not root and that names resolve:

```bash
kubectl exec deploy/aetherpay-api -c api -- id
kubectl exec deploy/aetherpay-worker -c worker -- node -e 'require("node:dns").lookup("aetherpay-postgres", console.log)'
```

## Recover a failed pod

```bash
kubectl get pods --watch                                          # first terminal
kubectl delete pod -l app.kubernetes.io/component=worker          # second terminal
```

The Deployment wants one worker and sees none, so it creates another. Pending webhooks are in PostgreSQL, so none are lost. To restart a component on purpose without a gap:

```bash
kubectl rollout restart deployment/aetherpay-api
kubectl rollout status deployment/aetherpay-api
```

If a pod keeps failing, deleting it will not help. Read `kubectl describe pod` and `kubectl logs --previous`.

## Update without downtime

Leave this running in one terminal:

```bash
while true; do curl -s -o /dev/null -w '%{http_code} ' https://$HOST/ready; sleep 0.3; done
```

In another, run the Helm command from the [deployment guide](KUBERNETES.md#5-install-upgrade-roll-back-and-uninstall) with a new tag, then:

```bash
kubectl rollout status deployment/aetherpay-frontend
kubectl rollout history deployment/aetherpay-frontend
```

Every response should be `200`. A new pod must pass its readiness check before an old one stops (`maxUnavailable: 0`), and an old pod waits five seconds so that Traefik stops sending to it first.

## Break a release and roll back

```bash
kubectl set image deployment/aetherpay-frontend frontend=aetherpay-frontend:does-not-exist
kubectl get pods                                  # the new pod shows ImagePullBackOff, the old ones still run
kubectl rollout undo deployment/aetherpay-frontend
kubectl rollout status deployment/aetherpay-frontend
```

The site keeps working throughout. For a real release use `helm rollback aetherpay --wait`, which returns every resource together. `kubectl rollout undo` changes one Deployment and leaves Helm unaware of it.

## Scale

```bash
kubectl scale deployment/aetherpay-frontend --replicas=3
kubectl get endpointslices -l kubernetes.io/service-name=aetherpay-frontend     # three addresses now share traffic
```

The frontend is stateless, so any pod can answer any request. Workers can scale too, because each claims jobs from PostgreSQL with a lock. **The API cannot**, because its circuit breakers are in memory, and the chart refuses more than one. PostgreSQL cannot be scaled this way either.

This is manual scaling. No autoscaler is configured. A manual change also conflicts with Helm's record of the replica count. Set `frontend.replicas` in the values instead, or add `--force-conflicts` to the next upgrade to restore the declared number.

## Show that data survives

```bash
count='SELECT COUNT(*) FROM journal_transactions'
kubectl exec aetherpay-postgres-0 -- psql -U aether_owner -d aetherpay -Atc "$count"
kubectl delete pod aetherpay-postgres-0
kubectl rollout status statefulset/aetherpay-postgres
kubectl exec aetherpay-postgres-0 -- psql -U aether_owner -d aetherpay -Atc "$count"
```

The number is the same. The replacement pod has the same name and mounts the same volume, `data-aetherpay-postgres-0`. The site is briefly not ready while PostgreSQL restarts.

## Show the health probes

```bash
kubectl scale statefulset/aetherpay-redis --replicas=0
kubectl get pods -l app.kubernetes.io/component=api --watch       # 0/1 ready, restarts unchanged
kubectl describe pod -l app.kubernetes.io/component=api | grep -A3 Readiness
kubectl scale statefulset/aetherpay-redis --replicas=1            # ready again on its own
```

This takes the API offline for a moment, so use a test cluster. Readiness fails because Redis is gone, so Traefik stops sending requests. Liveness still passes, because restarting the API would not bring Redis back.

## Questions to expect

- **Is this highly available?** No. It is one server. Real availability needs three control-plane nodes, replicated PostgreSQL and storage that is not on one disk.
- **Why K3s?** It is a certified Kubernetes distribution that fits a small ARM server. The same manifests use standard resources, apart from Traefik's two middlewares.
- **Why not run PostgreSQL as a managed service?** That would be the better production choice. Running it here shows StatefulSets, volumes, backup and restore.
- **Why is there no autoscaling?** One server has no spare capacity to scale into, and the API is not ready for replicas. Moving circuit state to Redis would come first.
