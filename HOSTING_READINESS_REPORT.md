# Hosting readiness report

Audited and prepared on 29 December 2026. **Nothing has been deployed and no account has been created.** The changes are in the working folder and are not committed.

**Recommendation:** host the API, worker, PostgreSQL and Redis on Railway's Free plan, and the frontend on Vercel's Hobby plan. Railway's plan needs no card and stops the services instead of charging when its monthly allowance runs out. The code problems found in the audit are fixed and tested locally. The [deployment plan](HOSTING_DEPLOYMENT_PLAN.md) has the exact steps.

This live site would run in containers but **not on Kubernetes**. The Kubernetes setup stays in the repository as a tested alternative. Running it publicly for free means Oracle Cloud, which asks for a card.

## Current architecture

Read from the code, not the documentation.

| Component | What it does | State |
| --- | --- | --- |
| Frontend | React and Vite. Static files that call the API over HTTPS. | Implemented |
| API | Express. Payments, ledger, refunds, reconciliation, sign-in, API keys, demo sandboxes. | Implemented |
| Worker | Checks PostgreSQL every second, then signs and sends webhooks with retries. | Implemented |
| PostgreSQL | Payments, append-only ledger, webhook queue, sessions, idempotency records. | Required |
| Redis | Rate limits, and the 500-change limit for each demo sandbox. | Required. Without it the API refuses requests. |
| Payment gateways | Stripe, Adyen and Checkout are **simulators**. No real provider is contacted. | Simulated by design |

Facts that affect hosting:

- **The queue is PostgreSQL, not Redis.** Losing Redis data resets limits but loses no jobs or payments.
- **API and worker can share one process.** `APP_ROLE=all` is an existing setting and is used in local development.
- **The API must be a single copy**, because circuit breakers live in its memory.
- **The worker never goes quiet.** Its polling keeps any database that sleeps when idle awake.
- **The database needs a direct connection.** Payments use session-level locks, which transaction poolers do not support.
- **Migrations do not run by themselves in production.** They are a separate command and need the database owner's account.

Unused code from earlier sprints: `ledgerDrainer.ts`, `outboxStream.ts`, `dispatcher.ts` and `TLedgerVisualizer.tsx`. It does not affect hosting.

## Readiness

| Area | Status |
| --- | --- |
| Backend image | Ready. Non-root, AMD64 and ARM64, reads `PORT`, stops cleanly in 1.4 seconds. |
| Frontend | Ready for Vercel. `vercel.json` exists and CI tests that build. |
| Health checks | Ready. `/live` checks the process. `/ready` also checks PostgreSQL and Redis. |
| CORS, sign-in, merchant isolation | Ready. An unlisted origin got 403 and a request without a token got 401. |
| Startup and error handling | Ready. Startup refuses weak or missing settings. Errors hide internal details. |
| Tests | All 171 pass locally, 31 of them new. Before these changes, 140 passed in [GitHub Actions](https://github.com/Ramkrishna4816/aetherpay-kubernetes/actions/runs/52322329192). The new code has not run there. |
| Kubernetes and Helm | Tested on a temporary local cluster and in CI. Never run on a public server. |

## What was fixed

| Problem found | Fix | Tested locally |
| --- | --- | --- |
| **Visitors shared one limit** behind a hosting proxy. | The API reads `X-Real-IP`, but only from connections inside a configured proxy range. Otherwise the connecting address counts. | Direct, trusted, untrusted and forged requests. Two visitors behind one proxy had separate limits, and forged headers changed nothing. |
| **The demo webhook receiver would be public.** | It now listens only on the container's loopback address. It also checks the signature, payload, size and that the delivery is in progress. | The public path gave 404 and another container was refused. Bad signatures, altered payloads and replays were rejected. |
| **Health checks queried both databases every time.** | `/live` uses neither. `/ready` and `/health` share one check for up to two seconds. Failures are not kept. | 60 simultaneous checks all succeeded. Redis was stopped and recovered without a restart. |
| **The demo could fill a small disk.** | 15 new demos in any 24 hours, counted in PostgreSQL, and none above a set database size. Expired demos are removed only by an operator command. | 24 simultaneous visitors across two instances opened exactly 15. Restarts changed nothing. |
| **Cleanup would not have reopened a full demo**, found while testing the new cleanup. | It now returns the space to the disk. | A test that failed before the fix and passes after it. |
| **PostgreSQL's log files could outgrow the disk.** | The release step sets a 64 MB target. | Confirmed on Railway's PostgreSQL 18 image. |

`railway.json` was not used, because Railway no longer accepts it for new services. The configuration is in [`.railway/railway.ts`](docs/RAILWAY.md). The existing `vercel.json` needed no change.

## Local results

| Check | Result |
| --- | --- |
| Test suite | 171 passed in 29 files |
| Lint, type check, builds | Passed |
| Acceptance: API, dashboard and demo in a browser | Passed |
| Docker Compose, including HTTPS, backup and restore | Passed |
| Kubernetes on a temporary K3s cluster | Passed in 610 seconds |
| Railway rehearsal, three containers with 512 MB and one CPU each | Passed |
| `npm audit` | 0 vulnerabilities |
| Backend image scan, high or critical with a fix available | None |
| Secret scan of every file that could be committed | 3 matches, all fixed test values in existing test files |

Compose and Kubernetes ran before the last backend change, which affects only the cleanup command. The suite, acceptance, image scan and rehearsal ran after it.

## Remaining blockers

1. Your approval of the plan, and of committing these changes.
2. A Railway account and a Vercel account, which only you can create.

## Security concerns

- The database owner's address is in the API container's environment, because Railway's release step shares the service's variables. The application uses the limited account.
- `WEBHOOK_ENCRYPTION_KEY` is sealed on Railway and has no backup. Losing it means resetting the demo database.
- The 15-demo limit protects storage. It is not a defence against abuse, and one person with several addresses can use up the day's places.
- The three container images are private and can stay private. Railway builds from the uploaded Dockerfile.
- GitHub: secret scanning and push protection are on, with no alerts. `main` has no branch protection, and Dependabot alerts and security updates are off. All are worth turning on.

## Measured requirements

Measured during the audit, on this computer, before the changes. In the later rehearsal with Railway's own PostgreSQL image, the API and worker used 50 MB, PostgreSQL 73 MB and Redis 4 MB.

| Measurement | Result |
| --- | --- |
| API and worker together, idle | 51 MB, 1.8% of one CPU |
| PostgreSQL, idle, with `shared_buffers=32MB` and `max_wal_size=64MB` | 83 MB, 1.0% of one CPU |
| Redis, idle | 5 MB, 0.7% of one CPU |
| Start time | 2.4 seconds with one CPU, 29 seconds with 0.1 CPU |
| Opening a demo sandbox with 0.1 CPU | 0.4 to 2.0 seconds |
| Dashboard pages with one CPU | Under 0.1 seconds |
| Payment check | Created, authorised and captured successfully |
| Full K3s cluster | About 1.2 GB (measured 28 December) |

## Free hosting options

From the providers' own pages, read on 29 December 2026, except where noted.

### Application hosting

| Provider | Free allowance | Card | Fit |
| --- | --- | --- | --- |
| [Railway Free](https://docs.railway.com/reference/pricing/free-trial) | $5 of usage a month. One project, 3 services, 1 vCPU and 0.5 GB each, one 0.5 GB volume | **No** | **Best.** Runs PostgreSQL and Redis too. Services stop when the $5 is used. The worker's polling keeps it awake, which the rules describe as expected. |
| [Render Free](https://render.com/docs/free) | 750 hours a month, 512 MB. No free workers. | Not needed | Fallback. Sleeps after 15 minutes and takes about a minute to wake. Free PostgreSQL expires after 30 days. |
| [Northflank Sandbox](https://northflank.com/pricing) | 2 services, 2 jobs, 1 database, always on | Yes | Possible, but a card is required. |
| [Fly.io Free](https://fly.io/docs/about/free-plan/) | $5 a month, 3 machines | Yes | **Avoid.** Passing $5 bills the **whole** month automatically. |
| [Oracle Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) | ARM server, 2 OCPUs, 12 GB memory, 200 GB disk | [Yes, for identity](https://www.oracle.com/cloud/free/faq/) | The best free option I found for the full Kubernetes setup. Often out of stock, and idle servers can be reclaimed. |
| [Google Cloud](https://cloud.google.com/free/docs/free-cloud-features) | Small server, or Cloud Run by request | Yes | Poor. Cloud Run's request-based allowance does not suit a worker that is always polling. |
| Koyeb | One 512 MB instance, no free workers | Unclear | Its site blocked my check, so this comes from search results only. |
| [Cloudflare Containers](https://developers.cloudflare.com/containers/pricing/) | None. Needs the $5 a month plan. | Yes | Not free |

### Database, Redis and frontend

| Provider | Free allowance | Note |
| --- | --- | --- |
| [Neon](https://neon.com/docs/introduction/plans) PostgreSQL | 1 GB, 100 compute hours, 5 GB transfer | At the smallest size this is about 400 hours awake a month. An always-on worker needs about 730. It only suits an API that sleeps. |
| [Supabase](https://supabase.com/pricing) PostgreSQL | 500 MB | Pauses after one week without activity |
| [Upstash](https://upstash.com/docs/redis/overall/pricing) Redis | 250 MB, 500,000 commands a month | [Deleted after about 30 days](https://upstash.com/docs/redis/help/faq) without requests |
| [Render Key Value](https://render.com/docs/free) | One in-memory instance | Data is lost on restart, which AetherPay tolerates |
| [Vercel Hobby](https://vercel.com/docs/limits/fair-use-guidelines) frontend | 100 GB transfer a month | Personal, non-commercial use only. Pauses at the limit. |
| GitHub Container Registry | Already in use | Images stay private |

## Architecture A: Kubernetes on Oracle Cloud

The existing Helm chart on one free ARM server, with K3s, Traefik and Let's Encrypt, on a free `sslip.io` address.

- **For:** it is exactly what the repository describes. API and worker stay separate, with rolling updates and backups. It is the strongest DevOps demonstration.
- **Against:** it needs a card, free servers are often unavailable, and you maintain the server.
- **Idle rule:** Oracle can reclaim a server when CPU, network and memory all stay under 20% for 7 days. The cluster uses about 1.2 GB, only 10% of 12 GB. A 5 GB server would sit near 24% and avoid this.
- **Cost:** $0 within the limits.

## Architecture B: Railway and Vercel (recommended)

```mermaid
flowchart LR
  visitor([Visitor]) -->|HTTPS| web["Vercel Hobby<br/>React frontend"]
  visitor -->|HTTPS| api
  subgraph railway["Railway Free: one private project"]
    api["API and worker<br/>one container, APP_ROLE=all"]
    pg[("PostgreSQL<br/>0.5 GB volume")]
    redis[("Redis<br/>no volume")]
  end
  api --> pg
  api --> redis
  api -->|demo webhooks| api
```

- **For:** no card, no surprise bill, no sleeping, and the same Dockerfile. PostgreSQL and Redis stay private.
- **What changes:** API and worker share a container, because the plan allows three services. Webhook signing, retries and the queue work the same way. A crash would stop both until the restart.
- **Against:** it is not Kubernetes, storage is small, there is no choice of region and no guaranteed uptime.

### Estimated monthly usage

| Resource | Calculation | Usage |
| --- | --- | --- |
| Memory | 139 MB at $10 per GB | $1.36 |
| CPU | 3.6% of one vCPU at $20 | $0.71 |
| Volume | Up to 0.5 GB at $0.15 per GB | $0.08 |
| **Idle total** | | **About $2.15 of the $5 allowance** |

This is an estimate from this computer. Visitors add to it, and Railway's PostgreSQL may use more memory unless it gets the same reduced settings. Check actual usage after the first day.

### What happens at each limit

| Limit | Result |
| --- | --- |
| $5 of Railway usage | API, worker and databases stop until next month. Data is kept. Nothing is charged. |
| 15 new demos in a day | Visitors see "daily limit reached" until earlier demos are a day old. |
| 300 MB of database | No new demos until an operator runs the cleanup. At 15 demos a day this takes roughly 12 weeks. |
| Vercel's monthly allowance | The frontend pauses. |

**After 30 days:** new Railway accounts begin with a 30-day trial. When it ends, services stop until you choose the Free plan and redeploy. Trial data is deleted 30 days after that, so this needs a reminder.

### Not confirmed until deployment

- Whether Railway's proxy always replaces `X-Real-IP` and connects from `100.64.0.0/10`. Its documentation does not give the range. If the range is wrong, visitors share one limit, but nobody can forge an address.
- Whether Redis stays awake between visits. Free services sleep after 5 to 10 minutes without outbound traffic. The worker keeps the API and PostgreSQL busy, and Redis now sends a packet every minute.
- Whether Railway accepts the configuration file. Its own library read it locally, but no account has checked it.
- Whether PostgreSQL and Redis each count towards the three services. This plan assumes they do.
- Whether Railway verifies your GitHub account. An unverified trial has restricted outbound access, though the built-in demo does not need it.
- Real memory use and response times on Railway.

## Comparison

| | A: Oracle and K3s | B: Railway and Vercel | Fallback: Render, Neon, Render Key Value, Vercel |
| --- | --- | --- | --- |
| Cost | $0 | $0 | $0 |
| Card needed | Yes | No | No |
| Sleeps | No | No | After 15 minutes |
| First visit | Fast | Fast | About a minute |
| Runs on Kubernetes | Yes | No | No |
| Separate worker | Yes | No | No |
| Main risk | No free server available | $5 allowance, small storage | Slow first visit, more accounts |

**Why B:** it is the only option I found that is free, needs no card and stays awake. It uses a mode the code already supports. A can be added later without undoing any of it.

## Next steps

1. **You approve the [deployment plan](HOSTING_DEPLOYMENT_PLAN.md)** and the commit.
2. **You create the accounts**, then we deploy.
3. **Verify the public addresses** with real requests and write `HOSTING_VERIFICATION_REPORT.md`.
