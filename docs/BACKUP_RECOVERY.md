# Database backup and recovery

Status, December 15, 2026: the commands below are implemented and tested with synthetic data only.
No schedule, off-machine copy, or alert is active, and nothing here has run against the pilot.
Ben's [pilot deferral](../PRODUCT.md#approved-pilot-architecture) still applies: until the
[proposal](#off-machine-proposal-not-active) is approved and tested, losing `gb-dev`'s storage can
lose all outreach history.

Live changes need Ben's authorization. Run host commands from `/home/ben/Projects/Streetlight`.
Commands that use `snapshots.mjs` or `production-database.mjs` need an image that contains them.

## Commands

| Task | Command inside the container, from `/app/web` |
|---|---|
| Create a verified snapshot | `node db/snapshots.mjs create <source.db> <snapshot-directory>` |
| Verify one snapshot | `node db/snapshots.mjs verify <snapshot.db>` |
| Check that the newest snapshot is recent and valid | `node db/snapshots.mjs check <snapshot-directory> <maximum-age-hours>` |
| Make a one-off copy | `node db/recovery.mjs backup <source.db> <new-copy.db>` |
| Restore into a new file | `node db/recovery.mjs restore <snapshot.db> <new-copy.db>` |
| Check that a database can start Streetlight | `node db/production-database.mjs check <database.db>` |
| Create an empty database for a new installation | `node db/production-database.mjs initialize <database.db>` |

From a repository checkout with Node.js 24.15 or later, use `web/db/` instead of `db/`. The
snapshot and recovery commands need no installed packages. Each command exits 0 on success and
1 on failure, with the reason on stderr. Snapshot and recovery commands print JSON.

### Create a snapshot

```bash
timeout 600 docker compose exec -T web \
  node db/snapshots.mjs create /data/streetlight.db /data/snapshots
```

This writes `streetlight-<UTC time>.db` and a matching `.db.json` manifest with the creation time,
SHA-256 hash, table counts, and church IDs. The manifest is written last, so a `.db` file without one
is incomplete and is ignored by `check`. A run includes committed WAL data and checks SQLite
integrity and foreign keys.

A snapshot is refused if:

- the source is missing, corrupt, not a Streetlight database, or has no churches;
- a church in the previous snapshot is missing;
- the migration or coverage-event count is lower than in the previous snapshot.

The last two catch a wrong, replaced, or rolled-back database. The first snapshot in a directory has
nothing to compare with, so review its counts. After an intentional restore to older data, use a new
snapshot directory and update the scheduled `create` and `check` paths.

No command overwrites or deletes a snapshot. Files are owner-only (mode 600), and a new snapshot
directory is mode 700. An existing directory keeps its mode.

### Detect a missed or bad backup

```bash
docker compose exec -T web node db/snapshots.mjs check /data/snapshots 26
```

This fails if there is no completed snapshot, or if the newest one is older than 26 hours, dated in
the future, altered, or invalid. The limit allows a daily run two hours of delay. The check must be
run by something that reports a nonzero exit; it sends no alert itself.

## Startup protection

A lost Docker volume is replaced by an empty one that still passes the `/data` mount check. Startup
now refuses a missing, blank, or unrelated database before it runs migrations. The container then
restarts repeatedly and stays unhealthy, with `Database is missing` or `not a usable Streetlight
database` in its log. Treat that as possible data loss and recover. Do not initialize.

Initialize only for a new installation with no prior data:

```bash
docker compose run --rm --no-deps web \
  node db/production-database.mjs initialize /data/streetlight.db
```

The command refuses to run if the database or any SQLite `-wal`, `-shm`, or `-journal` file exists.

The check cannot tell whether a valid Streetlight database is the right one. Compare church and
packet records after any recovery.

## Recover the database

Restoring loses every change made after the snapshot. Confirm the exact snapshot and get Ben's
authorization first.

1. Set the snapshot path and stop the app. Leave the volume in place.

   ```bash
   streetlight_snapshot=/data/snapshots/REPLACE_WITH_SNAPSHOT.db
   streetlight_stamp=$(date -u +%Y%m%dT%H%M%SZ)
   docker compose stop web
   ```

2. Verify the snapshot, restore it into a new file, and check the result. Review the printed counts.

   ```bash
   docker compose run --rm --no-deps web \
     node db/snapshots.mjs verify "$streetlight_snapshot" &&
   docker compose run --rm --no-deps web \
     node db/recovery.mjs restore "$streetlight_snapshot" "/data/restored-$streetlight_stamp.db" &&
   docker compose run --rm --no-deps web \
     node db/production-database.mjs check "/data/restored-$streetlight_stamp.db"
   ```

   A copy made with `recovery.mjs backup` has no manifest. Skip `verify` for it; `restore` still
   checks integrity and foreign keys.

3. Move the current database and its SQLite files aside together, then put the restored file in place.

   ```bash
   docker compose run --rm --no-deps web sh -eu -c '
     mkdir "/data/replaced-$1"
     for file in /data/streetlight.db /data/streetlight.db-wal \
       /data/streetlight.db-shm /data/streetlight.db-journal; do
       if [ -e "$file" ]; then mv -n "$file" "/data/replaced-$1/"; fi
     done
     mv -n "/data/restored-$1.db" /data/streetlight.db
     node db/production-database.mjs check /data/streetlight.db
   ' sh "$streetlight_stamp"
   ```

4. Start the app and run the public smoke check.

   ```bash
   docker compose up -d --no-deps --no-build --wait web &&
   docker compose exec -T web \
     node ../scripts/smoke-production.mjs https://streetlight.bentheurich.com
   ```

5. Sign in and compare churches, packets, and coverage with expectations. Keep
   `/data/replaced-<time>` until Ben accepts the result. Start a new snapshot directory.

Startup applies any migrations the snapshot lacks. If the snapshot is newer than the image, deploy a
matching image first.

For a replacement host, build the image and restore the secrets before starting. With an empty volume
and the recovered snapshot pair in `./recovered`, readable by UID 1000, run:

```bash
docker compose run --rm --no-deps -v "$PWD/recovered:/recovered:ro" web \
  node db/recovery.mjs restore /recovered/REPLACE_WITH_SNAPSHOT.db /data/streetlight.db
```

Database backups exclude `deploy/.env.local` and `deploy/cloudflared-token`. Keep those recoverable
separately.

## Off-machine proposal (not active)

Each day, `gb-dev` would create and check a local snapshot, then send `/data/snapshots` with
[restic](https://restic.readthedocs.io/) over Tailscale to a second machine Ben controls. That machine
would run [rest-server](https://github.com/restic/rest-server) with `--append-only`, a login, and a
listener on its Tailscale address only.

### Encryption, keys, and access

- Restic encrypts data before it leaves `gb-dev`. The storage machine needs the repository password
  only to run checks or restores.
- [Losing the repository password makes the backup unrecoverable](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html).
  Keep it in Ben's password manager and in one offline copy, not only on `gb-dev`.
- Store the password and server login in separate mode-600 files on `gb-dev`, outside Git.
- `gb-dev` could add and read backups but not delete them. Deletion would happen directly on the
  second machine. Someone who controls `gb-dev` could still read old backups or add misleading ones.
- Use disk encryption on both machines. Local snapshots and restored copies are not encrypted by
  Streetlight and contain church and administrator data.

### Daily job

This example has not been run. Choose and pin a restic image version during setup. It reads the
existing volume, so `compose.yaml` does not change:

```bash
set -eu
cd /home/ben/Projects/Streetlight
timeout 600 docker compose exec -T web \
  node db/snapshots.mjs create /data/streetlight.db /data/snapshots
docker compose exec -T web node db/snapshots.mjs check /data/snapshots 1
docker run --rm \
  -v streetlight_data:/data:ro \
  -v /home/ben/.config/streetlight-backup:/secrets:ro \
  --env-file /home/ben/.config/streetlight-backup/rest-server.env \
  -e RESTIC_REPOSITORY=rest:http://SECOND_MACHINE:8000/streetlight \
  -e RESTIC_PASSWORD_FILE=/secrets/repository-password \
  restic/restic:PINNED_VERSION \
  backup --host gb-dev --tag streetlight /data/snapshots
```

A systemd timer with `Persistent=true` would run a missed job after the host returns. `rest-server.env`
would hold `RESTIC_REST_USERNAME` and `RESTIC_REST_PASSWORD`.

### Monitoring and restore drills

Run monitoring on the second machine so it also notices when `gb-dev` is down. Each day, restore the
latest backup into a new private directory and check it with a Streetlight checkout:

```bash
streetlight_drill=$(mktemp -d) &&
restic restore latest --host gb-dev --tag streetlight --target "$streetlight_drill" &&
node web/db/snapshots.mjs check "$streetlight_drill/data/snapshots" 26
```

Alert on any nonzero exit. Also confirm that the monitoring job itself ran. Remove the drill directory
after the check because it contains readable data.

Run `restic check --read-data-subset=10%` weekly. Each quarter, and before a real release, perform a
full restore drill: start a disposable instance from an off-machine copy, inspect church, packet, and
coverage records, and record the time taken. Do not connect that instance to the production hostname.

### Limits and decisions

- A daily schedule can lose up to a day of work, or more if failures go unnoticed.
- The two copies protect against one machine failing. If both are in one building, they do not cover a
  fire, theft, or other site-wide loss.
- The hash detects accidental damage. It does not prove authenticity because the manifest is stored
  beside the snapshot.
- Nothing deletes old snapshots, so both disks need space monitoring until a retention policy exists.
  For append-only repositories, restic recommends
  [`--keep-within` policies](https://restic.readthedocs.io/en/stable/060_forget.html#security-considerations-in-append-only-mode).

Before activation, Ben needs to choose the second machine, the acceptable data loss, retention, alert
destination, and password custody. The first off-machine restore drill must pass before the deferral
is closed.

## Writes during a backup

Application connections previously failed immediately when a backup held the database. They now wait
up to 5 seconds. The wait blocks that server process, so other requests pause too.

Local Linux test: a synthetic database of about 60 MB, with one process attempting a write about every
0.3 seconds during `recovery.mjs backup`, six runs per setting.

| Busy timeout | Writes succeeded | Writes failed |
|---|---:|---:|
| None (previous behavior) | 7 | 17 |
| 5 seconds | 14 | 0 |

The longest write took about 1.1 seconds with the new setting. An earlier run on a busier disk with a
2-second limit had one failure, so 5 seconds was chosen. Slower storage or a larger database could
still exceed it.

SQLite restarts an online backup when another process changes the source. Under a synthetic load of
about 40 attempted writes per second, backups often failed to finish within 20 seconds, and two
Windows runs failed with a SQLite error. Schedule snapshots in a quiet period, keep the external
`timeout`, and retry a failed run once.

## Local evidence

All checks used disposable synthetic databases on December 15, 2026.

- On Linux with Node.js 24.15, automated tests covered WAL backup and restore, overwrite refusal,
  corruption, foreign-key failure, blank and wrong databases, missed backups, and file modes.
- The real `start-production.sh` refused an empty data directory without creating a file, then started
  after explicit initialization. The test replaced the container paths, mount check, and Next.js server.
- A local restic 0.18.1 and rest-server 0.14.0 drill backed up a snapshot, rejected deletion with HTTP
  403, restored it, passed `check`, and completed the file replacement in recovery step 3.

Docker was unavailable, so the container commands, Tailscale path, authenticated rest-server, timer,
and alerts remain untested. The drill used no login and ran on one machine.

From `web/`, rerun the tests with:

```bash
node --experimental-strip-types --import ./test/register-tsx.mjs --test \
  db/snapshots.test.mjs db/production-database.test.mjs db/recovery.test.mjs \
  lib/sqlite-persistence.test.ts
```

File-mode and startup tests are skipped on Windows and run in Linux CI.
