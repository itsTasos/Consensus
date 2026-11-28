# Operating Consensus

This runbook covers a private team deployment with one Consensus instance, Caddy, and external PostgreSQL 17. Each workspace serves one Git repository. Start with a representative repository and a small team so you can measure initial scans, reconnects, and dashboard latency under your workload.

## Deploy a team server

1. Provision a PostgreSQL database dedicated to Consensus. Give the application role access to create and update objects in its schema. Select TLS with server certificate verification for remote database connections. Keep the database on a private network where possible.
2. Point a DNS hostname at your Docker host and allow HTTPS inbound. Allow port 80 for Caddy’s HTTP redirect and certificate challenge.
3. Copy `.env.production.example` to `.env.production`. Set `CONSENSUS_DOMAIN` and `CONSENSUS_IMAGE` to the hostname and verified release image. Use an image digest when your deployment process records one. You can also build and tag the image locally with `docker build -t consensus:local .` and use that tag.
4. Put the database connection string in `secrets/database_url`. Generate two separate random values of at least 24 characters for `secrets/provision_key` and `secrets/metrics_token`. `openssl rand -hex 32` generates a suitable value. The app container runs as UID 1000 and needs read access to those mounted files. On a rootful Linux host, making the secret files owned by UID 1000 with mode `0400` allows that access. Use your host’s equivalent setup for rootless Docker or file-backed secrets.
5. Start production Compose and check readiness:

```sh
docker compose --env-file .env.production -f compose.production.yaml up -d --wait
curl --fail https://consensus.example.com/ready
```

Caddy forwards HTTP and WebSocket requests. The backend also listens on the host loopback interface for monitoring. The repository’s `compose.yaml` is a separate setup for development with a bundled PostgreSQL volume. For an existing ContextMesh Compose installation, reuse its original Compose project name to keep the existing volume.

For a server managed outside Compose, run `consensus serve` with `DATABASE_URL` or `DATABASE_URL_FILE`, `CONSENSUS_PUBLIC_ORIGIN`, and `CONSENSUS_PROVISION_KEY` or `CONSENSUS_PROVISION_KEY_FILE`. Set `CONSENSUS_HOST` to your intended bind address and terminate TLS at your reverse proxy. For production secrets use the file variables or your platform’s secret manager. Supply the provisioning key only to workspace owners during `init`. Members use their own short-lived invitations.

## Staging acceptance

Run the smoke check against a disposable HTTPS staging database. It creates a throwaway workspace and two enrollments, then verifies that an event reaches the dashboard over WebSocket.

```sh
npm ci
npm run build
CONSENSUS_SMOKE_URL=https://staging.example.com node scripts/verify-deployment.mjs
```

The smoke command reads `CONSENSUS_PROVISION_KEY` from its environment. CI runs the same check with the built container behind Caddy. Before onboarding a team, also run this sequence from two machines with the agents the team will use:

1. Enroll both clones, run `consensus doctor`, and confirm both members appear in the dashboard.
2. Declare overlapping tasks and verify both owners see the conflict.
3. Disconnect one client, submit a change, and confirm it is queued. Reconnect and check `consensus outbox` and the resulting revision.
4. Scan one representative repository from both clones. Check entity counts in `consensus doctor` and record the latency of context requests during the initial scan. The workspace capacity is 10,000 entities, including per-member file and symbol observations and archived records.

## Monitoring and limits

| Signal | How to use it |
| --- | --- |
| `/health` | Process liveness check. Probe it on the backend loopback port to bypass the proxy’s readiness gate. |
| `/ready` | Database query check. The server returns `503` when the database is unavailable or the readiness deadline expires. |
| `/metrics` | Prometheus text data for HTTP volume, errors, context latency, and active WebSockets. Scrape host loopback port `7319` with the metrics bearer token. |
| `consensus doctor` | Check the Git clone, credential storage, server readiness, workspace size, MCP subprocess, and local outbox. |
| `consensus access-audit` | Owner-only view of recent invitation, enrollment, revocation, recovery, and name-change actions. |

Set alerts for sustained readiness failures, HTTP 5xx rates, context latency, and recurring full WebSocket capacity. As a starting point for a small pilot, alert on two minutes of readiness failures, more than 1% HTTP 5xx responses over ten minutes at meaningful traffic, and context p95 above one second. Review outbox failures during pilot check-ins. The server uses structured logs with route, status, request ID, and timing. `CONSENSUS_LOG_LEVEL` controls verbosity.

Load [`deploy/alerts.yaml`](../deploy/alerts.yaml) through Prometheus `rule_files`. Configure your blackbox readiness scrape with the job name `consensus-readiness`. The other rules use the app’s protected metrics endpoint.

`CONSENSUS_HTTP_LIMIT` sets the default per-IP HTTP request budget per minute and `CONSENSUS_MAX_SOCKETS` sets the per-process WebSocket cap. The defaults are 1,200 and 100 respectively. Provisioning, invitation redemption, and recovery have tighter per-IP limits. Behind a proxy, budgets apply to that proxy's IP unless `CONSENSUS_TRUST_PROXY` lists the specific trusted proxy IPs or CIDRs. Configure the proxy to set forwarded headers and restrict backend access accordingly.

Expired credentials and invitations and old usage samples are cleaned up periodically. Graph history and the audit trail remain in PostgreSQL. They should be included in the team's data handling and backup policy. Monitor storage growth and use an agreed retention period for backup archives.

## Client credentials and owner recovery

`CONSENSUS_CREDENTIAL_STORE=keychain` requires Windows Credential Manager, macOS Keychain, or a persistent Linux Secret Service. The default `auto` uses one when available and falls back to the checkout's local SQLite file on headless systems. Set `sqlite` explicitly for disposable CI sessions. `consensus doctor` shows which backend the checkout uses. When upgrading a legacy checkout, run it with `keychain` to migrate its device credential. Treat copies of its old SQLite database and backups as sensitive and rotate the old credential if you suspect exposure.

An owner should generate a recovery code before onboarding the team:

```sh
consensus recovery-code
```

Store the printed `cr1.` code in a team password manager with access for the recovery contact. Issuing a new code invalidates the previous one. If the owner loses access, open a full clone of the same repository, send the code to `consensus recover --stdin --agent codex --configure`, and restart the agent. In PowerShell 7:

```powershell
Read-Host 'Recovery code' -MaskInput | consensus.cmd recover --stdin --agent codex --configure
```

Recovery keeps the owner identity and revokes its previous device, dashboard, and agent credentials. It consumes the code. Generate a fresh code after recovery. Use **Dashboard → Workspace → Developers & agents** to revoke teammates' lost checkouts and generate new invitations as needed.

## Backups and restore

Enable scheduled, encrypted backups in the PostgreSQL provider and keep copies outside the application host. Set retention and point-in-time recovery based on how much data your team can afford to lose and how long it can wait for recovery. Take a backup before each upgrade. Practice restoring to a database separate from live traffic.

The repository includes scripts for a portable logical backup and restore. Supply the standard `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE`, and TLS variables for the database you intend to use. Provide credentials through your secret manager or the libpq password file. Use PostgreSQL client tools at least as new as the server major version and create the backup directory before running:

```sh
node scripts/database.mjs backup backups/consensus-2026-11-28.dump
PGDATABASE=consensus_restore node scripts/database.mjs restore backups/consensus-2026-11-28.dump
```

For a Linux host that manages backups itself, install Node and the PostgreSQL client tools on the host, clone this release in `/opt/consensus`, and copy [`consensus-backup.service`](../deploy/consensus-backup.service) and [`consensus-backup.timer`](../deploy/consensus-backup.timer) into `/etc/systemd/system`. Set the database and TLS variables in `/etc/consensus/backup.env` and store the libpq password file at `/etc/consensus/pgpass` with mode `0600`. Test with `sudo systemctl start consensus-backup.service`, then enable the daily schedule with `sudo systemctl enable --now consensus-backup.timer`. The service writes timestamped archives under its state directory. Replicate them to protected storage and enforce retention there.

The restore command requires an empty target database. It loads the archive in one transaction. Restore as the application database role or grant that role access to the restored schema before starting Consensus. Verify enrollment, a known entity's revisions, dashboard access and a new change in an isolated instance before redirecting traffic. After cutover, reopen dashboards and restart watchers. Each checkout can re-report its current committed files with `consensus scan --full`. Review `consensus outbox` and writes made after the backup cutoff. Use `consensus outbox retry <uuid>` once the cause of a failed delivery is resolved. Credentials created or revoked after the cutoff also need review.

## Upgrades and rollback

1. Record the running image digest and capture a PostgreSQL backup or provider restore point. Restore a copy to staging.
2. Deploy the target image to staging against that copy and run `consensus doctor`, the HTTPS smoke check, and an old-client smoke test. Schema migrations run transactionally at startup and use a PostgreSQL advisory lock to serialize migration attempts.
3. Deploy the same image to production and wait for readiness. Then upgrade the CLI clients. Existing `CONTEXTMESH_*` client variables are still read alongside `CONSENSUS_*`. If the old project configuration names the ContextMesh MCP server, remove that entry and its old hooks before running `consensus configure`.
4. If rollback is needed, use a previous image only when it supports the current database schema. Otherwise pause writes, restore the pre-upgrade database in a fresh instance, and point the previous image at it. Review changes made since the restore point and verify client compatibility before reopening the workspace. Older CLI releases that predate keychain support need fresh enrollment data if you downgrade the client itself.

The release workflow packages the tested CLI and publishes the exact container image that passed the deployment smoke test when a matching `v<version>` tag is pushed. Configure package visibility and restrict who can push release tags in your repository.
