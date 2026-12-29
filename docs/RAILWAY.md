# Railway configuration

[`.railway/railway.ts`](../.railway/railway.ts) describes the whole Railway project. It has not been applied to a Railway account yet. To deploy it, follow the [deployment plan](../HOSTING_DEPLOYMENT_PLAN.md).

It is a TypeScript file because Railway no longer accepts `railway.json` or `railway.toml` for new services. Only the Railway command line tool reads it. **Removing a service from the file and applying it deletes that service.**

## How it fits the Free plan

The plan allows three services and one 0.5 GB volume.

| Service | Contents | Volume |
| --- | --- | --- |
| `api` | API and worker in one container, from the existing Dockerfile | None |
| `postgres` | Railway's PostgreSQL 18 image | 0.5 GB |
| `redis` | The official `redis:7` image. Railway's own template would need a second volume. | None |

`APP_ROLE=all` runs the API and worker in one process, which the code already supported. There is one copy. If two overlap during a release, database leases stop them from sending the same delivery at the same time. Delivery remains at least once.

Losing Redis data only resets rate limits and each sandbox's change allowance. Payments, the webhook queue and the daily demo limit are in PostgreSQL.

## Release and shutdown

1. Railway builds the uploaded code.
2. `prepareDatabase.js` creates or updates the limited `aether_app` account, then migrates as the owner. If it fails, the running version stays.
3. The new container must answer `/live`. It only starts listening after PostgreSQL and Redis have answered.
4. The old container gets 25 seconds to finish its work.

`/live` never contacts a database, so a database outage cannot cause a restart loop. `/ready` and `/health` do check PostgreSQL and Redis, and share one result for up to two seconds however many requests arrive.

## Settings

Railway generates and stores every password. None is in the file.

| Setting | Value | Reason |
| --- | --- | --- |
| `CORS_ORIGIN` | `frontendOrigin` in the file | The only website allowed to call the API |
| `DATABASE_URL` | `aether_app` account | Cannot change the ledger's protection |
| `MIGRATION_DATABASE_URL` | Owner account | Needed by the release step and cleanup |
| `REDIS_URL` | Private address, `?family=0` | Accepts IPv4 and IPv6 |
| `WEBHOOK_ENCRYPTION_KEY` | Generated and sealed | Nobody can read it back, including you |
| `DEMO_DAILY_LIMIT`, `DEMO_MAX_DATABASE_MB` | 15, 300 | Protect the small volume |
| `POSTGRES_MAX_WAL_MB` | 64 | PostgreSQL's default log target is larger than the volume |
| `TRUSTED_PROXIES`, `CLIENT_IP_HEADER` | `100.64.0.0/10`, `x-real-ip` | Gives each visitor their own limit |

Two weaknesses to know about:

- **The owner's database address is in the API container's environment**, because Railway gives the release step the same variables as the service. The application does not use it, but someone who took over the container could.
- **The sealed key has no backup.** If it is lost, existing webhook endpoints stop working and the demo database must be reset.

## Rehearse it

This runs the same file on your computer, with the same images and memory limits, behind a proxy that sets `X-Real-IP`. It contacts no hosting account and removes its containers afterwards.

```powershell
npm.cmd ci --prefix .railway
```

```powershell
npm.cmd run test:railway
```

It needs Docker, Node 22.18 or later, and the Playwright browser. CI does not run it.
