# Streetlight operations

Start here for the live pilot. Phase 12 was approved on September 7, 2026. Provider setup and
verification history are in the [Phase 12 record](docs/PHASE_12_DEPLOYMENT_REVIEW.md).
Read [ENVIRONMENTS.md](ENVIRONMENTS.md#phase-12-production-configuration) before changing credentials
or provider settings. Agents need Ben's authorization for live changes; a documentation or status
request does not authorize a deployment.

| Item | Location |
|---|---|
| Public app | <https://streetlight.bentheurich.com> |
| Host and checkout | SSH through Tailscale with `ssh gb-dev`; `/home/ben/Projects/Streetlight` |
| Services | Root `compose.yaml`: `web` runs Next.js, the importer, and PDF rendering; `cloudflared` routes to `http://web:3000` |
| Database | Docker volume `streetlight_data`, mounted at `/data`; database `/data/streetlight.db` |
| Production secrets | Host checkout: ignored `deploy/.env.local` and `deploy/cloudflared-token`, mode 600; never print or commit their contents |
| Backup and database recovery | [docs/BACKUP_RECOVERY.md](docs/BACKUP_RECOVERY.md) |

Keep `gb-dev` on AC power and online. The application has no published host port. Preserve the
private tunnel origin, the root and `www` portfolio DNS records, and other services on the host.

## Recorded host state

Before the next deployment, the host checkout is `main` at `696e295` with one intentional local
change: the `cloudflared` image digest in `compose.yaml`.

| Source | `cloudflare/cloudflared` digest |
|---|---|
| Committed at `696e295` | `sha256:51c9cefcb4569df44e1ad403ab1d3d8065aa8e84339bcfc6aee75502e1140339` |
| Host override | `sha256:c6c7ae1d5dfdcb094ad344ed68ccffc26635c9c6be80965664c33baf064b0515` |

Preserve the override. Do not stash, reset, or commit it on the host. Update this section after each
accepted deployment.

## Redeploy an application change

Test the change locally with `pnpm check`, commit it, push it, and confirm CI passes on `main`.
CI does not deploy. Documentation-only changes need no image rebuild.

Run every step in one Bash session on `gb-dev`, in order. Each block prints an `OK` line when it
succeeds. Stop if that line is missing.

### 1. Validate the target

Set `streetlight_target` to the full 40-character commit SHA proposed for release. This step updates
only the `origin/main` reference; it does not change the checkout, images, or containers.

```bash
cd /home/ben/Projects/Streetlight
streetlight_target=REPLACE_WITH_FULL_COMMIT_SHA
streetlight_before=$(git rev-parse HEAD)

streetlight_override_ok() {
  [ "$(git status --porcelain)" = " M compose.yaml" ] &&
  git show HEAD:compose.yaml |
    sed 's/51c9cefcb4569df44e1ad403ab1d3d8065aa8e84339bcfc6aee75502e1140339/c6c7ae1d5dfdcb094ad344ed68ccffc26635c9c6be80965664c33baf064b0515/' |
    cmp - compose.yaml
}

git fetch origin main &&
[ "$(git branch --show-current)" = main ] &&
streetlight_override_ok &&
[ "$(git rev-parse --verify "$streetlight_target^{commit}")" = "$streetlight_target" ] &&
[ "$(git rev-parse origin/main)" = "$streetlight_target" ] &&
git merge-base --is-ancestor "$streetlight_before" "$streetlight_target" &&
git diff --quiet "$streetlight_before" "$streetlight_target" -- compose.yaml &&
echo "OK target $streetlight_target"
```

The checks require `main`, the exact digest override and no other change, a target equal to
`origin/main`, and an unchanged committed `compose.yaml`. If the target changes `compose.yaml`,
stop and agree with Ben how to carry the override forward.

Review what will ship, including any migrations:

```bash
git log --oneline "$streetlight_before..$streetlight_target"
git diff --stat "$streetlight_before" "$streetlight_target"
git diff --name-only "$streetlight_before" "$streetlight_target" -- web/db/migrations
```

Run the [read-only diagnostics](#read-only-diagnostics). Resolve low disk space, an unhealthy service,
or an active import before continuing.

### 2. Get approval

Give Ben the exact target SHA, the changes and migrations above, the diagnostics, and the expected
brief interruption. Continue only after Ben approves deploying that SHA to `web`. Approval does not
cover `cloudflared`, secrets, provider settings, or a different SHA.

### 3. Retain the running image and build

Run the first block once per deployment. Rerunning it after replacement would overwrite the rollback
image with the new one.

```bash
streetlight_old_image=$(docker inspect --format '{{.Image}}' "$(docker compose ps -q web)") &&
docker image tag "$streetlight_old_image" streetlight:previous &&
[ "$(docker image inspect --format '{{.Id}}' streetlight:previous)" = "$streetlight_old_image" ] &&
echo "OK rollback image $streetlight_old_image"
```

Record that image ID outside the SSH session. Then advance the checkout and build:

```bash
git merge --ff-only "$streetlight_target" &&
[ "$(git rev-parse HEAD)" = "$streetlight_target" ] &&
streetlight_override_ok &&
docker compose config --quiet &&
docker compose build --build-arg STREETLIGHT_REVISION="$streetlight_target" web &&
streetlight_new_image=$(docker image inspect --format '{{.Id}}' streetlight:pilot) &&
[ "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' \
  "$streetlight_new_image")" = "$streetlight_target" ] &&
echo "OK built $streetlight_new_image from $streetlight_target"
```

The old app keeps running during the build. `streetlight:pilot` now names the new image, so do not run
`docker compose up` for any other reason. If you stop here, run
`docker image tag streetlight:previous streetlight:pilot`.

### 4. Take the preflight snapshot

Ask administrators to pause work. Rerun the [job count](#read-only-diagnostics) and continue only when
no import or PDF is active. Take the snapshot after the build so it is close to the replacement and
precedes any migration:

```bash
streetlight_snapshot="/data/pre-deploy-$(date -u +%Y%m%dT%H%M%SZ).db" &&
timeout 600 docker compose exec -T web node db/recovery.mjs backup \
  /data/streetlight.db "$streetlight_snapshot" &&
echo "OK snapshot $streetlight_snapshot"
```

The tool includes committed WAL data, checks integrity and foreign keys, and refuses to overwrite a
file. Confirm the output contains `"integrity": "ok"`. The running `696e295` image has only this copy
command; later images also provide `snapshots.mjs`, which adds a verifiable manifest. This copy shares a disk with the live database.
See [backup and recovery](docs/BACKUP_RECOVERY.md) for off-machine protection and retention.

### 5. Replace only `web`

```bash
docker compose up -d --no-deps --no-build --wait web &&
[ "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q web)")" = "$streetlight_new_image" ] &&
docker compose exec -T web node ../scripts/smoke-production.mjs http://127.0.0.1:3000 &&
docker compose exec -T web \
  node ../scripts/smoke-production.mjs https://streetlight.bentheurich.com &&
echo "OK deployed $streetlight_target as $streetlight_new_image"
```

Startup applies pending migrations without seeding and keeps the data volume. If any command fails,
follow [roll back a failed replacement](#roll-back-a-failed-replacement).

### 6. Accept and record

Open the public app and verify sign-in and the changed workflow. Run the read-only diagnostics again,
then record the target SHA, old and new image IDs, snapshot path, and check results in the task
handoff. Keep `streetlight:previous` and the snapshot until Ben accepts the deployment.

## Roll back a failed replacement

An image rollback keeps the current database, including migrations the new version applied. First
confirm that the previous application works with that schema; use the migration list from step 1. If
it does not, stop and follow [database recovery](docs/BACKUP_RECOVERY.md). Replacing live data needs
Ben's separate approval and loses changes made after the snapshot.

Set the old image ID again if the SSH session changed:

```bash
cd /home/ben/Projects/Streetlight
streetlight_old_image=REPLACE_WITH_RECORDED_IMAGE_ID

[ "$(docker image inspect --format '{{.Id}}' streetlight:previous)" = "$streetlight_old_image" ] &&
docker image tag streetlight:previous streetlight:pilot &&
docker compose up -d --no-deps --no-build --force-recreate --wait web &&
[ "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q web)")" = "$streetlight_old_image" ] &&
docker compose exec -T web node ../scripts/smoke-production.mjs http://127.0.0.1:3000 &&
docker compose exec -T web \
  node ../scripts/smoke-production.mjs https://streetlight.bentheurich.com &&
echo "OK rolled back to $streetlight_old_image"
```

The rollback is verified only when the final `OK` line appears and sign-in works. If the tag does not
match the recorded ID, do not deploy it; find the recorded ID with `docker image ls --no-trunc`.
Rollback does not change the Git checkout or runtime settings. Record that the running image differs
from the checkout, and do not rebuild until the failure is understood.

## Read-only diagnostics

These commands do not change the checkout, containers, or database. Run them from
`/home/ben/Projects/Streetlight`.

Disk space and inodes on the Docker filesystem, Docker usage, and database file sizes:

```bash
df -h "$(docker info --format '{{.DockerRootDir}}')"
df -i "$(docker info --format '{{.DockerRootDir}}')"
docker system df
docker compose exec -T web sh -c 'du -sh /data; ls -lh /data'
```

Import job counts and the latest heartbeat for each status:

```bash
docker compose exec -T web node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.STREETLIGHT_DATABASE_PATH, { readOnly: true });
console.table(db.prepare("SELECT status, COUNT(*) AS jobs, MAX(heartbeat_at) AS latest_heartbeat_utc FROM territory_import_jobs GROUP BY status").all());
'
docker compose top web
```

An empty table means no import jobs are recorded. A `queued` job, or a `running` job with a heartbeat in the last minute, is active. After a restart, an
older `running` row can remain until an administrator's import status is next read. PDF requests have no
job record; a Chromium process in `top` indicates one in progress.

Status, restart count, out-of-memory state, and start time:

```bash
docker inspect --format '{{.Name}} status={{.State.Status}} restarts={{.RestartCount}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}} started={{.State.StartedAt}}' \
  $(docker compose ps -aq)
```

`RestartCount` covers automatic restarts of the current container and resets when it is recreated.

Image identity and source revision:

```bash
docker inspect --format '{{.Image}} {{index .Config.Labels "org.opencontainers.image.revision"}}' \
  "$(docker compose ps -q web)"
docker image inspect --format '{{.Id}}' streetlight:pilot
docker inspect --format '{{.Config.Image}}' "$(docker compose ps -q cloudflared)"
git rev-parse HEAD
```

The container and `streetlight:pilot` IDs should match outside a deployment. Images built before the
revision label was added show no revision, so the checkout alone does not prove what they contain. A
value of `unknown` means the build argument was omitted. The last image value should contain the host
override digest.

Health configuration and recent results:

```bash
docker inspect --format '{{json .Config.Healthcheck}}' "$(docker compose ps -q web)"
docker inspect --format '{{.State.Health.Status}} failures={{.State.Health.FailingStreak}}{{range .State.Health.Log}}{{println}}{{.End}} exit={{.ExitCode}}{{end}}' \
  "$(docker compose ps -q web)"
```

Compose sets no interval, timeout, or retry values, so Docker uses its defaults: every 30 seconds,
30-second timeout, unhealthy after three consecutive failures. Docker does not restart a container
only because it is unhealthy. `/api/health` proves that Next.js responds and can read the database. It
does not check sign-in, maps, imports, PDFs, backups, or free disk space.

Tunnel and public path:

```bash
docker compose logs --tail=50 cloudflared
docker compose exec -T web node ../scripts/smoke-production.mjs http://127.0.0.1:3000
docker compose exec -T web \
  node ../scripts/smoke-production.mjs https://streetlight.bentheurich.com
```

The smoke command requires HTTP 200 with exactly `{"status":"ok"}`, rejects redirects, and stops after
30 seconds. If local health passes and public health fails, check the tunnel, Cloudflare, DNS, and host
connectivity.

Import source availability, in releases whose importer supports `--check-source`:

```bash
docker compose exec -T web /opt/importer/bin/python importer/overture_import.py --check-source
```

This contacts the public map-data source and starts no import. It ends with `OK`, or exits 1 with
`AT RISK` when no release can be selected, imports are using an older fallback, or the selected release
is aging. Read the warnings to tell which. An older image rejects the option with a usage error, which
says nothing about the source.

## Route failure logs

Unexpected failures in packet proposals, finalization, PDF downloads, reconciliation, and Coverage
write one JSON line to the `web` log:

```bash
docker compose logs --since=24h --timestamps --no-log-prefix web | grep '"event":"route_failure"'
```

No output from `grep` means no matching line in the retained logs. Each line contains a fixed
`operation` and one `category`; it contains no error message, church data, or request data.

| Category | First check |
|---|---|
| `database` | Disk space, database health, and recent migrations |
| `filesystem` | Disk space, `/data` permissions, and image contents |
| `map_rendering` | Map tile access, Chromium, memory, and out-of-memory state |
| `unexpected` | Reproduce with disposable local data; the log deliberately omits the error |

Expected rejections, such as invalid input, stale proposals, and empty downloads, are not logged. These
lines do not send alerts, and no monitoring service is configured.

Other `web` output, including startup errors and logs from older images, can contain application details. Redact it
before sharing.

## Configuration changes

Edit runtime secrets only in the host's `deploy/.env.local`, retaining mode 600. Apply them with
`docker compose up -d --no-deps --no-build --force-recreate --wait web`, then run the public smoke
command. `docker compose restart` does not load changed environment settings.

Changes to `NEXT_PUBLIC_WORKOS_REDIRECT_URI` require matching build and runtime values in
`compose.yaml`, matching WorkOS settings, and a rebuild. Normal application fixes require no new
Google keys, WorkOS organizations, invitations, or Cloudflare tunnel setup.

## Troubleshooting

- If `web` is unhealthy, inspect `docker compose logs --tail=100 web` for startup, migration, storage,
  or configuration errors.
- If sign-in returns to `0.0.0.0:3000`, check the public callback URL at build and runtime. The
  callback route must pass it as AuthKit's `baseURL`.
- Use `docker compose config --quiet` for validation. The unfiltered command can print resolved secrets.

## Recover after a host restart

Docker and Tailscale are configured to start at boot, and both services use `unless-stopped`.
Containers that were running should return automatically. Confirm AC power and network access, connect
with `ssh gb-dev`, then check:

```bash
systemctl is-active docker tailscaled
cd /home/ben/Projects/Streetlight
docker volume inspect streetlight_data --format '{{.Name}} {{.Mountpoint}}'
docker compose ps -a
```

If the volume is missing, stop. Compose would create an empty replacement, and older images would
initialize a blank database in it. Follow [backup and recovery](docs/BACKUP_RECOVERY.md).

If the volume and containers exist but a container is stopped, inspect its logs and get authorization
to start it. `start` reuses the existing containers and images:

```bash
docker compose start web
docker compose start cloudflared
```

Run the diagnostics and verify public sign-in. A restart interrupts an active import. The saved
territory remains, and an administrator can retry once the import is shown as interrupted. If the host
or its disk cannot be recovered, use the backup and recovery guide.

Never run `docker compose down -v`, prune the data volume, copy the running database with plain `cp`,
or seed production.

## Pilot limits

Scheduled and off-machine backups remain deferred by Ben. A snapshot on `/data` does not protect
against losing `gb-dev`; configure backups and prove off-machine recovery before a real release.
Support links use `bentheurich@gmail.com`. Preserve the approved Google quotas, project budget
alerts, server-key restriction exception, and public-request limit documented in
[production configuration](ENVIRONMENTS.md#phase-12-production-configuration).
