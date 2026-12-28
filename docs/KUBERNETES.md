# AetherPay on Kubernetes

This runs AetherPay on one server with K3s, a small Kubernetes distribution. **It is not highly available.** One server holds the control plane, the database and every pod, so if it stops, AetherPay stops. Kubernetes restarts failed pods and replaces releases without downtime. It cannot replace the server.

Nothing here has been run on a real server or cloud account. The chart, HTTPS flow, updates, rollback, recovery and restore are tested on a disposable K3s cluster by `npm run test:k8s`. See [the results](VERIFICATION.md#kubernetes-results), the [architecture](ARCHITECTURE.md) and the [demonstration guide](KUBERNETES_DEMO.md). The earlier [Docker Compose deployment](DEPLOYMENT.md) still works and needs less memory.

| Path | Contents |
| --- | --- |
| `deploy/helm/aetherpay` | The Helm chart, with `values-dev.yaml` and `values-prod.yaml` |
| `deploy/kubernetes/aetherpay.yaml` | The same resources as plain manifests, generated from the chart |
| `deploy/kubernetes/*.yaml`, `*.sh` | Namespace, Traefik setting, deploy account, secrets, restore job and status report |
| `.github/workflows` | `ci.yml` checks and publishes images. `deploy.yml` deploys one release when someone runs it. |

## Try it locally

You need Docker with about 4 GB of memory free, and Node.js 22.

```bash
npm run k8s:validate                      # lint the chart and check every manifest
npm run test:k8s                          # full test on a temporary cluster, then clean up
KEEP_CLUSTER=true npm run test:k8s        # the same, but keep the cluster to explore
```

The kept cluster has the release running at the end. Its name is printed, and `docker exec NAME kubectl -n aetherpay get pods` reaches it. Remove it with `docker rm -f -v NAME`, then remove the volumes and network of the same name. To run the development values on any local cluster, build the images, import them, then install:

```bash
docker build -f apps/backend-core/Dockerfile --target api -t aetherpay-api:dev .
docker build -f apps/backend-core/Dockerfile --target worker -t aetherpay-worker:dev .
docker build -f apps/frontend-vault/Dockerfile -t aetherpay-frontend:dev .
docker save aetherpay-api:dev aetherpay-worker:dev aetherpay-frontend:dev | sudo k3s ctr images import -
kubectl apply -f deploy/kubernetes/namespace.yaml && sh deploy/kubernetes/create-secrets.sh
helm upgrade --install aetherpay deploy/helm/aetherpay -n aetherpay -f deploy/helm/aetherpay/values-dev.yaml --wait
```

Open `https://aetherpay.localhost` and accept the self-signed certificate.

## Choose a server

Any provider works: Ubuntu 24.04 LTS, AMD64 or ARM64, 2 CPUs, at least 4 GB of memory and 40 GB of disk. K3s itself needs 2 CPUs and 2 GB.

### Oracle Cloud Always Free

Facts read from [Oracle's documentation](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) on 28 December 2026. Many older guides quote twice the current allowance.

| Item | Detail |
| --- | --- |
| Shape | `VM.Standard.A1.Flex`, ARM64, up to **2 OCPUs and 12 GB** in total |
| Disk | 200 GB of block storage in total. Choose a 100 GB boot volume. |
| Compatibility | Every image AetherPay uses has an ARM64 version. Its own images are built for both, and contain no compiled Node modules. |
| Idle rule | Oracle may reclaim a server when, over 7 days, CPU (95th percentile), network **and** memory use are all under 20%. A quiet demo can meet that, so keep off-server backups. |
| Availability | Free ARM servers are often out of stock in a region, and the home region cannot be changed later. |
| Cost risk | Stay inside the limits above. Set a budget alert if the account can be charged. |

Create the server with Ubuntu 24.04, your SSH key, a public IPv4 address and a **reserved** public IP, so the hostname survives a rebuild.

Oracle has two firewalls. In the subnet's security list allow TCP 80 and 443 from anywhere and TCP 22. Ubuntu images there also carry their own `iptables` rules, and Oracle warns that using `ufw` can stop the server booting. Add the cluster's networks **before installing K3s**:

```bash
sudo iptables -I INPUT 1 -s 10.42.0.0/16 -j ACCEPT
sudo iptables -I INPUT 1 -s 10.43.0.0/16 -j ACCEPT
sudo iptables -I FORWARD 1 -s 10.42.0.0/16 -j ACCEPT
sudo iptables -I FORWARD 1 -d 10.42.0.0/16 -j ACCEPT
sudo netfilter-persistent save
```

## 1. Prepare the server

Update the system, turn on automatic security updates and allow only SSH keys. Test a second session before closing the first.

```bash
sudo apt update && sudo apt full-upgrade -y && sudo apt install -y curl git unattended-upgrades restic
printf 'PasswordAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/00-aetherpay.conf
sudo sshd -t && sudo systemctl reload ssh
```

Allow only TCP 22, 80 and 443 in the provider's firewall. **Never open 6443**, the Kubernetes API. On other providers leave `ufw` off, as K3s recommends, and rely on the provider's firewall.

## 2. Install K3s and Helm

Read an install script before running it with root access.

```bash
curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=v1.37.4+k3s1 sh -s - server --secrets-encryption --write-kubeconfig-mode 600
mkdir -p ~/.kube && sudo cat /etc/rancher/k3s/k3s.yaml > ~/.kube/config && chmod 600 ~/.kube/config
echo 'export KUBECONFIG=~/.kube/config' >> ~/.bashrc && export KUBECONFIG=~/.kube/config
kubectl get nodes
curl -fsSL https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-4 | bash
```

K3s includes Traefik (ingress), local volumes, network policies and metrics-server, so none of those need installing. Kubernetes Secrets are only encoded by default. `--secrets-encryption` encrypts them on disk.

## 3. Prepare the cluster

```bash
git clone https://github.com/Ramkrishna4816/aetherpay-kubernetes.git && cd aetherpay-kubernetes
kubectl apply -f deploy/kubernetes/namespace.yaml -f deploy/kubernetes/traefik-config.yaml
sh deploy/kubernetes/create-secrets.sh
helm upgrade --install cert-manager oci://quay.io/jetstack/charts/cert-manager --version v1.22.0 \
  --namespace cert-manager --create-namespace --set crds.enabled=true --wait
```

Show the four secrets once and save them in a password manager. Backups cannot be used without `WEBHOOK_ENCRYPTION_KEY`:

```bash
kubectl -n aetherpay get secret aetherpay-secrets -o go-template='{{range $k, $v := .data}}{{$k}}={{$v | base64decode}}{{"\n"}}{{end}}'
```

### Published images

| Package | Visibility on 28 December 2026 |
| --- | --- |
| `ghcr.io/ramkrishna4816/aetherpay-api` | Private |
| `ghcr.io/ramkrishna4816/aetherpay-worker` | Private |
| `ghcr.io/ramkrishna4816/aetherpay-frontend` | Private |

They stay private for now. A package's visibility is separate from the repository's, so a public repository does not make them public. The owner can change each one in its package settings, but GitHub does not allow a public package to become private again.

While they are private, a server needs a token to download them. Create one with only `read:packages`, store it in the cluster, and add `--set 'image.pullSecrets={ghcr}'` to the Helm commands. `deploy.yml` does not set this, so add `pullSecrets: [ghcr]` under `image` in `values-prod.yaml` before using it:

```bash
read -rsp 'Token: ' TOKEN; echo
kubectl -n aetherpay create secret docker-registry ghcr --docker-server=ghcr.io --docker-username=ramkrishna4816 --docker-password="$TOKEN"; unset TOKEN
```

## 4. Hostname and HTTPS

No domain is needed at first. `sslip.io` is a free DNS service that turns an address inside a name back into that address, so a server at `203.0.113.10` is already `203-0-113-10.sslip.io`. Let's Encrypt issues certificates for such names. The name is tied to the address and depends on a volunteer service, so treat it as temporary. DuckDNS is a free alternative with a chosen name.

cert-manager asks Let's Encrypt for the certificate, answers its check on port 80 and renews it automatically. Test with the staging service first, because failed attempts on the real one are rate limited:

```bash
--set ingress.letsEncrypt.server=https://acme-staging-v02.api.letsencrypt.org/directory
```

Browsers do not trust staging certificates. When it works, install without that line, then run `kubectl -n aetherpay delete secret aetherpay-tls` to request a trusted one.

## 5. Install, upgrade, roll back and uninstall

`TAG` is the full commit SHA of a published release. If you use your own fork, change `ramkrishna4816` to your account.

```bash
export TAG=FULL_COMMIT_SHA HOST=203-0-113-10.sslip.io EMAIL=you@example.com

# Install, and also upgrade: run it again with a new TAG
helm upgrade --install aetherpay deploy/helm/aetherpay -n aetherpay -f deploy/helm/aetherpay/values-prod.yaml \
  --set image.registry=ghcr.io/ramkrishna4816 --set image.tag=$TAG \
  --set ingress.host=$HOST --set ingress.letsEncrypt.email=$EMAIL \
  --rollback-on-failure --timeout 8m

helm -n aetherpay history aetherpay              # list releases
helm -n aetherpay rollback aetherpay --wait      # return to the previous one
helm -n aetherpay rollback aetherpay 3 --wait    # or to a numbered one
helm -n aetherpay uninstall aetherpay --wait     # volumes and secrets stay
```

Install again after an uninstall and the data is still there. Deleting it is a separate, permanent step: `kubectl -n aetherpay delete pvc --all`.

**Rollback limit:** if the newer release added a database migration, the older one refuses to start and the running pods stay up. Fix forward, or restore the backup taken before the upgrade. Take one first with `kubectl -n aetherpay create job before-upgrade --from=cronjob/aetherpay-backup`.

To use plain manifests instead of Helm, replace the three placeholders at the top of `deploy/kubernetes/aetherpay.yaml` and run `kubectl apply -f` on it.

Then check, and create the first operator:

```bash
kubectl -n aetherpay get pods,ingress,certificate
curl -fsS https://$HOST/ready
read -rsp 'Dashboard password (at least 16 characters): ' PASSWORD; echo
printf '%s\n' "$PASSWORD" | kubectl -n aetherpay exec -i deploy/aetherpay-api -c api -- sh -c \
  'read -r DASHBOARD_PASSWORD; export DASHBOARD_PASSWORD; exec node apps/backend-core/dist/tools/provisionDashboard.js ops_admin operations system_admin'
unset PASSWORD
```

## 6. Deploy from GitHub Actions

`ci.yml` runs on every push: lint, tests, builds, Compose test, manifest checks, the K3s test, then a vulnerability scan. Only a push to `main` that passes all of it publishes images, tagged with the commit SHA, for AMD64 and ARM64.

`ci.yml` has [run successfully](VERIFICATION.md#github-actions-results). **`deploy.yml` has never been run**, because there is no server yet.

`deploy.yml` never starts by itself. Someone runs it and enters a commit. It confirms that the commit is on `main` and its images were published, connects, and undoes the release if it does not become healthy.

The Kubernetes API stays closed to the internet. The workflow reaches it through SSH, using a key that can do nothing except open that one connection:

```bash
ssh-keygen -t ed25519 -N '' -C aetherpay-deploy -f ./aetherpay-deploy           # on your computer
# On the server, with the public key pasted in:
sudo useradd --create-home --shell /usr/sbin/nologin deploy
sudo install -d -m 700 -o deploy -g deploy /home/deploy/.ssh
echo 'restrict,port-forwarding,permitopen="127.0.0.1:6443" ssh-ed25519 AAAA... aetherpay-deploy' | sudo tee /home/deploy/.ssh/authorized_keys
sudo chown deploy:deploy /home/deploy/.ssh/authorized_keys && sudo chmod 600 /home/deploy/.ssh/authorized_keys
kubectl apply -f deploy/kubernetes/deployer.yaml
sh deploy/kubernetes/deployer-kubeconfig.sh > deployer.config                    # expires after 90 days
```

In GitHub, create an environment named `production`, limit it to the `main` branch, add yourself as a **required reviewer**, and set:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `SSH_KEY` | The private key file `aetherpay-deploy` |
| Secret | `SSH_KNOWN_HOSTS` | Output of `ssh-keyscan -t ed25519 SERVER`, compared with the server's own fingerprint |
| Secret | `KUBECONFIG` | Contents of `deployer.config` |
| Variable | `SSH_TARGET` | `deploy@SERVER` |
| Variable | `APP_HOST`, `ACME_EMAIL` | As in step 5 |

Then delete the local copies of the key and `deployer.config`. On free GitHub accounts, required reviewers work only for public repositories. In a private one, running the workflow by hand is the only approval step.

The deploy account can manage releases in the `aetherpay` namespace only. It has no access to nodes, other namespaces or a shell in pods. Helm keeps release history in Secrets, so the account **can** read this namespace's Secrets. Treat its kubeconfig as sensitive. GitHub's runners have no fixed address, so port 22 must accept connections from anywhere if you use this workflow. Otherwise limit it to your own address and deploy from the server.

## 7. Backups and restore

A CronJob writes a verified dump at 02:15 UTC and keeps the newest 14. **Those dumps are on the same server as the database, so this is not disaster recovery.** Copying them elsewhere is prepared but has not been run, because no storage has been chosen.

```bash
kubectl -n aetherpay create job backup-now --from=cronjob/aetherpay-backup
kubectl -n aetherpay logs job/backup-now
kubectl -n aetherpay exec aetherpay-postgres-0 -- ls -l /backups
kubectl -n aetherpay cp aetherpay-postgres-0:/backups/FILE.dump ./FILE.dump        # copy one out
```

For automatic encrypted copies, follow [off-server copies](RECOVERY.md#off-server-copies), with these two changes. Put this repository at `/opt/aetherpay/current`, and set `AETHERPAY_BACKUP_DIR` to the volume's folder:

```bash
kubectl get pv "$(kubectl -n aetherpay get pvc aetherpay-backup -o jsonpath='{.spec.volumeName}')" -o jsonpath='{.spec.local.path}{.spec.hostPath.path}{"\n"}'
```

To restore, load a dump into a new database, then point the release at it. The current database is not changed:

```bash
sed 's/DUMP_FILE/FILE.dump/g; s/NEW_DATABASE/aetherpay_restore/g' deploy/kubernetes/restore-job.yaml | kubectl apply -f -
kubectl -n aetherpay wait job/aetherpay-restore --for=condition=Complete --timeout=10m
# Repeat the Helm command from step 5 with: --set postgres.database=aetherpay_restore
```

Keep that setting in later upgrades, by adding it to your values file. PostgreSQL restarts during the switch, so expect about a minute of downtime.

**Lost server:** build a new one with steps 1 to 3, but create `aetherpay-secrets` from your saved values instead of running the script. Install the same release, copy the dump into the backup volume's folder, and restore it. This has not been rehearsed on a second server.

## 8. Monitoring

Prometheus and Grafana would use more memory than AetherPay does, so this uses what K3s already runs. One command reports pods, restarts, CPU, memory, volumes, warnings, and request counts with the server error rate:

```bash
sh deploy/kubernetes/status.sh
```

| Question | Where to look |
| --- | --- |
| Is the application healthy? | `/ready`, which checks PostgreSQL and Redis. Point a free external uptime monitor at it, since nothing on the server can report that the server is down. |
| Are pods healthy? | `kubectl -n aetherpay get pods` and `get events` |
| CPU and memory | `kubectl top node`, `kubectl -n aetherpay top pod` |
| Logs | `kubectl -n aetherpay logs deploy/aetherpay-api -f` |
| Error rate | Traefik's counters in the status report. They restart with Traefik. |
| Payments, circuits, webhook queue | System health in the dashboard, signed in as `system_admin` |
| Did the backup run? | `kubectl -n aetherpay get cronjob,job` |

There is no alerting on the cluster and no metrics history. Kubernetes keeps only recent container logs.

## Limits

- One server, one PostgreSQL, one Redis. No high availability.
- **No autoscaling is configured.** Replicas change only when you change them.
- The API must stay at one replica, because circuit breakers and fault settings are in its memory. The chart refuses more. During an update two API pods overlap for a few seconds.
- Frontend and worker can be scaled. Worker readiness uses a heartbeat shared by all workers, so one stuck worker can look ready while another is working.
- Webhooks are delivered at least once. All payments are simulated.
- Pods read secrets as environment variables, so anyone who can create pods in the namespace can read them.
- Rotating a secret needs a pod restart, and a database password must also be changed in PostgreSQL. See [leaked secrets](RECOVERY.md#if-a-secret-leaks).
- Volumes are folders on the server's disk. K3s does not enforce their size.
