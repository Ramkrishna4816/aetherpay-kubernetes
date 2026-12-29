# AetherPay deployment

Nothing in this document has been run against a real server. The containers, HTTPS proxy, backup and recovery steps are tested locally by `npm run test:compose`.

| Part | Where it runs | Public address |
| --- | --- | --- |
| Dashboard | Vercel | `https://app.example.com` |
| API, worker, PostgreSQL, Redis, Caddy, backups | One Ubuntu LTS server with Docker Compose | `https://api.example.com` |

Only Caddy publishes ports (80 and 443). PostgreSQL and Redis sit on an internal Docker network with no published ports and no route to the internet.

Related guides: [DigitalOcean Bangalore](DEPLOY_DIGITALOCEAN.md) and [backup, rollback and recovery](RECOVERY.md).

## Before you start

- A server running Ubuntu 24.04 LTS or 26.04 LTS with at least 2 GB of memory, 1 vCPU and 25 GB of disk
- A domain whose DNS you control
- A Vercel account
- Storage for backups that is not on this server
- A password manager for the generated secrets
- A passing `npm run test:acceptance` and `npm run test:compose` for the exact commit you deploy

## 1. DNS

| Type | Name | Value | Notes |
| --- | --- | --- | --- |
| A | `api` | The server's IPv4 address | Create this before starting Caddy |
| AAAA | `api` | The server's IPv6 address | Only if IPv6 works on the server. A wrong AAAA record breaks certificate issue. |
| CNAME | `app` | The exact value Vercel shows for your project | Each project has its own value |

Use a TTL of 300 seconds until everything works. If DNS is on Cloudflare, set both records to **DNS only**. If the domain has CAA records, allow `letsencrypt.org`. Check before continuing:

```bash
dig +short api.example.com
```

## 2. Prepare the server

Sign in with an SSH key, then update the system and add swap:

```bash
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y ca-certificates curl unattended-upgrades restic
sudo dpkg-reconfigure -plow unattended-upgrades
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Turn off password sign-in. Keep the current session open and test a second one before closing it:

```bash
printf 'PasswordAuthentication no\nPermitRootLogin prohibit-password\n' | sudo tee /etc/ssh/sshd_config.d/00-aetherpay.conf
sudo sshd -t && sudo systemctl reload ssh
```

Install Docker Engine from Docker's repository ([official steps](https://docs.docker.com/engine/install/ubuntu/)):

```bash
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
sudo tee /etc/apt/sources.list.d/docker.sources <<REPO
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
REPO
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

**Use your provider's network firewall.** Allow TCP 80 and 443 from anywhere and TCP 22 from your own address only. Ports published by Docker bypass `ufw` ([Docker's explanation](https://docs.docker.com/engine/network/packet-filtering-firewalls/)), so `ufw` alone is not enough. Members of the `docker` group have root access, so this guide uses `sudo` instead.

## 3. Install a release

On your computer, package the commit you tested:

```bash
release=$(git rev-parse --short HEAD)
git archive --format=tar.gz -o "aetherpay-$release.tar.gz" HEAD
scp "aetherpay-$release.tar.gz" you@SERVER_IP:/tmp/
```

On the server, with `release` set to the same value:

```bash
release=1a2b3c4
sudo mkdir -p /opt/aetherpay/releases/$release /etc/aetherpay /var/backups/aetherpay
sudo chmod 700 /etc/aetherpay /var/backups/aetherpay
sudo tar -xzf /tmp/aetherpay-$release.tar.gz -C /opt/aetherpay/releases/$release
sudo ln -sfn /opt/aetherpay/releases/$release /opt/aetherpay/current
sudo tee /usr/local/bin/aetherpay >/dev/null <<'WRAPPER'
#!/bin/sh
cd /opt/aetherpay/current && exec docker compose --env-file /etc/aetherpay/production.env -f docker-compose.prod.yml "$@"
WRAPPER
sudo chmod 755 /usr/local/bin/aetherpay
```

Create the settings file. This gives each secret its own random value without printing it:

```bash
sudo install -m 600 /opt/aetherpay/current/.env.production.example /etc/aetherpay/production.env
for name in AETHERPAY_DB_OWNER_PASSWORD AETHERPAY_DB_PASSWORD AETHERPAY_REDIS_PASSWORD WEBHOOK_ENCRYPTION_KEY; do
  sudo sed -i "s/^$name=.*/$name=$(openssl rand -hex 32)/" /etc/aetherpay/production.env
done
sudo sed -i "s|^AETHERPAY_BACKEND_IMAGE=.*|AETHERPAY_BACKEND_IMAGE=aetherpay-backend:$release|; s|^AETHERPAY_BACKUP_DIR=.*|AETHERPAY_BACKUP_DIR=/var/backups/aetherpay|" /etc/aetherpay/production.env
sudo nano /etc/aetherpay/production.env
```

In the editor, set `API_DOMAIN`, `CORS_ORIGIN` and `ACME_EMAIL`. For the public demo, also set `DEMO_MODE=true`. Save the four secrets in your password manager. Backups cannot restore webhook signing without `WEBHOOK_ENCRYPTION_KEY`.

## 4. Start and check

```bash
sudo aetherpay config --quiet
sudo aetherpay build migrate
sudo aetherpay up -d --wait
sudo aetherpay ps
```

Migrations run before the API and worker start. From your computer:

```bash
curl -fsS https://api.example.com/ready
curl -sI http://api.example.com/ready                    # 308 to https
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://api.example.com/demo-receiver/x    # 404
curl -sI -H 'Origin: https://evil.example' https://api.example.com/ready    # 403, no Access-Control-Allow-Origin
nmap -Pn -p 22,80,443,3000,3001,5432,6379 SERVER_IP      # only 80 and 443, plus 22 from your address
```

Create the first operator. Use `merchant_admin` for daily work and keep `system_admin` for people who need process metrics. Open a root shell with `sudo -i`, then:

```bash
read -rsp 'Dashboard password (at least 16 characters): ' DASHBOARD_PASSWORD; echo; export DASHBOARD_PASSWORD
aetherpay exec -T -e DASHBOARD_PASSWORD api \
  node apps/backend-core/dist/tools/provisionDashboard.js ops_admin operations system_admin
unset DASHBOARD_PASSWORD; exit
```

Running it again for the same username changes the password and ends that user's sessions. Then set up [off-server backups](RECOVERY.md#off-server-copies) before sharing the address.

## 5. Vercel

For the free demo with the API on Railway, follow the [hosting deployment plan](../HOSTING_DEPLOYMENT_PLAN.md) instead.

| Setting | Value |
| --- | --- |
| Framework preset | Vite |
| Root Directory | `apps/frontend-vault` |
| Include source files outside the Root Directory | Enabled |
| Node.js Version | `22.x` |
| Install, Build and Output | Leave as set by [vercel.json](../apps/frontend-vault/vercel.json) |
| `VITE_API_BASE_URL`, Production environment | `https://api.example.com` |

1. Import the repository, or run the Vercel CLI from the repository root.
2. Add `app.example.com` under the project's domains and create the CNAME it shows.
3. Deploy. Vercel issues the certificate and adds HSTS to the custom domain.
4. Open `https://app.example.com`, try the demo, and reload a page such as `/payments` to check routing.

The build fails if the API address is missing, uses HTTP, or points to localhost. The address is also written into the page's security policy, so the browser refuses to send data anywhere else. After changing it, redeploy.

`CORS_ORIGIN` must be exactly `https://app.example.com`, with no trailing slash. Preview deployments use other addresses and are refused. That is intended, so do not add a wildcard.

## Environment reference

| Setting | Scope and behavior |
| --- | --- |
| `AETHERPAY_DB_OWNER_PASSWORD` | VPS Compose only. PostgreSQL owner and migration password, at least 20 characters. |
| `AETHERPAY_DB_PASSWORD` | VPS Compose only. PostgreSQL application role password, at least 20 characters and distinct from the owner password. Initialized when the volume is first created. |
| `AETHERPAY_REDIS_PASSWORD` | VPS Compose only. Dedicated Redis password. |
| `AETHERPAY_DB_NAME` | VPS Compose database name. Defaults to `aetherpay`. Changing it on an existing volume switches services to a database that must already exist. |
| `AETHERPAY_BACKEND_IMAGE` | Compose backend image tag. Use one tag per release, such as `aetherpay-backend:1a2b3c4`, so a rollback can reuse the earlier image. |
| `DATABASE_URL`, `REDIS_URL` | Backend connections. Compose constructs them. Local defaults are in `.env.example`. |
| `WEBHOOK_ENCRYPTION_KEY` | Backend, 64 hex characters. Use the same key for API and worker. Keep a copy in a password manager, apart from the database backups. |
| `CORS_ORIGIN` | API, comma-separated list of exact origins. Production requires HTTPS. |
| `API_DOMAIN`, `ACME_EMAIL` | VPS Caddy hostname and certificate contact. |
| `APP_ROLE`, `HOST`, `PORT` | Backend process role (`all`, `api`, `worker`) and HTTP bind settings. Compose fixes the container values. |
| `TRUST_PROXY_HOPS` | API, defaults to `0`. Compose sets `1` with the API reachable only through Caddy. |
| `TRUSTED_PROXIES`, `CLIENT_IP_HEADER` | API, for hosts whose proxy reports the visitor in one header. `CLIENT_IP_HEADER` can only be `x-real-ip`, and it is read only when the connection comes from a range in `TRUSTED_PROXIES`. Otherwise the connecting address counts. Cannot be combined with `TRUST_PROXY_HOPS`. |
| `PG_POOL_MAX`, `PG_IDLE_TIMEOUT_MS`, `PG_CONNECTION_TIMEOUT_MS`, `PG_MAX_USES` | Optional PostgreSQL pool settings. |
| `API_WRITE_RATE_LIMIT`, `API_WRITE_RATE_WINDOW_MS` | Optional API mutation throttle. Defaults to 60 writes per client per minute. An IPv6 /64 network counts as one client. Login and reads have separate limits. |
| `ENABLE_CHAOS_ADMIN` | Enables chaos writes for system admins. Defaults to off in production. Changes affect only the administrator's own merchant, on the current API process. |
| `DEMO_MODE` | Off by default. Lets visitors open isolated, expiring sandboxes without an account. See [Public demo](#public-demo). |
| `DEMO_DAILY_LIMIT` | Most sandboxes that can be opened in any 24 hours. Defaults to 15. |
| `DEMO_MAX_DATABASE_MB` | No new sandboxes open while the database is larger than this. Defaults to `0`, which turns the check off. |
| `DEMO_RECEIVER_PORT` | Loopback port of the built-in webhook receivers when one process runs the API and worker. Defaults to 3002. |
| `MIGRATION_DATABASE_URL`, `POSTGRES_MAX_WAL_MB` | Managed databases only. The owner's connection for `prepareDatabase.js` and `cleanupDemo.js`, and an optional limit on PostgreSQL's log size. |
| `DEMO_RECEIVER_ORIGIN` | Origin the worker uses for the built-in webhook receivers when it runs apart from the API. Compose sets `http://api:3000`. Leave it unset with `APP_ROLE=all`. |
| `AETHERPAY_BACKUP_DIR`, `BACKUP_KEEP` | Host folder for daily dumps and how many to keep. Defaults to `./backups` and 14. |
| `DASHBOARD_PASSWORD` | One-off account provisioning command. Keep it out of application env files. |
| `WEBHOOK_DEMO_ENDPOINT`, `MERCHANT_WEBHOOK_SECRET`, `MERCHANT_WEBHOOK_PORT` | Dev only. Exact loopback URL, demo receiver’s one-time signing secret, and optional receiver port. |
| `TEST_DATABASE_URL`, `SMOKE_USERNAME`, `SMOKE_PASSWORD` | Test runner and live smoke inputs. Optional second-merchant equivalents use the `SMOKE_OTHER_` prefix. |
| `API_BASE_URL`, `FRONTEND_URL` | Override the loopback smoke runner targets. |
| `SMOKE_WEBHOOK_URL`, `CHROMIUM_PATH`, `SMOKE_SCREENSHOT` | Optional browser smoke inputs for a running webhook receiver, a compatible Chromium binary, and screenshot output. |
| `VITE_API_BASE_URL` | Public API origin baked into the frontend. Local Vite dev and preview use the dev proxy when unset. |

Dashboard sessions and API keys authenticate through explicit bearer headers. Cookies are unused, and the API rejects browser origins outside its allowlist. The database stores salted scrypt password hashes and digests of randomly generated credentials. Store a freshly created API credential in a secret manager. Replace an API key by creating a new key, updating the client, then revoking the previous one. [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

Production webhook destinations must resolve to public addresses over HTTPS. The worker retries eligible failures, records attempt history, and allows a merchant administrator to replay dead-letter deliveries. A delivered webhook can be observed more than once following a transport failure or worker restart.

## Public demo

Set `DEMO_MODE=true` to show **Explore the live demo** on the sign-in page. Run the demo as its own stack, with its own `.env.production`, database and domain, so visitor data never shares a database with merchants you care about.

Each visitor gets a new merchant with sample payments, journals, reconciliation runs and webhook deliveries. There is no shared password. The sandbox expires after four hours, when its session, account, API keys and webhook endpoints stop working. Its ledger rows remain because the ledger is append-only, until an operator [removes expired sandboxes](#demo-storage).

A visitor can use every payment feature and inject faults into their own sandbox. They cannot read another merchant, see process metrics, or register a webhook URL outside the three built-in receivers. The receivers are not public. With `APP_ROLE=all` they listen only on the container's loopback address. Otherwise Caddy returns 404 for their path, and the API does the same for any request that carries a proxy header. They also require a valid signature, a payload that matches the delivery, and a delivery that is in progress, so a captured request cannot be replayed. Opening sandboxes is limited to 6 per address every 10 minutes and `DEMO_DAILY_LIMIT` overall. Each sandbox can make 500 changes in total, because its ledger rows are permanent.

### Demo storage

At most `DEMO_DAILY_LIMIT` sandboxes open in any 24 hours. The count is the number of sandbox records created in the last 24 hours, not a calendar day, and closing a sandbox early does not free its place. PostgreSQL holds the count behind a lock, so simultaneous visitors, several processes and restarts cannot pass it.

**This limit protects a small demo database. It is not a billing control or a defence against abuse.** One person with several addresses can use up the day's places.

Nothing is deleted automatically. To free space, an operator runs the cleanup inside the API container with the owner's connection in `MIGRATION_DATABASE_URL`. Without `--confirm` it only reports what qualifies:

```sh
node apps/backend-core/dist/tools/cleanupDemo.js --older-than-days 7
node apps/backend-core/dist/tools/cleanupDemo.js --older-than-days 7 --confirm
```

It permanently removes demo sandboxes that expired at least that many days ago, never other merchants, and returns the space to the disk. The application's own database account cannot do this. Payments wait for a moment while it runs.

## Scaling limits

Run one API container. Circuit state, fault settings and request counters live in its memory. Payments, idempotency, the outbox and webhook leases are held in PostgreSQL.
