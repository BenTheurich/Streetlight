import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { migrateDatabase, openDatabase } from './migrate.mjs';
import { copyDatabase } from './recovery.mjs';
import { seedDatabase } from './seed.mjs';
import { checkLatestSnapshot, createSnapshot, verifySnapshot } from './snapshots.mjs';

const hour = 3_600_000;
const start = new Date('2026-01-01T00:00:00.000Z');
const after = (hours) => new Date(start.getTime() + hours * hour);

function fixture(t, { seeded = true } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'streetlight-snapshots-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.db');
  const database = openDatabase(source);
  migrateDatabase(database);
  if (seeded) seedDatabase(database, { authOrganizationId: 'org_snapshot_test' });
  database.close();
  return { directory, source, snapshots: path.join(directory, 'snapshots') };
}

function change(filename, sql) {
  const database = openDatabase(filename);
  try {
    database.exec(sql);
  } finally {
    database.close();
  }
}

function runCommand(...args) {
  return spawnSync(process.execPath, [path.join(import.meta.dirname, 'snapshots.mjs'), ...args], {
    encoding: 'utf8',
  });
}

test('commands create, verify, check, and restore a snapshot of live WAL data', (t) => {
  const { directory, source, snapshots } = fixture(t);
  const live = openDatabase(source);
  try {
    live.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0');
    live.exec("UPDATE churches SET name = 'Only in WAL'");
    const created = runCommand('create', source, snapshots);
    assert.equal(created.status, 0, created.stderr);
    const report = JSON.parse(created.stdout);
    assert.equal(report.integrity, 'ok');
    assert.equal(report.foreignKeys, 'ok');
    assert.equal(report.counts.churches, 1);
    assert.equal(report.counts.street_segments, 55);
    assert.equal(report.bytes, statSync(report.snapshot).size);
    assert.equal(readdirSync(snapshots).length, 2);

    assert.equal(runCommand('verify', report.snapshot).status, 0);
    const checked = runCommand('check', snapshots, '1');
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).sha256, report.sha256);

    const restoredPath = path.join(directory, 'restored.db');
    const restored = spawnSync(process.execPath, [
      path.join(import.meta.dirname, 'recovery.mjs'),
      'restore',
      report.snapshot,
      restoredPath,
    ]);
    assert.equal(restored.status, 0);
    const copy = openDatabase(restoredPath);
    assert.equal(copy.prepare('SELECT name FROM churches').get().name, 'Only in WAL');
    copy.close();
    assert.equal(runCommand('verify', report.snapshot).status, 0);
  } finally {
    live.close();
  }
  assert.match(runCommand('create', source).stderr, /Usage:/);
});

test('snapshot files are private to their owner', {
  skip: process.platform === 'win32',
}, async (t) => {
  const { directory, source, snapshots } = fixture(t);
  const { snapshot } = await createSnapshot(source, snapshots);
  const manual = path.join(directory, 'manual.db');
  await copyDatabase(source, manual);
  assert.equal(statSync(snapshots).mode & 0o777, 0o700);
  for (const filename of [snapshot, `${snapshot}.json`, manual]) {
    assert.equal(statSync(filename).mode & 0o777, 0o600, filename);
  }
});

test('a snapshot never replaces an existing snapshot', async (t) => {
  const { source, snapshots } = fixture(t);
  const { snapshot } = await createSnapshot(source, snapshots, { now: start });
  const bytes = readFileSync(snapshot);
  change(source, "UPDATE churches SET name = 'Later'");
  await assert.rejects(createSnapshot(source, snapshots, { now: start }), /already exists/);
  assert.deepEqual(readFileSync(snapshot), bytes);
  await createSnapshot(source, snapshots, { now: after(1) });
  assert.equal(readdirSync(snapshots).length, 4);
  await verifySnapshot(snapshot);
});

test('missing, empty, and replaced sources do not become snapshots', async (t) => {
  const { directory, source, snapshots } = fixture(t);
  const missing = path.join(directory, 'missing.db');
  await assert.rejects(createSnapshot(missing, snapshots), /Source database is missing/);
  assert.equal(existsSync(missing), false);
  const zeroBytes = path.join(directory, 'zero.db');
  writeFileSync(zeroBytes, '');
  await assert.rejects(createSnapshot(zeroBytes, snapshots), /no such table/);
  const blank = fixture(t, { seeded: false });
  await assert.rejects(createSnapshot(blank.source, snapshots), /contains no churches/);

  change(
    source,
    `INSERT INTO coverage_events
       (id, church_id, street_segment_id, covered_on, kind)
     SELECT 'event', church_id, id, '2026-01-01', 'completed'
     FROM street_segments LIMIT 1`,
  );
  await createSnapshot(source, snapshots, { now: start });
  const published = readdirSync(snapshots);
  // The same church without its history looks like an older or reseeded copy.
  const older = fixture(t);
  await assert.rejects(
    createSnapshot(older.source, snapshots, { now: after(1) }),
    /coverage_events fell from 1 to 0/,
  );
  change(blank.source, "INSERT INTO churches (id, name) VALUES ('other-church', 'Other')");
  await assert.rejects(
    createSnapshot(blank.source, snapshots, { now: after(1) }),
    /1 church\(es\) from the previous snapshot are missing/,
  );
  assert.deepEqual(readdirSync(snapshots), published);
});

test('check detects missing, incomplete, overdue, and future snapshots', async (t) => {
  const { source, snapshots } = fixture(t);
  await assert.rejects(checkLatestSnapshot(snapshots, 26), /directory is missing/);
  const { snapshot } = await createSnapshot(source, snapshots, { now: start });
  assert.equal((await checkLatestSnapshot(snapshots, 26, { now: after(26) })).ageHours, 26);
  await assert.rejects(
    checkLatestSnapshot(snapshots, 26, { now: after(26.1) }),
    /overdue: latest snapshot is 26.1 hours old/,
  );
  await assert.rejects(checkLatestSnapshot(snapshots, 26, { now: after(-1) }), /in the future/);
  await assert.rejects(checkLatestSnapshot(snapshots, Number.NaN), /positive number/);
  rmSync(`${snapshot}.json`);
  await assert.rejects(checkLatestSnapshot(snapshots, 26, { now: start }), /No completed snapshot/);
});

test('verification rejects altered snapshots, stray journals, and damaged manifests', async (t) => {
  const { source, snapshots } = fixture(t);
  const { snapshot } = await createSnapshot(source, snapshots, { now: start });
  const original = readFileSync(snapshot);
  const damaged = Buffer.from(original);
  damaged[damaged.length >> 1] ^= 0xff;
  writeFileSync(snapshot, damaged);
  await assert.rejects(verifySnapshot(snapshot), /hash does not match/);
  writeFileSync(snapshot, original);
  writeFileSync(`${snapshot}-wal`, 'stray');
  await assert.rejects(verifySnapshot(snapshot), /Unexpected SQLite file/);
  rmSync(`${snapshot}-wal`);
  await verifySnapshot(snapshot);

  appendFileSync(`${snapshot}.json`, 'damage');
  await assert.rejects(
    checkLatestSnapshot(snapshots, 26, { now: start }),
    /manifest is unreadable/,
  );
  // A damaged older manifest does not stop the next good snapshot.
  await createSnapshot(source, snapshots, { now: after(1) });
  await checkLatestSnapshot(snapshots, 26, { now: after(1) });
});

test('verification rejects a manifest that disagrees with its database', async (t) => {
  const { source, snapshots } = fixture(t);
  const { snapshot } = await createSnapshot(source, snapshots, { now: start });
  const filename = `${snapshot}.json`;
  const manifest = JSON.parse(readFileSync(filename, 'utf8'));
  const { packets, ...missingCount } = manifest.counts;
  for (const [edit, expected] of [
    [{ counts: { ...manifest.counts, packets: packets + 1 } }, /table counts do not match/],
    [{ counts: missingCount }, /table counts do not match/],
    [{ churchIds: ['other-church'] }, /church IDs do not match/],
    [{ churchIds: [] }, /church IDs do not match/],
    [{ createdAt: after(20).toISOString() }, /name does not match its manifest time/],
    [{ createdAt: '2026-01-01T00:00:00Z' }, /manifest is invalid/],
  ]) {
    writeFileSync(filename, JSON.stringify({ ...manifest, ...edit }));
    await assert.rejects(verifySnapshot(snapshot), expected);
    await assert.rejects(checkLatestSnapshot(snapshots, 26, { now: after(21) }), expected);
  }
  writeFileSync(filename, JSON.stringify(manifest));
  await verifySnapshot(snapshot);
});

test('intact pairs can move, but a newer generated name cannot hide an old snapshot', async (t) => {
  const { directory, source, snapshots } = fixture(t);
  const { snapshot } = await createSnapshot(source, snapshots, { now: start });
  const recovered = path.join(directory, 'recovered');
  mkdirSync(recovered);
  const copyPair = (name) => {
    const destination = path.join(recovered, name);
    copyFileSync(snapshot, destination);
    copyFileSync(`${snapshot}.json`, `${destination}.json`);
    return destination;
  };

  // A custom name can be verified, but does not count as a scheduled snapshot.
  const custom = copyPair('before-move.db');
  assert.equal((await verifySnapshot(custom)).createdAt, start.toISOString());
  await assert.rejects(checkLatestSnapshot(recovered, 26, { now: start }), /No completed snapshot/);

  const moved = copyPair(path.basename(snapshot));
  await checkLatestSnapshot(recovered, 26, { now: after(1) });

  const renamed = path.join(recovered, 'streetlight-20260102T000000000Z.db');
  renameSync(moved, renamed);
  renameSync(`${moved}.json`, `${renamed}.json`);
  await assert.rejects(verifySnapshot(renamed), /name does not match its manifest time/);
  await assert.rejects(
    checkLatestSnapshot(recovered, 26, { now: after(25) }),
    /name does not match its manifest time/,
  );
});
