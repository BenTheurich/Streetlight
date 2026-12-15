import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { copyDatabase, inspectDatabase } from './recovery.mjs';

const CLOCK_TOLERANCE_MS = 5 * 60_000;
const MANIFEST_NAME = /^streetlight-\d{8}T\d{9}Z\.db\.json$/;

const manifestPath = (snapshotPath) => `${snapshotPath}.json`;
const snapshotName = (createdAt) => `streetlight-${createdAt.replace(/[-:.]/g, '')}.db`;

function isCanonicalTimestamp(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

async function sha256(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function churchIds(database) {
  const ids = database
    .prepare('SELECT id FROM churches ORDER BY id')
    .all()
    .map(({ id }) => id);
  if (!ids.length)
    throw new Error('Database contains no churches; refusing to treat it as a backup');
  return ids;
}

function readManifest(snapshotPath) {
  const filename = manifestPath(snapshotPath);
  if (!existsSync(filename)) throw new Error(`Snapshot manifest is missing: ${filename}`);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(filename, 'utf8'));
  } catch (error) {
    throw new Error(`Snapshot manifest is unreadable: ${filename}`, { cause: error });
  }
  if (
    manifest?.format !== 1 ||
    !isCanonicalTimestamp(manifest.createdAt) ||
    !/^[0-9a-f]{64}$/.test(manifest.sha256) ||
    !Array.isArray(manifest.churchIds) ||
    !Number.isInteger(manifest.counts?.schema_migrations) ||
    !Number.isInteger(manifest.counts?.coverage_events)
  ) {
    throw new Error(`Snapshot manifest is invalid: ${filename}`);
  }
  // A pair may move or take a custom name, but a generated name must state the manifest's time.
  if (
    MANIFEST_NAME.test(path.basename(filename)) &&
    path.basename(snapshotPath) !== snapshotName(manifest.createdAt)
  ) {
    throw new Error(`Snapshot name does not match its manifest time: ${snapshotPath}`);
  }
  return manifest;
}

// The manifest is written last, so a database without one is an incomplete snapshot.
function snapshotPaths(directory) {
  return readdirSync(directory)
    .filter((name) => MANIFEST_NAME.test(name))
    .sort()
    .reverse()
    .map((name) => path.join(directory, name.slice(0, -'.json'.length)));
}

function latestReadableManifest(directory) {
  for (const snapshotPath of snapshotPaths(directory)) {
    try {
      return readManifest(snapshotPath);
    } catch {
      // An older damaged manifest must not block a new good snapshot.
    }
  }
  return null;
}

// Churches, migrations, and coverage events are never deleted, so a decrease means the source
// was replaced, rolled back, or is another installation.
function assertContinues(previous, ids, counts) {
  const present = new Set(ids);
  const missing = previous.churchIds.filter((id) => !present.has(id)).length;
  if (missing) {
    throw new Error(`Wrong database? ${missing} church(es) from the previous snapshot are missing`);
  }
  for (const table of ['schema_migrations', 'coverage_events']) {
    if (counts[table] < previous.counts[table]) {
      throw new Error(
        `Wrong database? ${table} fell from ${previous.counts[table]} to ${counts[table]} since the previous snapshot`,
      );
    }
  }
}

export async function verifySnapshot(snapshotFilename) {
  const snapshotPath = path.resolve(snapshotFilename);
  const manifest = readManifest(snapshotPath);
  if (!existsSync(snapshotPath)) throw new Error(`Snapshot database is missing: ${snapshotPath}`);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    // SQLite would apply these files, so the result would not be the hashed snapshot.
    if (existsSync(`${snapshotPath}${suffix}`)) {
      throw new Error(`Unexpected SQLite file beside snapshot: ${snapshotPath}${suffix}`);
    }
  }
  if ((await sha256(snapshotPath)) !== manifest.sha256) {
    throw new Error(`Snapshot hash does not match its manifest: ${snapshotPath}`);
  }
  const database = new DatabaseSync(snapshotPath, { readOnly: true });
  try {
    const counts = inspectDatabase(database);
    if (!isDeepStrictEqual(counts, manifest.counts)) {
      throw new Error(`Snapshot table counts do not match its manifest: ${snapshotPath}`);
    }
    if (!isDeepStrictEqual(churchIds(database), manifest.churchIds)) {
      throw new Error(`Snapshot church IDs do not match its manifest: ${snapshotPath}`);
    }
    return {
      snapshot: snapshotPath,
      createdAt: manifest.createdAt,
      bytes: statSync(snapshotPath).size,
      sha256: manifest.sha256,
      integrity: 'ok',
      foreignKeys: 'ok',
      counts,
    };
  } finally {
    database.close();
  }
}

export async function createSnapshot(sourceFilename, directoryName, { now = new Date() } = {}) {
  const directory = path.resolve(directoryName);
  if (!existsSync(sourceFilename)) throw new Error(`Source database is missing: ${sourceFilename}`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const previous = latestReadableManifest(directory);
  const createdAt = now.toISOString();
  const snapshotPath = path.join(directory, snapshotName(createdAt));
  if (existsSync(manifestPath(snapshotPath))) {
    throw new Error(`Destination already exists: ${manifestPath(snapshotPath)}`);
  }
  let ids;
  const { counts } = await copyDatabase(sourceFilename, snapshotPath, {
    validate(copy, copiedCounts) {
      ids = churchIds(copy);
      if (previous) assertContinues(previous, ids, copiedCounts);
    },
  });
  const manifest = {
    format: 1,
    createdAt,
    sha256: await sha256(snapshotPath),
    counts,
    churchIds: ids,
  };
  writeFileSync(manifestPath(snapshotPath), `${JSON.stringify(manifest, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  return verifySnapshot(snapshotPath);
}

export async function checkLatestSnapshot(
  directoryName,
  maximumAgeHours,
  { now = new Date() } = {},
) {
  const directory = path.resolve(directoryName);
  if (!(maximumAgeHours > 0) || !Number.isFinite(maximumAgeHours)) {
    throw new Error('Maximum age must be a positive number of hours');
  }
  if (!existsSync(directory)) throw new Error(`Snapshot directory is missing: ${directory}`);
  const [latest] = snapshotPaths(directory);
  if (!latest) throw new Error(`No completed snapshot found in ${directory}`);
  const report = await verifySnapshot(latest);
  const ageMs = now.getTime() - Date.parse(report.createdAt);
  if (ageMs < -CLOCK_TOLERANCE_MS) {
    throw new Error(`Latest snapshot is dated in the future: ${report.createdAt}`);
  }
  const ageHours = Math.round((ageMs / 3_600_000) * 100) / 100;
  if (ageMs > maximumAgeHours * 3_600_000) {
    throw new Error(
      `Backup is overdue: latest snapshot is ${ageHours} hours old (limit ${maximumAgeHours})`,
    );
  }
  return { ...report, ageHours, maximumAgeHours };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [operation, ...args] = process.argv.slice(2);
  try {
    let report;
    if (operation === 'create' && args.length === 2) report = await createSnapshot(...args);
    else if (operation === 'verify' && args.length === 1) report = await verifySnapshot(args[0]);
    else if (operation === 'check' && args.length === 2) {
      report = await checkLatestSnapshot(args[0], Number(args[1]));
    } else {
      throw new Error(
        'Usage: node db/snapshots.mjs create <source.db> <snapshot-directory>\n' +
          '       node db/snapshots.mjs verify <snapshot.db>\n' +
          '       node db/snapshots.mjs check <snapshot-directory> <maximum-age-hours>',
      );
    }
    console.log(JSON.stringify({ operation, ...report }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
