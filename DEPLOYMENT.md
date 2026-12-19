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

Before the next deployment, the host checkout is `main` at `85debcd`, deployed on December 19, 2026,
with one intentional local change: the `cloudflared` image digest in `compose.yaml`.

| Source | `cloudflare/cloudflared` digest |
|---|---|
| Committed at `85debcd` | `sha256:51c9cefcb4569df44e1ad403ab1d3d8065aa8e84339bcfc6aee75502e1140339` |
| Host override | `sha256:c6c7ae1d5dfdcb094ad344ed68ccffc26635c9c6be80965664c33baf064b0515` |

Preserve the override. Do not stash, reset, or commit it on the host. Update this section after each
accepted deployment.

## Use Bash on the host

The login shell on `gb-dev` is fish, and the command blocks in this guide need Bash. After connecting,
start Bash and check it. Do this in every new SSH session, including for rollback:

```text
bash
[ -n "$BASH_VERSION" ] && echo "OK bash $BASH_VERSION"
```

## Redeploy an application change

Test the change locally with `pnpm check`, commit it, push it, and confirm CI passes on `main`.
CI does not deploy. Documentation-only changes need no image rebuild.

Run the host steps in one Bash session, in order. Each gating block prints an `OK` line when it
succeeds. Stop if that line is missing.

### 1. Check the target without changing the host

Set `streetlight_target` to the full 40-character commit SHA proposed for release. On `gb-dev`:

```bash
cd /home/ben/Projects/Streetlight
streetlight_target=REPLACE_WITH_FULL_COMMIT_SHA
streetlight_before=$(git rev-parse HEAD)

streetlight_override_ok() {
  [ "$(git --no-optional-locks status --porcelain)" = " M compose.yaml" ] &&
  git show HEAD:compose.yaml |
    sed 's/51c9cefcb4569df44e1ad403ab1d3d8065aa8e84339bcfc6aee75502e1140339/c6c7ae1d5dfdcb094ad344ed68ccffc26635c9c6be80965664c33baf064b0515/' |
    cmp - compose.yaml
}

[ "$(git branch --show-current)" = main ] &&
streetlight_override_ok &&
[ "$(git ls-remote origin refs/heads/main | cut -f1)" = "$streetlight_target" ] &&
echo "OK host $streetlight_before, target $streetlight_target"
```

This requires `main`, the exact digest override with no other change, and a target equal to GitHub's
`main`. It fetches nothing.

In the development checkout that contains the target, review what will ship. Use the host SHA printed
above as `BEFORE`:

```bash
git --no-optional-locks log --oneline BEFORE..TARGET
git --no-optional-locks diff --stat BEFORE TARGET
git --no-optional-locks diff --name-only BEFORE TARGET -- web/db/migrations compose.yaml
```

If `compose.yaml` is listed, stop and agree with Ben how to carry the override forward.

Run the [read-only diagnostics](#read-only-diagnostics) on the host. Resolve low disk space, an
unhealthy service, or an active import before continuing.

### 2. Get approval

Before approval, do not fetch, tag, build, take a snapshot, or contact users. Give Ben the target SHA,
changes, migrations, and diagnostics, and ask for each of these:

- **Deploy:** fetch and build that SHA on `gb-dev`, then replace `web` with a brief interruption.
- **Source check:** run the new image once in a disposable container that reads public map data.
- **Live snapshot:** write a readable copy of all church data to `/data/snapshots`. This needs its own
  explicit approval. If Ben declines it, confirm that he still wants to deploy without one.
- **Pause:** who asks administrators to stop work, and when.

Approval does not cover `cloudflared`, secrets, provider settings, or a different SHA.

### 3. Retain the running image and build

Run the first block once per deployment. Rerunning it after replacement would overwrite the rollback
image with the new one.

```bash
streetlight_old_image=$(docker inspect --format '{{.Image}}' "$(docker compose ps -q web)") &&
docker image tag "$streetlight_old_image" streetlight:previous &&
[ "$(docker image inspect --format '{{.Id}}' streetlight:previous)" = "$streetlight_old_image" ] &&
echo "OK rollback image $streetlight_old_image"
```

Record that image ID outside the SSH session. Then fetch, recheck the target, advance, and build:

```bash
git fetch origin main &&
[ "$(git rev-parse origin/main)" = "$streetlight_target" ] &&
git merge-base --is-ancestor "$streetlight_before" "$streetlight_target" &&
git diff --quiet "$streetlight_before" "$streetlight_target" -- compose.yaml &&
streetlight_override_ok &&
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

The old app keeps running. `streetlight:pilot` now names the new image, so do not run
`docker compose up` before step 6. If you stop before then, run
`docker image tag streetlight:previous streetlight:pilot`.

### 4. Check the map source with the new image

This container has no production volume, secrets, or tunnel, and is removed when it exits:

```bash
streetlight_started=$SECONDS
docker run --rm --init --cap-drop ALL --security-opt no-new-privileges:true \
  "$streetlight_new_image" timeout -k 30 600 \
  /opt/importer/bin/python importer/overture_import.py --check-source
streetlight_source_status=$?
echo "Source check: exit $streetlight_source_status after $((SECONDS - streetlight_started)) seconds"
[ "$streetlight_source_status" -eq 0 ] && echo "OK source check"
```

Continue only on `OK source check`, and record the duration. Exit 1 usually means `AT RISK`; see
[what each result means](ENVIRONMENTS.md#check-the-source). Exit 124 or 137 normally means the check
hit the 10-minute ceiling.

Release selection stops itself after 3 minutes. The ceiling also covers DuckDB's extension download,
which has no limit of its own. A real import repeats this work in a new container and must finish
everything within 15 minutes. On December 19, 2026, a four-mile pilot import from the deployed image
took 120 seconds on this host, and the source check took 15 seconds. Without the file index the same
import took 1,090 seconds, over the limit; see the
[measurements](docs/benchmarks/2026-12-19-import-file-index.md). If this check takes several minutes,
investigate the cause and rerun it before replacing `web`, because real imports may time out.

### 5. Take the approved snapshot

Skip this step unless Ben approved the live snapshot. After the agreed pause, rerun the
[job count](#read-only-diagnostics) and continue only when no import or PDF is active.

```bash
docker run --rm --init --network none --cap-drop ALL --security-opt no-new-privileges:true \
  --mount type=volume,source=streetlight_data,target=/data \
  "$streetlight_new_image" timeout -k 30 600 \
  node db/snapshots.mjs create /data/streetlight.db /data/snapshots &&
echo "OK snapshot"
```

The new image runs only the snapshot tool here: it starts no app or migration and has no secrets or
network. The old app stays up, but `696e295` does not wait for a locked database, so a save during
the snapshot can fail.

Record the printed `snapshot` path and review its `counts`. The tool includes committed WAL data,
checks integrity and foreign keys, and writes mode-600 files. Do not use the copy tool in the
`696e295` image: it predates those private file modes. The snapshot shares a disk with the live
database; see [backup and recovery](docs/BACKUP_RECOVERY.md) for its limits and for cleanup after a
stopped run.

### 6. Replace only `web`

```bash
[ "$streetlight_source_status" = 0 ] &&
[ "$(docker image inspect --format '{{.Id}}' streetlight:pilot)" = "$streetlight_new_image" ] &&
docker compose up -d --no-deps --no-build --wait web &&
[ "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q web)")" = "$streetlight_new_image" ] &&
docker compose exec -T web node ../scripts/smoke-production.mjs http://127.0.0.1:3000 &&
docker compose exec -T web \
  node ../scripts/smoke-production.mjs https://streetlight.bentheurich.com &&
echo "OK deployed $streetlight_target as $streetlight_new_image"
```

Startup applies pending migrations without seeding and keeps the data volume. If a command fails after
`up` starts, or `up` has not returned after 5 minutes, follow
[roll back a failed replacement](#roll-back-a-failed-replacement).

### 7. Accept and record

Region Setup tabs opened before the first release containing `1630d19` must be reloaded before saving.
The new server refuses saves from the old page with HTTP 409. Reloading discards unsaved edits in that
tab. Include this in the handoff to Ben; this guide does not authorize messaging administrators.

Open the public app and verify sign-in and the changed workflow. Run the read-only diagnostics again,
then record the target SHA, old and new image IDs, source-check duration, snapshot path, and check
results in the task handoff. Keep `streetlight:previous` and the snapshot until Ben accepts the
deployment.

## Roll back a failed replacement

An image rollback keeps the current database, including migrations the new version applied. Confirm
that the previous application works with that schema, using the migration list from step 1. Commits
`696e295` and `3c7e6b9` have the same migrations. If the schema is incompatible, stop and follow
[database recovery](docs/BACKUP_RECOVERY.md). Replacing live data needs Ben's separate approval and
loses changes made after the snapshot.

In Bash, review the failed container's state and recent logs first, because recreating it deletes them.
This block only reads from Docker and prints masked output in the session:

```bash
[ -n "$BASH_VERSION" ] && cd /home/ben/Projects/Streetlight &&
streetlight_failed=$(docker compose ps -aq web) && [ -n "$streetlight_failed" ] &&
(
  set -o pipefail
  {
    docker inspect --format '{{.Image}} status={{.State.Status}} restarts={{.RestartCount}} oom={{.State.OOMKilled}} exit={{.State.ExitCode}}' \
      "$streetlight_failed" &&
    docker logs --timestamps --tail=200 "$streetlight_failed"
  } 2>&1 | sed -E \
    -e 's/[[:alnum:]._%+-]+@[[:alnum:].-]+/[email]/g' \
    -e 's/(sk_|AIza|eyJ)[[:alnum:]_.-]+/[secret]/g' \
    -e 's#(https?://[^[:space:]?"]+)\?[^[:space:]"]*#\1?[query]#g' \
    -e 's/([^0-9:]|[^0-9]:)-?[0-9]{1,3}\.[0-9]{4,}/\1[number]/g'
) && echo "OK state and logs read"
```

Do not redirect the output to a file or pipe it to `tee` on the host. The masks cover emails, common key
formats, URL queries, and coordinates; names and street addresses can remain, so do not copy log lines
elsewhere. Off the host, record only the image ID, state values, exit code, and a short description of
the failure without church data.

The `OK` line means that the state, logs, and masking commands all succeeded. It does not mean the
logs explain the failure. If it is missing, fix the read and rerun the block. Do not recreate the
container until you have ruled out the database errors below.

If the log says `Database is missing` or `not a usable Streetlight database`, do not roll back.
Image `696e295` lacks that startup check and could create a blank database. Follow
[database recovery](docs/BACKUP_RECOVERY.md).

Set the exact image ID recorded in step 3, then roll back:

```bash
streetlight_old_image=REPLACE_WITH_RECORDED_IMAGE_ID

[ -n "$BASH_VERSION" ] &&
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
The Git checkout stays at the failed target. Record that difference, and do not rebuild until the
failure is understood.

**After a rollback to `696e295`, do not save Region Setup until a fixed release is deployed.** That
image requests only Overture `2026-10-21.0`, which is
[expected to be removed around December 20, 2026](ENVIRONMENTS.md#overture-releases). Its older
section-matching rules can also move packet reservations and coverage to the wrong street section
during a refresh. Tell Ben, who decides whether and how to warn administrators.

## Read-only diagnostics

These commands do not change the checkout, containers, or database. Run them in
[Bash](#use-bash-on-the-host) from `/home/ben/Projects/Streetlight`.

Disk space, Docker usage, and database file sizes:

```bash
df -h /
docker compose exec -T web df -h /data
docker system df
docker compose exec -T web sh -c 'du -sh /data; ls -lh /data'
```

The host user cannot run `df` on `/var/lib/docker` (`Permission denied`). `df -i /` adds inode use where
the filesystem reports it; missing or zero totals mean it is unavailable, not that inodes have run out.

Import job counts and the latest heartbeat for each status:

```bash
docker compose exec -T web node -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.env.STREETLIGHT_DATABASE_PATH, { readOnly: true });
console.table(db.prepare("SELECT status, COUNT(*) AS jobs, MAX(heartbeat_at) AS latest_heartbeat_utc FROM territory_import_jobs GROUP BY status").all());
'
docker compose top web
```

An empty table means no import jobs are recorded. A `queued` job, or a `running` job with a heartbeat in
the last minute, is active. After a restart, an older `running` row can remain until an administrator's
import status is next read. PDF requests have no job record; a Chromium process in `top` indicates one
in progress.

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

The map-source check is not a read-only diagnostic because DuckDB downloads extensions into the
container. Run it only as the approved [disposable check](#4-check-the-map-source-with-the-new-image).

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

Other `web` output, including startup errors and logs from older images, can contain application
details. Redact it before sharing.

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
