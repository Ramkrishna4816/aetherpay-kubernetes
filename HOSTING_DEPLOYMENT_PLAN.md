# Hosting deployment plan

**Status: waiting for your approval. Nothing has been deployed and no account has been created.**

The API, worker, PostgreSQL and Redis go on Railway's Free plan. The frontend goes on Vercel's Hobby plan. Neither needs a card, so nothing here can be charged.

The commands follow the providers' documentation, read on 29 December 2026. The application was rehearsed locally, but these commands have not been run against real accounts.

## Before you start

- Commit the prepared changes. `railway up` uploads your folder as it is, including uncommitted work.
- Run everything in PowerShell from the repository folder.
- Never paste a password or token into a command, a file or a chat. Both tools sign in through your browser.

## Deploy

### 1. Create the accounts

Create a [Railway](https://railway.com) account and a [Vercel](https://vercel.com) account on the Hobby plan. Do not add a card.

Railway asks to connect GitHub to verify you. Without that, a trial has restricted outbound access. The demo does not need outbound access. Neither provider needs access to the repository.

### 2. Install the tools

```powershell
npm.cmd install --global @railway/cli@5.91.2 vercel@69.10.0
```

```powershell
npm.cmd ci --prefix .railway
```

### 3. Create the Vercel project

```powershell
vercel.cmd login
```

```powershell
vercel.cmd project create aetherpay-demo
```

```powershell
vercel.cmd project update aetherpay-demo --framework vite --root-directory apps/frontend-vault --source-files-outside-root-directory --node-version 22.x
```

```powershell
vercel.cmd link --project aetherpay-demo
```

### 4. Set the frontend address

In [`.railway/railway.ts`](.railway/railway.ts), change `frontendOrigin` to the expected address, `https://aetherpay-demo.vercel.app`, with no trailing slash. If that name is taken, Vercel assigns another one, which step 8 handles.

### 5. Create the Railway project

```powershell
railway.cmd login
```

```powershell
railway.cmd init --name aetherpay
```

```powershell
railway.cmd config plan
```

**Check the plan:** it should create `api`, `postgres` and `redis`, with one volume, and delete nothing. Then apply it:

```powershell
railway.cmd config apply
```

### 6. Deploy the API and worker

```powershell
railway.cmd up --service api --ci
```

```powershell
railway.cmd domain --service api --port 3000
```

Note the `https://….up.railway.app` address. Do not create a domain or TCP proxy for `postgres` or `redis`.

```powershell
railway.cmd logs --service api
```

Expect `"event":"listening","role":"all"`.

### 7. Deploy the frontend

Enter the API address when asked, with no trailing slash:

```powershell
vercel.cmd env add VITE_API_BASE_URL --environment production
```

```powershell
vercel.cmd deploy --prod
```

### 8. Match the two addresses

If Vercel's production address differs from `frontendOrigin`, correct the file and apply it again:

```powershell
railway.cmd config apply
```

## Verify

Put your two addresses in the first two commands:

```powershell
$env:API_URL = 'https://YOUR-API.up.railway.app'
```

```powershell
$env:FRONTEND_URL = 'https://aetherpay-demo.vercel.app'
```

```powershell
npm.cmd run test:hosted
```

This makes real requests to check health, sign-in, CORS, the hidden receiver, forged addresses, a simulated payment, the worker and the frontend. It uses one of the day's 15 demos.

Then check what a script on one computer cannot:

1. **Separate visitors.** Run this at home and then on a phone hotspot, within a minute. The second network should start near 239, not continue the first count.

   ```powershell
   (Invoke-WebRequest "$env:API_URL/api/demo" -UseBasicParsing).Headers['RateLimit-Remaining']
   ```

2. **Proxy range.** Search the API logs for `client_address_unavailable`. If it appears, it names the address that connected: Railway's proxy is outside `100.64.0.0/10`, and all visitors share one limit. Ask Railway or check its documentation before changing `TRUSTED_PROXIES`, and never widen it to every address.
3. **Quiet period.** Leave the site alone for 20 minutes, then open it. This shows whether Railway keeps Redis awake.
4. **HTTPS.** Check that the API and frontend responses include `Strict-Transport-Security`.
5. **Usage.** Check after one day:

   ```powershell
   railway.cmd usage
   ```

## Roll back

| Problem | Action |
| --- | --- |
| Bad API release, under 24 hours old | Railway dashboard: `api`, Deployments, the previous one, **Rollback**. It restores the image and variables. |
| Bad API release, older than that | Free keeps images for 24 hours. Deploy the earlier commit as shown below. |
| Release step or health check fails | Nothing to do. Railway keeps the previous version. |
| Bad setting in `railway.ts` | Restore the earlier file, then run `railway.cmd config plan` and `config apply`. |

Database migrations only go forward. The changes prepared here add none.

**Frontend:** Hobby can return to the previous production deployment only.

```powershell
vercel.cmd rollback
```

**An earlier API commit:** replace `COMMIT` and `PROJECT_ID`. The ID is in the Railway project's settings.

```powershell
git worktree add ../aetherpay-rollback COMMIT
```

```powershell
Set-Location ../aetherpay-rollback; railway.cmd up --service api --project PROJECT_ID --environment production --ci
```

**Take the site offline, keeping its data:**

```powershell
railway.cmd down --service api
```

**Remove everything permanently:** delete the project in Railway's settings, which also deletes the database, and the project in Vercel's settings.

## Keep it running

- **After 30 days**, Railway's trial ends and the services stop. Choose the Free plan and redeploy. Trial volumes are deleted 30 days after the credit expires, so set a reminder.
- **About once a month**, remove old demo sandboxes. The first command only reports. The second deletes permanently.

  ```powershell
  railway.cmd ssh --service api -- node /app/apps/backend-core/dist/tools/cleanupDemo.js --older-than-days 7
  ```

  ```powershell
  railway.cmd ssh --service api -- node /app/apps/backend-core/dist/tools/cleanupDemo.js --older-than-days 7 --confirm
  ```

  The first use asks you to register an SSH key with Railway.

## Expected usage and limits

| Resource | Expected | Allowance | At the limit |
| --- | --- | --- | --- |
| Railway usage | About $1.65 to $2.15 a month when idle | $5 | Services stop until the next month. Data is kept. |
| Memory for each service | 50 MB API and worker, 73 MB PostgreSQL, 4 MB Redis | 512 MB | The container restarts. |
| Volume | 67 MB with 14 sandboxes | 500 MB | New demos stop once the database reaches 300 MB. |
| New demos | | 15 in 24 hours | Visitors are asked to come back later. |
| Vercel transfer | Under 0.1 MB for each first visit | 100 GB a month | The frontend pauses. |

At 15 demos a day and about 230 KB each, the database reaches 300 MB in roughly 12 weeks without cleanup. Busy sandboxes shorten that.

Vercel Hobby is for personal, non-commercial use. There is no uptime guarantee, choice of region or automatic database backup. The site holds only demo data.
