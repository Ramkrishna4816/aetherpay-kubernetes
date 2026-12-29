# Architecture

## On Kubernetes

```mermaid
flowchart TB
  visitor([Visitor]) -->|HTTPS 443| traefik
  le([Let's Encrypt]) -.->|checks port 80| traefik
  receiver([Merchant webhook receiver])

  subgraph server["One server running K3s"]
    subgraph system["kube-system and cert-manager"]
      traefik[Traefik ingress]
      cert[cert-manager]
    end
    subgraph ns["Namespace: aetherpay"]
      web["Frontend<br/>Deployment, 2 pods, nginx"]
      api["API<br/>Deployment, 1 pod, Express"]
      worker["Worker<br/>Deployment, 1 or more pods"]
      pg[("PostgreSQL<br/>StatefulSet and volume")]
      redis[("Redis<br/>StatefulSet and volume")]
      backup["Backup<br/>CronJob, daily"]
      dumps[(Backup volume)]
    end
  end

  traefik -->|"/"| web
  traefik -->|"/api and /ready"| api
  cert -.->|certificate| traefik
  api --> pg
  api --> redis
  worker --> pg
  worker --> redis
  worker -->|signed webhooks| receiver
  worker -->|demo webhooks| api
  backup --> pg
  backup --> dumps
```

| Choice | Reason |
| --- | --- |
| One hostname for page and API | One certificate, no cross-origin requests, and one frontend image for any hostname |
| StatefulSet for PostgreSQL and Redis | Each keeps a stable name and its own volume when its pod is replaced |
| Redis is persistent | It holds rate limits and each demo sandbox's change allowance. Losing them would reset both. The daily demo limit is counted in PostgreSQL. |
| Migrations in an init container | They finish before the new version starts. A lock makes it safe from several pods, and a failure leaves the old pods serving. |
| Separate liveness and readiness | Liveness asks only whether the process responds. Readiness checks PostgreSQL and Redis. A database outage removes the API from traffic without a pointless restart loop. |
| Network policies deny by default | Only API, worker and backup pods reach the data. Workers can call the internet but not private addresses or the cloud's metadata service. |
| Secrets created outside Helm | Their values never enter the chart, Git or the release history |

Every AetherPay container, and PostgreSQL and Redis, runs as a non-root user with a read-only filesystem and no Linux capabilities. The namespace rejects pods that ask for more.

## From commit to release

```mermaid
flowchart LR
  push[Push] --> checks["Lint, tests, build,<br/>Compose, manifests, K3s"]
  checks --> scan[Build and scan images]
  scan -->|main only| ghcr[(GitHub Container<br/>Registry)]
  ghcr --> run{"Person runs deploy<br/>and reviewer approves"}
  run -->|SSH tunnel, limited account| helm[Helm upgrade]
  helm -->|healthy| live[Live]
  helm -->|unhealthy| undo[Automatic rollback]
```
