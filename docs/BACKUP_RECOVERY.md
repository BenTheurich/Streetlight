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
docker compose exec -T web timeout -k 30 600 \
  node db/snapshots.mjs create /data/streetlight.db /data/snapshots
```

Keep `timeout` after `web`. Placed before `docker compose`, it stops only the client, and the backup
can keep running in the container. Here it stops the backup after 10 minutes, or kills it 30 seconds
later, and the command exits nonzero.

A stopped run can leave a `.streetlight-recovery-*` directory, or a `.db` file without a manifest, in
the snapshot directory. Both can contain readable church data and use disk space. Remove them by hand
after confirming that no backup is running.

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
docker compose exec -T web timeout -k 30 600 \
  node db/snapshots.mjs check /data/snapshots 26
```

This fails if there is no completed snapshot, or if the newest one is older than 26 hours, dated in
the future, altered, or invalid. The limit allows a daily run two hours of delay. The check must be
run by something that reports a nonzero exit; it sends no alert itself.

### What verification compares

`verify` and `check` both require:

- the database file's SHA-256 hash to match the manifest;
- SQLite integrity and foreign keys to pass;
- every table count and the full list of church IDs in the database to match the manifest;
- a manifest time in the exact UTC format that `create` writes, matching a generated filename.

To move a snapshot, move the `.db` and `.db.json` files together and keep their names. `verify` also
accepts an intact pair with a custom name, but cannot compare its time with the name. `check` ignores
custom names, so a renamed copy cannot count as a recent scheduled backup.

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

2. Verify the snapshot, restore it into a new file, and check the result. Continue only if every
   command succeeds and the `counts` printed by `verify` and `restore` are identical.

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

### Recover onto a replacement host

Use this after losing the host or its volume. Build the image and restore the secrets, but do not
start any service. Put the recovered `.db` and `.db.json` pair in `./recovered`, readable by UID 1000.

1. Verify the recovered pair, including its hash, counts, and church IDs. Stop if this fails. Do not
   restore from a pair that cannot be verified without Ben's approval.

   ```bash
   streetlight_snapshot=/recovered/REPLACE_WITH_SNAPSHOT.db
   docker compose run --rm --no-deps -v "$PWD/recovered:/recovered:ro" web \
     node db/snapshots.mjs verify "$streetlight_snapshot"
   ```

   Check that `createdAt` and `counts` are plausible for the last known backup.

2. Restore into the empty volume and check the result. `restore` refuses to overwrite a database.

   ```bash
   docker compose run --rm --no-deps -v "$PWD/recovered:/recovered:ro" web \
     node db/recovery.mjs restore "$streetlight_snapshot" /data/streetlight.db &&
   docker compose run --rm --no-deps web \
     node db/production-database.mjs check /data/streetlight.db
   ```

3. Compare the `counts` from steps 1 and 2. Start the app only if they are identical, then follow
   steps 4 and 5 of [Recover the database](#recover-the-database). Before the public
   smoke check, run `docker compose up -d --no-deps cloudflared`, but only when the old host can no longer serve the same tunnel.
4. Delete `./recovered` after Ben accepts the result. It contains readable church data.

Database backups exclude `deploy/.env.local` and `deploy/cloudflared-token`. Keep those recoverable
separately.

## Off-machine proposal (not active)

This section is a proposal for Ben to review. Nothing in it is approved, installed, or scheduled. The
retention periods and storage limits are suggested starting values.

Each day, `gb-dev` would create a verified local snapshot, then send that one snapshot and its
manifest with [restic](https://restic.readthedocs.io/) over Tailscale to a second machine Ben
controls. That machine
would run [rest-server](https://github.com/restic/rest-server) with `--append-only`, a login, and a
listener on its Tailscale address only.

### Encryption, keys, and access

- Restic encrypts data before it leaves `gb-dev`. The storage machine needs the repository password
  only to run checks, restores, or retention.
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

# Stop before writing if free space is below three database copies plus 5 GiB.
docker compose exec -T web sh -eu -c '
  database_kb=$(du -k /data/streetlight.db | cut -f1)
  free_kb=$(df -Pk /data | awk "NR == 2 { print \$4 }")
  needed_kb=$((database_kb * 3 + 5 * 1024 * 1024))
  if [ "$free_kb" -lt "$needed_kb" ]; then
    echo "Backup stopped: $free_kb KiB free, $needed_kb KiB required" >&2
    exit 1
  fi
'

# create verifies the finished pair and prints its path.
report=$(docker compose exec -T web timeout -k 30 600 \
  node db/snapshots.mjs create /data/streetlight.db /data/snapshots)
snapshot=$(printf '%s' "$report" | docker compose exec -T web \
  node -p 'JSON.parse(fs.readFileSync(0, "utf8")).snapshot')

docker run --rm --init \
  -v streetlight_data:/data:ro \
  -v /home/ben/.config/streetlight-backup:/secrets:ro \
  --env-file /home/ben/.config/streetlight-backup/rest-server.env \
  -e RESTIC_REPOSITORY=rest:http://SECOND_MACHINE:8000/streetlight \
  -e RESTIC_PASSWORD_FILE=/secrets/repository-password \
  --entrypoint timeout \
  restic/restic:PINNED_VERSION \
  -k 30 3600 restic backup --host gb-dev --tag streetlight "$snapshot" "$snapshot.json"
```

Send only the new pair. If each restic backup contained all of `/data/snapshots`, the newest backup
would still hold every old local snapshot. Expiring older restic backups would then remove none of
that data, and the 30-day limit below would have no effect.

A systemd timer with `Persistent=true` would run a missed job after the host returns. `rest-server.env`
would hold `RESTIC_REST_USERNAME` and `RESTIC_REST_PASSWORD`.

### Proposed retention and storage limits

No Streetlight command deletes a snapshot, and this proposal adds no automatic deletion. An operator
would review and run each removal.

| Copy | Keep | Remove |
|---|---|---|
| Local snapshots on `gb-dev` | The 3 newest verified pairs, once older pairs are confirmed off-machine | Older pairs, both files together |
| Encrypted restic backups | 30 days | Older backups, from the second machine only |
| Pre-deployment copies and `/data/replaced-<time>` | Until Ben accepts the deployment or recovery | By hand after acceptance |

- If off-machine copies are missing or the latest restore check failed, keep every local snapshot. Three
  local snapshots are not enough when they are the only backups.
- If the storage guard stops a job, treat that as a missed backup and alert. Free space or add storage;
  do not lower the guard or delete the only verified copy.
- Alert when the second machine has less than 20% free space. A full disk there also stops backups.

On the second machine, preview the 30-day policy against the local repository path:

```bash
restic forget --host gb-dev --tag streetlight --group-by host,tags --keep-within 30d --dry-run
```

`--group-by host,tags` is required. Restic groups by path by default, and each snapshot here has a
different filename, so each backup would form its own group and be kept. `--keep-within` counts back
from the newest backup in the group. Before removing anything, confirm that no backup is dated in the
future, because one would make valid backups look too old. After reviewing the preview, replace
`--dry-run` with `--prune`.

Thirty days also limits recovery: damage or a mistaken change found later may have no clean copy.
Church data removed from the live database can remain in backups until they expire and are pruned.

### Monitoring and restore drills

Run monitoring on the second machine so it also notices when `gb-dev` is down. Each day, restore the
latest backup into a new private directory and check it with a Streetlight checkout:

```bash
streetlight_drill=$(mktemp -d) &&
restic restore latest --host gb-dev --tag streetlight --target "$streetlight_drill" &&
node web/db/snapshots.mjs check "$streetlight_drill/data/snapshots" 26
```

This verifies the hash, counts, and church IDs of the off-machine copy, and fails if its snapshot is more
than 26 hours old. Remove the drill directory after the check because it contains readable data.

Alert on any nonzero exit, from either the backup or this check. A job that never starts has no exit
status, so the alert service must also expect a daily success message from each job and alert if one
is missing after 26 hours. On a missed backup, find the cause, run the job once by hand, and confirm
that this check passes.

Run `restic check --read-data-subset=10%` weekly. Each quarter, and before a real release, perform a
full restore drill: start a disposable instance from an off-machine copy, inspect church, packet, and
coverage records, and record the time taken. Do not connect that instance to the production hostname.

### Limits and decisions

- A daily schedule can lose up to a day of work, or more if failures go unnoticed.
- The two copies protect against one machine failing. If both are in one building, they do not cover a
  fire, theft, or other site-wide loss.
- Verification detects accidental damage and mismatched files. It does not prove authenticity because
  the manifest is stored beside the snapshot, and someone could change both together.
- Until Ben approves retention, keep every snapshot and monitor free space on both disks.
  For append-only repositories, restic recommends
  [`--keep-within` policies](https://restic.readthedocs.io/en/stable/060_forget.html#security-considerations-in-append-only-mode).

Before activation, Ben needs to choose the second machine, the acceptable data loss, retention and
storage limits, alert destination, and password custody. The first off-machine restore drill must pass
before the deferral is closed.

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
Windows runs failed with a SQLite error. Schedule snapshots in a quiet period, keep the in-container
`timeout`, and retry a failed run once.

## Local evidence

All checks used disposable synthetic databases on December 15, 2026.

- On Linux with Node.js 24.15, automated tests covered WAL backup and restore, overwrite refusal,
  corruption, foreign-key failure, blank and wrong databases, missed backups, and file modes.
- The real `start-production.sh` refused an empty data directory without creating a file, then started
  after explicit initialization. The test replaced the container paths, mount check, and Next.js server.
- A local restic 0.18.1 and rest-server 0.14.0 drill backed up a snapshot, rejected deletion with HTTP
  403, restored it, passed `check`, and completed the file replacement in recovery step 3. It predates
  the single-pair job and retention commands above, which have not been run.
- On Windows with Node.js 24.15, automated tests covered manifests that disagree with the database or
  filename, and moved or renamed pairs.

Docker was unavailable, so the container commands, Tailscale path, authenticated rest-server, timer,
and alerts remain untested. The drill used no login and ran on one machine.

From `web/`, rerun the tests with:

```bash
node --experimental-strip-types --import ./test/register-tsx.mjs --test \
  db/snapshots.test.mjs db/production-database.test.mjs db/recovery.test.mjs \
  lib/sqlite-persistence.test.ts
```

File-mode and startup tests are skipped on Windows and run in Linux CI.
