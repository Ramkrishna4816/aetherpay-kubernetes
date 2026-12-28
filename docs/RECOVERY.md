# Backup, rollback and recovery

**Disaster recovery is not complete until copies exist off the server and you have restored one.** Until then, losing the server loses the data.

| Step | Status |
| --- | --- |
| Daily dump, readable check, keeping the newest 14 | Tested locally |
| Failed dump keeps the existing files | Tested locally with the database stopped |
| Restoring a dump and running the application on it | Tested by `npm run test:compose` |
| Starting from another image tag without rebuilding | Tested by `npm run test:compose` |
| Off-server copies | Scripts and steps below. **Not yet run, because no storage has been chosen.** |
| Rebuilding on a new server | Steps below. **Not yet rehearsed.** |

With daily dumps, you can lose up to 24 hours of data. For less, run extra backups or use a managed PostgreSQL service with point-in-time recovery.

Commands use the `aetherpay` wrapper from the [deployment guide](DEPLOYMENT.md#3-install-a-release).

## Backups on the server

The `backup` service writes to `/var/backups/aetherpay` when it starts and then daily. Take one immediately with:

```bash
sudo aetherpay run --rm backup once
sudo aetherpay logs --since 26h backup
```

Dumps contain account and session records. Treat them as confidential.

## Off-server copies

[restic](https://restic.readthedocs.io/) encrypts files before upload, so the storage provider cannot read them. Any S3-compatible bucket or SSH host works. Keep the bucket private and use an access key limited to it.

```bash
sudo install -m 600 /dev/null /etc/aetherpay/restic.password
openssl rand -base64 32 | sudo tee /etc/aetherpay/restic.password >/dev/null
sudo install -m 600 /dev/null /etc/aetherpay/restic.env
sudo nano /etc/aetherpay/restic.env
```

```ini
RESTIC_REPOSITORY=s3:https://sgp1.digitaloceanspaces.com/YOUR_BUCKET/aetherpay
RESTIC_PASSWORD_FILE=/etc/aetherpay/restic.password
AWS_ACCESS_KEY_ID=
AWS_SECRET_ACCESS_KEY=
AETHERPAY_BACKUP_DIR=/var/backups/aetherpay
```

Create the repository, install the daily timer and run it once:

```bash
sudo sh -c 'set -a; . /etc/aetherpay/restic.env; restic init'
sudo cp /opt/aetherpay/current/deploy/backup/aetherpay-offsite.* /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now aetherpay-offsite.timer
sudo systemctl start aetherpay-offsite.service
sudo journalctl -u aetherpay-offsite.service -n 40
```

The job fails if the newest dump is over 26 hours old. Arrange an alert for a failed unit, or check it weekly. Turn on bucket versioning if it is offered, so a stolen key cannot erase every copy.

Keep these in a password manager, **not** on the server and not beside the backups: the restic password, the bucket keys, and everything in `/etc/aetherpay/production.env`. `WEBHOOK_ENCRYPTION_KEY` matters most. Without it the API and worker refuse to start on restored webhook endpoints.

## Upgrade

```bash
sudo aetherpay run --rm backup once
# Unpack the new release as in step 3 of the deployment guide, then set its tag and link:
sudo sed -i "s|^AETHERPAY_BACKEND_IMAGE=.*|AETHERPAY_BACKEND_IMAGE=aetherpay-backend:$release|" /etc/aetherpay/production.env
sudo ln -sfn /opt/aetherpay/releases/$release /opt/aetherpay/current
sudo aetherpay build migrate && sudo aetherpay up -d --wait
```

Keep the previous release folder and image until the new one has proved itself. The API restarts during an upgrade, so expect a short interruption.

## Roll back

First check whether the new release added a migration:

```bash
diff <(ls /opt/aetherpay/releases/OLD/apps/backend-core/src/persistence/migrations) <(ls /opt/aetherpay/releases/NEW/apps/backend-core/src/persistence/migrations)
```

**No difference:** return to the old image. No data is lost.

```bash
sudo sed -i "s|^AETHERPAY_BACKEND_IMAGE=.*|AETHERPAY_BACKEND_IMAGE=aetherpay-backend:OLD|" /etc/aetherpay/production.env
sudo ln -sfn /opt/aetherpay/releases/OLD /opt/aetherpay/current
sudo aetherpay up -d --no-build --wait
```

**A migration was added:** the old release refuses to start on the newer schema. Prefer a corrected new release. Otherwise make the change above, but restore the pre-upgrade dump as described below before starting. Anything recorded after that dump is lost.

**Dashboard:** use Instant Rollback in Vercel. The Hobby plan can return only to the previous deployment. The rolled-back build keeps the API address it was built with.

## Restore

This restores into a new database and leaves the current one untouched. Use a new name each time.

```bash
dump=aetherpay-20270101T033000Z.dump
sudo aetherpay stop proxy api worker backup
sudo aetherpay up -d --wait postgres
sudo aetherpay exec -T postgres createdb -U aether_owner aetherpay_restore
sudo cat /var/backups/aetherpay/$dump | sudo aetherpay exec -T postgres \
  pg_restore --exit-on-error --single-transaction -U aether_owner -d aetherpay_restore
sudo sed -i "s|^AETHERPAY_DB_NAME=.*|AETHERPAY_DB_NAME=aetherpay_restore|" /etc/aetherpay/production.env
sudo aetherpay up -d --no-build --wait
```

Then sign in and check that the Ledger page reports balanced journals, recent payments look right, and System health shows fresh worker heartbeats. Webhooks that were pending at the time of the dump are sent again, so receivers must ignore repeated event IDs. To undo the restore, set `AETHERPAY_DB_NAME` back and run the last command again.

## Lost server

1. Create a new server and complete steps 2 and 3 of the [deployment guide](DEPLOYMENT.md). Use the **saved** `production.env`, not new secrets.
2. Recreate `/etc/aetherpay/restic.env` and `restic.password`, then fetch the latest dump:

   ```bash
   sudo sh -c 'set -a; . /etc/aetherpay/restic.env; restic restore latest --tag aetherpay --target /'
   ```

3. Run `sudo aetherpay build migrate`, then follow **Restore**.
4. Move the reserved IP or the `api` DNS record to the new server, then start the proxy. Caddy requests a new certificate.

Rehearse this on a temporary server before launch and every few months, and record how long it took.

## If a secret leaks

| Secret | Action |
| --- | --- |
| Dashboard password | Run the provisioning command again. It ends that user's sessions. |
| API key | Revoke it on the API credentials page. |
| Database passwords | Run `sudo aetherpay exec postgres psql -U aether_owner -d aetherpay`, enter `\password aether_app` or `\password aether_owner`, update `production.env`, then `up -d --wait`. Changing the file alone does not change an existing database. |
| Redis password | Change it in `production.env`, then `up -d --wait`. |
| `WEBHOOK_ENCRYPTION_KEY` | There is no rotation tool. Remove the webhook endpoints and create new ones under a new key. |
